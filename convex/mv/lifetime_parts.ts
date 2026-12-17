import { ACCOUNTS } from "./constants";
import { projectCurrentMonth, trailingBaseline } from "../lib/month_projection";

const r2 = (n: number) => Math.round(n * 100) / 100;

const ORGANIC: Record<string, string> = {
  dbcinema: "dbcinemaOrganic",
  leo: "leoOrganic",
  diogo: "diogoOrganic",
  dbcinema_web: "dbcinemaWebOrganic",
};
const BY_ACCOUNT: Record<string, string> = {
  dbcinema: "dbcinema",
  leo: "leo",
  diogo: "diogo",
  dbcinema_web: "dbcinema_web",
};

type Month = Record<string, any>;
type Payload = Record<string, any>;
type Hist = {
  month: string;
  total_overall_made_gbp?: number;
  dbcinema_revenue_gbp?: number;
  leo_revenue_gbp?: number;
  daniel_revenue_gbp?: number;
  vertus_revenue_gbp?: number;
  damage_costs_gbp?: number;
};

export function publicLifetimePayload<T>(payload: T): T {
  if (!payload || typeof payload !== "object" || !("_parts" in (payload as object))) return payload;
  const rest = { ...(payload as Record<string, unknown>) };
  delete rest._parts;
  return rest as T;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stable(rec[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function monthsOf(payload: Payload | null | undefined) {
  return new Map<string, Month>((payload?.months ?? []).map((month: Month) => [month.month, month]));
}

function sourceId(source: { kind?: string; id?: string }) {
  return `${source.kind}:${source.id}`;
}

function replaceAccountSources(allSources: any[] | undefined, oldSources: any[] | undefined, nextSources: any[] | undefined) {
  const previous = allSources ?? [];
  const oldRows = oldSources ?? [];
  const nextRows = nextSources ?? [];
  if (stable(oldRows) === stable(nextRows)) return previous;
  const oldIds = new Set(oldRows.map(sourceId));
  let inserted = false;
  const merged: any[] = [];
  for (const source of previous) {
    if (!oldIds.has(sourceId(source))) {
      merged.push(source);
      continue;
    }
    if (!inserted) {
      merged.push(...nextRows);
      inserted = true;
    }
  }
  if (!inserted) merged.push(...nextRows);
  return merged;
}

function histGoverns(hist: Hist | undefined, slug: string) {
  if (!hist) return false;
  if ((hist.total_overall_made_gbp ?? 0) > 0) return slug === "dbcinema" || slug === "leo";
  if (slug === "dbcinema" && hist.dbcinema_revenue_gbp !== undefined) return true;
  if (slug === "leo" && hist.leo_revenue_gbp !== undefined) return true;
  return false;
}

function histDamage(hist: Hist | undefined) {
  if (!hist) return false;
  return (hist.total_overall_made_gbp ?? 0) > 0
    || hist.dbcinema_revenue_gbp !== undefined
    || hist.leo_revenue_gbp !== undefined
    || hist.daniel_revenue_gbp !== undefined
    || hist.vertus_revenue_gbp !== undefined
    || (hist.damage_costs_gbp ?? 0) > 0;
}

/** Rebuild the cross-account rollup from stored per-account rows plus the accounts just recomputed. */
export function assembleLifetimeAll(args: {
  previousAll: Payload | null;
  previousAccounts: Record<string, Payload | null>;
  nextAccounts: Record<string, Payload | null>;
  changed: string[];
  hist: Hist[];
  now: Date;
}): Payload | null {
  const { previousAll, previousAccounts, nextAccounts, changed, hist, now } = args;
  if (!previousAll?._parts || !previousAll.currentMonth) return null;
  for (const slug of ACCOUNTS) if (!nextAccounts[slug]?._parts) return null;
  const changedLive = changed.filter((slug) => stable(publicLifetimePayload(previousAccounts[slug])) !== stable(publicLifetimePayload(nextAccounts[slug])));
  if (changedLive.length === 0) return previousAll;

  const histByMonth = new Map(hist.map((row) => [row.month, row]));
  const previousMonths = monthsOf(previousAll);
  const monthKeys = [...previousMonths.keys()];
  for (const slug of changedLive) {
    for (const month of nextAccounts[slug]?.months ?? []) if (!previousMonths.has(month.month)) monthKeys.push(month.month);
  }
  monthKeys.sort();

  const built: Month[] = [];
  let snapshots = (previousAll.sourceSnapshots ?? []).map((row: any) => ({ month: row.month, sources: [...row.sources] }));
  for (const month of monthKeys) {
    const base = previousMonths.get(month);
    if (!base) return null;
    const row = structuredClone(base);
    const history = histByMonth.get(month);
    for (const slug of changedLive) {
      const oldMonth = monthsOf(previousAccounts[slug]).get(month);
      const nextMonth = monthsOf(nextAccounts[slug]).get(month);
      if (!oldMonth || !nextMonth) return null;
      const field = ORGANIC[slug];
      const nonlinear = (history?.total_overall_made_gbp ?? 0) > 0 && (slug === "dbcinema" || slug === "leo") && oldMonth[field] !== nextMonth[field];
      if (nonlinear) return null;
      if (field && !histGoverns(history, slug)) {
        row[field] = nextMonth[field];
        row.byAccount = { ...row.byAccount, [BY_ACCOUNT[slug]]: nextMonth.byAccount?.[BY_ACCOUNT[slug]] ?? 0 };
      }
      const delta = (key: string) => r2((row[key] ?? 0) - (oldMonth[key] ?? 0) + (nextMonth[key] ?? 0));
      row.count = (row.count ?? 0) - (oldMonth.count ?? 0) + (nextMonth.count ?? 0);
      row.bookedNext = delta("bookedNext");
      row.pendingNext = delta("pendingNext");
      row.awaitingPaymentNext = delta("awaitingPaymentNext");
      if (!histDamage(history)) {
        row.damageClaims = delta("damageClaims");
        row.aiBoost = delta("aiBoost");
        if (row.aiAttribution && oldMonth.aiAttribution && nextMonth.aiAttribution) {
          row.aiAttribution = { ...row.aiAttribution };
          for (const key of Object.keys(row.aiAttribution)) {
            const before = Number(oldMonth.aiAttribution[key] ?? 0);
            const after = Number(nextMonth.aiAttribution[key] ?? 0);
            const current = Number(row.aiAttribution[key] ?? 0);
            row.aiAttribution[key] = Number.isInteger(current) && Number.isInteger(before) && Number.isInteger(after)
              ? current - before + after
              : r2(current - before + after);
          }
        }
      }
    }
    built.push(row);
  }

  for (const slug of changedLive) {
    const oldSnaps = new Map<string, any[]>((previousAccounts[slug]?.sourceSnapshots ?? []).map((row: any) => [row.month, row.sources]));
    const nextSnaps = new Map<string, any[]>((nextAccounts[slug]?.sourceSnapshots ?? []).map((row: any) => [row.month, row.sources]));
    const seen = new Set(snapshots.map((row: any) => row.month));
    snapshots = snapshots.flatMap((row: any) => {
      const sources = replaceAccountSources(row.sources, oldSnaps.get(row.month), nextSnaps.get(row.month));
      return sources.length ? [{ month: row.month, sources }] : [];
    });
    for (const [month, sources] of nextSnaps) if (!seen.has(month) && sources.length) snapshots.push({ month, sources });
  }

  const currentMonth = now.toISOString().slice(0, 7);
  let cumulative = 0;
  for (const row of built) {
    const total = row.dbcinemaOrganic + row.dbcinemaWebOrganic + row.leoOrganic + row.diogoOrganic + row.danielOrganic + row.vertusOrganic + row.damageClaims + row.bookedNext;
    if (row.month <= currentMonth) cumulative = r2(cumulative + total);
    row.cumulative = cumulative;
    row.revenue = total;
  }
  const monthRev = (row: Month) => row.dbcinemaOrganic + row.dbcinemaWebOrganic + row.leoOrganic + row.diogoOrganic + row.danielOrganic + row.vertusOrganic + row.damageClaims;
  const completed = built.filter((row) => row.month <= currentMonth && monthRev(row) > 0);
  const totalRevenue = r2(completed.reduce((sum, row) => sum + monthRev(row), 0));
  const strongestMonth = completed.length ? completed.reduce((best, row) => monthRev(row) > monthRev(best) ? row : best) : null;
  const weakestMonth = completed.length ? completed.reduce((worst, row) => monthRev(row) < monthRev(worst) ? row : worst) : null;

  const recent = [0, 1, 2].map((index) => ACCOUNTS.reduce((sum, slug) => sum + (nextAccounts[slug]?._parts?.recent?.[index] ?? 0), 0));
  const baseline = trailingBaseline(recent);
  const today = now.toISOString().slice(0, 10);
  const [, , day] = today.split("-").map(Number);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const inputs = {
    realisedToDate: ACCOUNTS.reduce((sum, slug) => sum + (nextAccounts[slug]?._parts?.realisedToDate ?? 0), 0),
    bookedRemainder: ACCOUNTS.reduce((sum, slug) => sum + (nextAccounts[slug]?._parts?.bookedRemainder ?? 0), 0),
    daysElapsed: day - 1,
    daysInMonth,
    baseline,
  };
  const currentProjection = projectCurrentMonth(inputs);
  const bookedByMonth = new Map(built.map((row) => [row.month, row.bookedNext ?? 0]));
  const forecast = Array.from({ length: 4 }, (_, offset) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const month = date.toISOString().slice(0, 7);
    const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const committed = offset === 0 ? currentProjection.committed : (bookedByMonth.get(month) ?? 0);
    const value = offset === 0 ? currentProjection.projected : Math.max(Math.round(baseline * days / inputs.daysInMonth), Math.ceil(committed));
    const low = offset === 0 ? projectCurrentMonth({ ...inputs, baseline: Math.min(...recent) }).projected
      : Math.max(Math.round(Math.min(...recent) * days / inputs.daysInMonth), Math.ceil(committed));
    const high = offset === 0 ? projectCurrentMonth({ ...inputs, baseline: Math.max(...recent) }).projected
      : Math.max(Math.round(Math.max(...recent) * days / inputs.daysInMonth), Math.ceil(committed));
    return {
      month, value, low: Math.min(low, value), high: Math.max(high, value), committed,
      basis: offset === 0 ? currentProjection.basis : "baseline", historyMonths: recent.length,
    };
  });

  return {
    ...previousAll,
    currentMonth,
    websiteCash: nextAccounts.dbcinema_web?.websiteCash ?? previousAll.websiteCash,
    sourceSnapshots: snapshots,
    months: built,
    totalRevenue,
    avgMonthly: completed.length ? Math.round(totalRevenue / completed.length) : 0,
    strongestMonth: strongestMonth ? { month: strongestMonth.month, revenue: r2(monthRev(strongestMonth)) } : null,
    weakestMonth: weakestMonth ? { month: weakestMonth.month, revenue: r2(monthRev(weakestMonth)) } : null,
    forecast,
    currentMonthTarget: currentProjection.target,
    _parts: { realisedToDate: inputs.realisedToDate, bookedRemainder: inputs.bookedRemainder, recent },
  };
}
