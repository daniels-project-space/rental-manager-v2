type RevenueSnapshot = {
  revenuePence: number;
  claimsPence: number;
  byAccountPence: Record<string, number>;
  count: number;
};

type RevenueRow = {
  month: string;
  revenue?: unknown;
  damageClaims?: unknown;
  damage?: unknown;
  byAccount?: Record<string, unknown>;
  count?: unknown;
};

type RevenueReport = {
  months: RevenueRow[];
  currentMonth: string;
  realisedHistoryVersion?: unknown;
  accountBreakdownVersion?: unknown;
  websiteCashVersion?: unknown;
  sourceSnapshots?: Array<{ month: string; sources: RevenueSource[] }>;
};

type RevenueSource = {
  id: string;
  kind: "rental" | "claim";
  reference: string;
  account?: string;
  date?: string;
  amountPence: number;
};

function changedSources(previous: RevenueReport, next: RevenueReport, month: string) {
  const old = previous.sourceSnapshots?.find(row => row.month === month);
  const current = next.sourceSnapshots?.find(row => row.month === month);
  if (!old || !current) return undefined;
  const before = new Map(old.sources.map(source => [`${source.kind}:${source.id}`, source]));
  const after = new Map(current.sources.map(source => [`${source.kind}:${source.id}`, source]));
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(key => {
    const a = before.get(key), b = after.get(key);
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    const source = b ?? a!;
    return [{ kind: source.kind, reference: source.reference, account: source.account,
      beforePence: a?.amountPence ?? null, afterPence: b?.amountPence ?? null,
      beforeDate: a?.date, afterDate: b?.date }];
  });
}

const pence = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value * 100) : 0;

function snapshot(row?: RevenueRow): RevenueSnapshot {
  const byAccountPence: Record<string, number> = {};
  const accounts = row?.byAccount ?? {};
  for (const key of Object.keys(accounts).sort()) {
    byAccountPence[key] = pence(accounts[key]);
  }
  return {
    revenuePence: pence(row?.revenue),
    claimsPence: pence(row?.damageClaims ?? row?.damage),
    byAccountPence,
    count: typeof row?.count === "number" ? row.count : 0,
  };
}

/** Compare published actual totals, including the still-open month. */
export function lifetimeRevisions(previousValue: unknown, nextValue: unknown) {
  const report = (value: unknown): RevenueReport | null => {
    if (!value || typeof value !== "object") return null;
    const candidate = value as Partial<RevenueReport>;
    if (!Array.isArray(candidate.months) || typeof candidate.currentMonth !== "string") return null;
    return candidate as RevenueReport;
  };
  const previous = report(previousValue);
  const next = report(nextValue);
  if (!previous || !next) return [];
  const oldRows = new Map(previous.months.map(row => [row.month, row]));
  const newRows = new Map(next.months.map(row => [row.month, row]));
  const calculationChanged = previous.realisedHistoryVersion !== next.realisedHistoryVersion ||
    previous.accountBreakdownVersion !== next.accountBreakdownVersion ||
    previous.websiteCashVersion !== next.websiteCashVersion;
  const changes = [];
  for (const month of new Set([...oldRows.keys(), ...newRows.keys()])) {
    if (!/^\d{4}-\d{2}$/.test(month) || month > next.currentMonth || month > previous.currentMonth) continue;
    const before = snapshot(oldRows.get(month));
    const after = snapshot(newRows.get(month));
    const sourceChanges = changedSources(previous, next, month);
    // Missing rows and zero-valued account entries are equivalent.
    const comparable = (s: RevenueSnapshot) => JSON.stringify({
      ...s, byAccountPence: Object.fromEntries(Object.entries(s.byAccountPence).filter(([, value]) => value !== 0)),
    });
    if (comparable(before) !== comparable(after) || sourceChanges?.length) changes.push({
      month, before, after, calculationChanged, ...(sourceChanges ? { sourceChanges } : {}),
    });
  }
  return changes;
}
