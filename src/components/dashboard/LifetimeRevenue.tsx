"use client";
import { api } from "../../../convex/_generated/api";
import { useStableQuery } from "@/lib/dashboard/use-stable-query";
import { useOnceQuery } from "@/lib/dashboard/use-once-query";
import { useDashboardHome } from "@/lib/dashboard/home-snapshot";
import { useAccount } from "@/lib/account-context";
import { Card, CardHeader } from "@/components/ui/Card";
import { SkeletonBlock } from "@/components/ui/SkeletonBlock";
import {
  calculateLeoTakeoverPerformance,
  LEO_TAKEOVER_MONTH,
} from "@/lib/revenue/leo-takeover";
import { applyCurrentAccountRevenue, reportForMonth } from "@/lib/revenue/account-breakdown";
import { accountAccent, accountLabel } from "@/lib/account-theme";
import { useMemo, useState } from "react";
import { usePaginatedQuery } from "convex/react";
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceDot,
  ReferenceLine,
} from "recharts";
import type {
  ValueType,
  NameType,
} from "recharts/types/component/DefaultTooltipContent";
import type { TooltipContentProps } from "recharts";

// V1 colour palette (matches /home/ubuntu/rental-manager/src/public/js/dashboard-core.js).
// Order is bottom → top of the stack. Only segments that can crown the stack get radius.
const SERIES = [
  { key: "danielOrganic",       label: "Daniel (retired)",        color: "#ec4899", fill: "url(#grad-daniel)",      roundTop: false },
  { key: "vertusOrganic",       label: "Vertus (retired)",        color: "#8b5a2b", fill: "url(#grad-vertus)",      roundTop: false },
  { key: "dbcinemaOrganic",     label: "DB Cinema",               color: "#6366f1", fill: "url(#grad-dbcinema)",    roundTop: false },
  { key: "dbcinemaWebOrganic", label: accountLabel("dbcinema_web"), color: accountAccent("dbcinema_web"), fill: "url(#grad-dbcinema-web)", roundTop: false },
  { key: "leoOrganic",          label: "Leo Adams",               color: "#a855f7", fill: "url(#grad-leo)",         roundTop: false },
  { key: "diogoOrganic",        label: "Diogo Valdivieso",        color: "#f97316", fill: "url(#grad-diogo)",       roundTop: false },
  { key: "damageClaims",        label: "Claims",                  color: "#ffffff", fill: "url(#grad-damage)",      roundTop: true  },
  { key: "bookedNext",          label: "Confirmed ahead",        color: "#94a3b8", fill: "url(#grad-booked)",      roundTop: true  },
  { key: "predictedRemainder",  label: "Forecast total",                             color: "#94a3b8", fill: "url(#grad-predicted)",   roundTop: true  },
] as const;


type WebsiteCashBreakdown = {
  months: { month: string; receivedPence: number; refundedPence: number; netPence: number; legacyAllocatedCashPence: number; count: number }[];
  undated: { receivedPence: number; refundedPence: number; netPence: number; count: number };
  legacyUndatedCashPence: number;
};

const cashFormat = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const cashPounds = (pence: number) => cashFormat.format(pence / 100);

type RevenueRevision = {
  _id: string;
  month: string;
  generatedAt: number;
  before: { revenuePence: number; claimsPence: number };
  after: { revenuePence: number; claimsPence: number };
  calculationChanged: boolean;
  sourceChanges?: Array<{ kind: "rental" | "claim"; reference: string; account?: string; beforePence: number | null; afterPence: number | null }>;
};

function RevenueRevisionDetails({ revisions, canLoadMore, loadMore }: { revisions: RevenueRevision[]; canLoadMore: boolean; loadMore: () => void }) {
  if (!revisions.length) return null;
  return <details className="relative my-3 rounded-xl border border-white/10 bg-white/[.04] text-xs text-[#b8bdcb]">
    <summary className="cursor-pointer rounded-xl px-3 py-2.5 font-medium text-[#e4e6eb]">
      Recent revenue changes
    </summary>
    <div className="max-h-64 overflow-auto border-t border-white/10 px-3 py-2.5">
      <p className="mb-2">Totals reflect current booking and claim records. Changes are recorded when the chart refreshes.</p>
      {revisions.map(revision => <div key={revision._id} className="border-t border-white/5 py-2">
        <div className="font-medium text-[#e4e6eb]">
          {fmtMonth(revision.month)} · {cashPounds(revision.before.revenuePence)} → {cashPounds(revision.after.revenuePence)}
        </div>
        <div>
          {new Date(revision.generatedAt).toLocaleString("en-GB", { timeZone: "UTC" })} UTC
          {revision.calculationChanged ? " · Calculation version changed" : " · Source totals changed"}
          {revision.before.claimsPence !== revision.after.claimsPence &&
            ` · Claims ${cashPounds(revision.before.claimsPence)} → ${cashPounds(revision.after.claimsPence)}`}
        </div>
        {revision.sourceChanges?.slice(0, 10).map((change, index) => <div key={`${change.kind}-${change.reference}-${index}`} className="mt-1 text-[#b8bdcb]">
          {change.kind === "claim" ? "Claim" : "Rental"} {change.reference}{change.account ? ` · ${change.account}` : ""}
          {` · ${change.beforePence === null ? "not counted" : cashPounds(change.beforePence)} → ${change.afterPence === null ? "not counted" : cashPounds(change.afterPence)}`}
        </div>)}
        {(revision.sourceChanges?.length ?? 0) > 10 && <div>More records changed in this refresh.</div>}
      </div>)}
      {canLoadMore && <button className="mt-2 underline" onClick={loadMore}>Show older changes</button>}
    </div>
  </details>;
}

function WebsiteCashDetails({ data }: { data: WebsiteCashBreakdown }) {
  if (!data.months.length && !data.undated.count && !data.legacyUndatedCashPence) return null;
  return <details className="relative my-3 rounded-xl border border-white/10 bg-white/[.04] text-xs text-[#b8bdcb]">
    <summary className="cursor-pointer rounded-xl px-3 py-2.5 font-medium text-[#e4e6eb] focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-300">
      Website cash by transaction date
    </summary>
    <div className="border-t border-white/10 px-3 py-2.5">
      <p className="mb-2">The revenue chart groups website income by booking. This breakdown uses verified cash dates where available.</p>
      {data.months.length > 0 && <div className="max-h-64 overflow-auto">
        <table className="w-full border-collapse text-right tabular-nums">
          <thead className="sticky top-0 bg-[#1a1c24] text-[#cbd0dc]">
            <tr><th scope="col" className="px-2 py-1 text-left">Month</th><th scope="col" className="px-2 py-1">Receipts</th><th scope="col" className="px-2 py-1">Refunds</th><th scope="col" className="px-2 py-1">Dated net</th><th scope="col" className="px-2 py-1">Booking only</th></tr>
          </thead>
          <tbody>{[...data.months].reverse().map(month => <tr key={month.month} className="border-t border-white/5">
            <th scope="row" className="whitespace-nowrap px-2 py-1.5 text-left font-normal">{fmtMonth(month.month)}</th>
            <td className="whitespace-nowrap px-2 py-1.5">{month.count ? cashPounds(month.receivedPence) : "—"}</td>
            <td className="whitespace-nowrap px-2 py-1.5">{month.count ? cashPounds(month.refundedPence) : "—"}</td>
            <td className="whitespace-nowrap px-2 py-1.5">{month.count ? cashPounds(month.netPence) : "—"}</td>
            <td className="whitespace-nowrap px-2 py-1.5">{month.legacyAllocatedCashPence ? cashPounds(month.legacyAllocatedCashPence) : "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {(data.undated.count > 0 || data.legacyUndatedCashPence !== 0) && <p className="mt-2 border-t border-white/10 pt-2">
        Undated cash stays outside the monthly breakdown.
        {data.undated.count > 0 && <> Verified net <strong>{cashPounds(data.undated.netPence)}</strong>.</>}
        {data.legacyUndatedCashPence !== 0 && <> Booking receipts <strong>{cashPounds(data.legacyUndatedCashPence)}</strong>.</>}
      </p>}
    </div>
  </details>;
}

function fmtK(v: number) {
  if (v >= 1000) return "£" + (v / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return "£" + v.toFixed(0);
}

const fmtGbp = (n: number) => "£" + Math.round(n).toLocaleString("en-GB");

function fmtMonth(yyyyMM: string): string {
  const NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const parts = yyyyMM.split("-");
  return NAMES[parseInt(parts[1]) - 1] + " " + parts[0].slice(2);
}

// Series counted toward "how much of the predicted total is already realised".
// Speculative buckets are EXCLUDED so Total / Avg / Best / Weakest cannot be
// inflated by not-yet-realised money:
//   • pendingNext — renter has paid (VERIFIED) but is still in doc verification,
//     can fall through.
//   • awaitingPaymentNext — owner accepted but renter has NOT paid yet
//     (APPROVED / FUNDS_RESERVED). FUNDS_RESERVED is the ACTIVE next-to-do
//     step on the order, not a completed state — see
//     convex/order_step_semantics.ts.
// bookedNext stays — only rows where the renter has actually paid escrow
// (isPaid: VERIFIED / BOOKED_AFTER_VERIFIED / DELIVERED / RETURNED / REVIEWED).
const ACTUAL_KEYS = [
  "danielOrganic",
  "vertusOrganic",
  "dbcinemaOrganic",
  "dbcinemaWebOrganic",
  "leoOrganic",
  "diogoOrganic",
  "damageClaims",
  "bookedNext",
] as const;

export function LifetimeRevenue() {
  const { activeAccountSlug } = useAccount();
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [chartWindow, setChartWindow] = useState<"recent" | "all">("recent");
  const [chartMode, setChartMode] = useState<"bars" | "lines">("bars");
  // Pass 11a (2026-05-25): MV-back returns v.any() so useQuery infers
  // any — cast to a permissive Record shape so callbacks pick up
  // Record<string, any> instead of implicit any.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type RawRow = Record<string, any>;
  const raw = useDashboardHome().data?.lifetime as
    | { months: RawRow[]; forecast: RawRow[]; currentMonth?: string; currentMonthTarget?: number; websiteCash?: WebsiteCashBreakdown | null; [k: string]: unknown }
    | undefined;
  const revisions = usePaginatedQuery(api.mv.lifetime_revenue.getRevisions, { account: activeAccountSlug ?? "all" }, { initialNumItems: 25 });
  const earningsReview = useOnceQuery(api.revenue.earningsNeedingReview, { accountSlug: activeAccountSlug });
  // The hourly stats and daily chart can be refreshed on different sides of
  // midnight. Only overlay figures for the chart's own reporting month.
  const stats = useStableQuery(api.dashboard.getStatsDrawerData, { accountSlug: activeAccountSlug });
  // ai_active_from: months earlier than this are PRE-AI; defensively zero out
  // their aiBoost contribution client-side regardless of what backend returns.
  const settingsQ = useStableQuery(api.settings.get);
  const aiActiveFrom: string =
    (settingsQ as { ai_active_from?: string } | undefined)?.ai_active_from ?? "2026-02";

  const toggle = (key: string) => setHidden((h) => ({ ...h, [key]: !h[key] }));

  const rawCurrentMonth = raw?.currentMonth;
  const monthlyStats = reportForMonth(rawCurrentMonth, (stats as { monthly?: {
    month?: string; projected?: number; confirmed_revenue?: number; booked_by_account?: Record<string, number>;
    target_gbp?: number;
  } } | undefined)?.monthly);
  const expectedMonthlyTarget = monthlyStats?.target_gbp ?? raw?.currentMonthTarget ?? 0;
  const forecast = raw?.forecast.map((entry: RawRow) => entry.month === rawCurrentMonth && monthlyStats?.projected !== undefined
    ? { ...entry, value: monthlyStats.projected, committed: monthlyStats.confirmed_revenue,
        low: Math.min(entry.low ?? entry.value, monthlyStats.projected),
        high: Math.max(entry.high ?? entry.value, monthlyStats.projected) }
    : entry) ?? [];

  const rawData = useMemo(() => raw?.months.map((row: RawRow) => {
    const fc = raw.forecast.find((entry: RawRow) => entry.month === row.month);
    const r = { ...row } as Record<string, number | undefined>;
    if (row.month < aiActiveFrom) r.aiBoost = 0;
    // Current confirmed rentals follow the hourly stat snapshot, while the
    // historical chart remains a daily aggregate. Do not re-scan history per tab.
    if (row.month === raw.currentMonth && monthlyStats?.booked_by_account) {
      const by = monthlyStats.booked_by_account;
      Object.assign(r, applyCurrentAccountRevenue(by, activeAccountSlug));
    }
    const rentalCommitted = ACTUAL_KEYS.filter((key) => key !== "damageClaims")
      .reduce((sum, key) => sum + (r[key] ?? 0), 0);
    const estimate = row.month === raw.currentMonth ? monthlyStats?.projected ?? fc?.value : fc?.value;
    return { ...r, month: String(row.month), label: fmtMonth(String(row.month)),
      rentalEstimate: estimate,
      forecastLine: estimate !== undefined ? estimate + (r.damageClaims ?? 0) : null,
      forecastLow: fc?.low, forecastHigh: fc?.high,
      predictedRemainder: estimate !== undefined ? Math.max(0, estimate - rentalCommitted) : 0,
    };
  }) ?? [], [aiActiveFrom, raw, monthlyStats, activeAccountSlug]);

  const seriesTotals = useMemo(() => {
    const out: Record<string, number> = {};
    for (const s of SERIES) out[s.key] = 0;
    for (const row of rawData) {
      const r = row as unknown as Record<string, number | undefined>;
      for (const s of SERIES) {
        if (s.key === "predictedRemainder") continue;
        out[s.key] += r[s.key] ?? 0;
      }
    }
    // Forecasts are displayed per month rather than summed into a false total.
    return out;
  }, [rawData]);

  // To get elegant fade animations on legend toggles, we ZERO OUT hidden
  // series instead of using Recharts' instant <Bar hide />. Bars then animate
  // smoothly between current value ↔ 0 over animationDuration.
  // Also recompute `cumulative` from visible ACTUAL_KEYS so the green growth
  // curve reacts to legend toggles (server-side row.cumulative is the full
  // lifetime running sum and doesn't know about client-side hidden state).
  const data = useMemo(() => {
    type ChartRow = (typeof rawData)[number] & { cumulative?: number };
    return rawData.reduce<ChartRow[]>((rows, row) => {
      const r = row as unknown as Record<string, number | undefined>;
      const out: Record<string, unknown> = { ...row };
      if (chartMode === "lines" && row.month > (rawCurrentMonth ?? "9999-12")) {
        for (const key of ACTUAL_KEYS) if (key !== "bookedNext") out[key] = null;
      }
      for (const s of SERIES) {
        if (hidden[s.key]) out[s.key] = 0;
      }
      if (hidden.predictedRemainder) out.forecastLine = null;
      let monthSum = 0;
      for (const k of ACTUAL_KEYS) {
        if (!hidden[k]) monthSum += r[k] ?? 0;
      }
      const previous = rows.length > 0 ? Number(rows[rows.length - 1].cumulative ?? 0) : 0;
      out.cumulative = row.month <= (rawCurrentMonth ?? "9999-12") ? previous + monthSum : null;
      return [...rows, out as ChartRow];
    }, []).filter((row) => {
      if (chartWindow === "all" || !rawCurrentMonth) return true;
      const [year, month] = rawCurrentMonth.split("-").map(Number);
      return row.month >= new Date(Date.UTC(year, month - 13, 1)).toISOString().slice(0, 7);
    });
  }, [rawData, hidden, chartWindow, rawCurrentMonth, chartMode]);

  // Stats bar reacts to legend toggles: filter ACTUAL_KEYS by visibility,
  // then recompute totals/avg/best/weakest/boost from the visible-only sums.
  const {
    totalRevenue,
    avgMonthly,
    allTimeAvgMonthly,
    strongest,
    weakest,
    boostPct,
    sumAiBoostGbp,
    leoTakeover,
  } = useMemo(() => {
    const visibleActualKeys = ACTUAL_KEYS.filter((k) => !hidden[k]);
    const months = rawData;
    const perMonth = months.map((row) => {
      const r = row as unknown as Record<string, number | undefined>;
      const sum = visibleActualKeys.reduce((acc, k) => acc + (r[k] ?? 0), 0);
      return { month: row.month, sum };
    });
    const total = perMonth.filter((m) => m.month <= (rawCurrentMonth ?? "9999-12")).reduce((acc, m) => acc + m.sum, 0);
    const allTimeMonths = perMonth.filter((m) => m.month <= (rawCurrentMonth ?? "9999-12"));
    const allTimeAvg = allTimeMonths.length > 0 ? Math.round(total / allTimeMonths.length) : 0;

    // Trailing-window boundaries relative to today (auto-shifts each month).
    const now = new Date();
    const currentMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const monthsBack = (n: number) => {
      const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    };
    const minBestWeakestMonth = monthsBack(12); // [current-12 .. current-1]
    const minAvgMonth = monthsBack(24); // [current-24 .. current-1]

    const completedMonths = perMonth.filter((m) => m.month < currentMonthKey);
    const last12 = completedMonths.filter((m) => m.month >= minBestWeakestMonth);
    const last24 = completedMonths.filter((m) => m.month >= minAvgMonth);

    // Avg/mo from last 24 completed months; denominator = months-with-data
    // (preserves existing behavior of skipping zero-revenue months).
    const last24WithData = last24.filter((m) => m.sum > 0);
    const last24Sum = last24.reduce((acc, m) => acc + m.sum, 0);
    const avg = last24WithData.length > 0 ? Math.round(last24Sum / last24WithData.length) : 0;

    // Best/Weakest from last 12 completed months, excluding zero-revenue months.
    const last12NonZero = last12.filter((m) => m.sum > 0);
    let best: { month: string; revenue: number } | undefined;
    let worst: { month: string; revenue: number } | undefined;
    for (const m of last12NonZero) {
      if (!best || m.sum > best.revenue) best = { month: m.month, revenue: m.sum };
      if (!worst || m.sum < worst.revenue) worst = { month: m.month, revenue: m.sum };
    }
    let boost = 0;
    let sumAiBoostGbp = 0;
    if (!hidden.aiBoost && total > 0) {
      sumAiBoostGbp = months.reduce((acc, row) => {
        if (row.month < aiActiveFrom) return acc;
        const original = raw?.months.find((r) => r.month === row.month);
        return acc + Number(original?.aiBoost ?? 0);
      }, 0);
      boost = Math.round((sumAiBoostGbp / total) * 100);
    }
    return {
      totalRevenue: total,
      avgMonthly: avg,
      allTimeAvgMonthly: allTimeAvg,
      strongest: best,
      weakest: worst,
      boostPct: boost,
      sumAiBoostGbp,
      leoTakeover: calculateLeoTakeoverPerformance(
        perMonth.map((month) => ({ month: month.month, revenue: month.sum })),
        currentMonthKey,
      ),
    };
  }, [rawData, raw, hidden, aiActiveFrom, rawCurrentMonth]);

  // hiddenDelta = (sum of ALL ACTUAL_KEYS across months) − (sum of VISIBLE
  // ACTUAL_KEYS, i.e. totalRevenue). Computed client-side from seriesTotals
  // so the baseline matches what the chart can actually show — server-side
  // raw.totalRevenue may include legacy series (e.g. pendingNext) that the
  // stats bar no longer counts, which would otherwise leave a permanent
  // positive delta even with nothing hidden.
  const lifetimeActualsTotal = rawData.filter((r) => r.month <= (rawCurrentMonth ?? "9999-12"))
    .reduce((sum, r) => sum + ACTUAL_KEYS.reduce((n, key) => n + ((r as unknown as Record<string, number>)[key] ?? 0), 0), 0);
  const hiddenDelta = Math.max(0, lifetimeActualsTotal - totalRevenue);
  const hasLeoTakeoverBoundary = data.some((row) => row.month === LEO_TAKEOVER_MONTH) &&
    data.some((row) => row.month < LEO_TAKEOVER_MONTH);
  const xAxisTicks = data
    .filter((row, index) => index % (Math.floor(data.length / 8) + 1) === 0 || row.month === rawCurrentMonth)
    .map((row) => row.label);
  return (
    <>
      <Card className="relative overflow-hidden min-h-[460px]">
        <div
          className="absolute inset-0 pointer-events-none"
          style={{ background: "radial-gradient(ellipse at top left, rgba(34,197,94,0.08) 0%, transparent 60%)" }}
        />

        <CardHeader title="Lifetime Revenue" />
        <p className="relative mb-2 text-xs text-slate-400">Totals include rental earnings and credited compensation. Select a month to see the breakdown.</p>
        {earningsReview && earningsReview.records.length > 0 && <details className="relative my-3 rounded-xl border border-amber-400/30 bg-amber-400/5 px-3 py-2.5 text-xs text-amber-100">
          <summary className="cursor-pointer font-medium">Some Hygglo earnings need review</summary>
          <p className="mt-2">Hygglo reported an amount that needs checking against the invoice and any separate compensation.</p>
          {earningsReview.records.map(r => <div key={r.id} className="mt-2">
            {r.month ?? "Undated"} · {r.account ?? "Account unknown"} · order {r.order ?? "unknown"}
            {typeof r.currentlyCounted === "number" ? ` · £${r.currentlyCounted.toFixed(2)} currently counted` : " · no amount currently counted"}
            {typeof r.reported === "number" && ` · £${r.reported.toFixed(2)} reported by Hygglo`}
          </div>)}
          {earningsReview.truncated && <p className="mt-2">More orders need review.</p>}
        </details>}
        {raw?.websiteCash && <WebsiteCashDetails data={raw.websiteCash} />}
        <RevenueRevisionDetails revisions={revisions.results} canLoadMore={revisions.status === "CanLoadMore"} loadMore={() => revisions.loadMore(25)} />

        {/* Stats bar */}
        {raw !== undefined && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 mb-3 text-xs text-[#8b8fa3]">
            <span>Total: <b style={{ color: "#22c55e" }}>{"£"}{totalRevenue.toLocaleString("en-GB", { maximumFractionDigits: 0 })}</b>
              {hiddenDelta > 0 && (
                <span className="ml-1 text-[#6b7280]">(−£{hiddenDelta.toLocaleString("en-GB", { maximumFractionDigits: 0 })})</span>
              )}
            </span>
            <span>Avg/mo: <b style={{ color: "#e4e6eb" }}>{"£"}{avgMonthly.toLocaleString("en-GB")}</b></span>
            <span title="Lifetime realized revenue divided by every calendar month in the chart through the current month. Zero-revenue months count; forecasts and Leo's takeover date do not affect this average.">
              All-time avg/mo: <b style={{ color: "#c4b5fd" }}>{"£"}{allTimeAvgMonthly.toLocaleString("en-GB")}</b>
            </span>
            {leoTakeover.afterMonths > 0 && (
              <span
                title={`After Leo uses only ${LEO_TAKEOVER_MONTH} onward (${leoTakeover.afterMonths} completed calendar month${leoTakeover.afterMonths === 1 ? "" : "s"}); the comparison uses the preceding ${leoTakeover.beforeMonths} completed calendar months. Zero-revenue months count. The current partial month is EXCLUDED from both sides — same rule as Avg/mo, Best and Weakest.`}
              >
                After Leo: <b style={{ color: "#fb923c" }}>£{leoTakeover.afterAverage.toLocaleString("en-GB")}/mo</b>
                {leoTakeover.beforeMonths > 0 && (
                  <span className="ml-1 text-[#8b8fa3]">
                    vs £{leoTakeover.beforeAverage.toLocaleString("en-GB")}
                    {leoTakeover.deltaPct !== null && (
                      <b
                        className="ml-1"
                        style={{ color: leoTakeover.deltaPct >= 0 ? "#22c55e" : "#f59e0b" }}
                      >
                        ({leoTakeover.deltaPct >= 0 ? "+" : ""}{leoTakeover.deltaPct}%)
                      </b>
                    )}
                  </span>
                )}
              </span>
            )}
            {strongest && (
              <span>Best: <b style={{ color: "#22c55e" }}>{fmtMonth(strongest.month)} {"£"}{strongest.revenue.toLocaleString("en-GB", { maximumFractionDigits: 0 })}</b></span>
            )}
            {weakest && (
              <span>Weakest: <b style={{ color: "#f59e0b" }}>{fmtMonth(weakest.month)} {"£"}{weakest.revenue.toLocaleString("en-GB", { maximumFractionDigits: 0 })}</b></span>
            )}
            {boostPct > 0 && (() => {
              const aiBoostCur = (stats as { ai_boost?: { current_month?: {
                hard_gbp?: number; soft_credit_gbp?: number; hard_count?: number; soft_count?: number;
              } } } | undefined)?.ai_boost?.current_month;
              const hGbp = aiBoostCur?.hard_gbp ?? 0;
              const sGbp = aiBoostCur?.soft_credit_gbp ?? 0;
              const hN = aiBoostCur?.hard_count ?? 0;
              const sN = aiBoostCur?.soft_count ?? 0;
              const tooltip =
                `Hard AI £${Math.round(hGbp).toLocaleString("en-GB")} (n=${hN}), ` +
                `Soft AI £${Math.round(sGbp).toLocaleString("en-GB")} (n=${sN}, weighted 50%). ` +
                `Excludes assisted and baseline. Lifetime AI credit: £${Math.round(sumAiBoostGbp).toLocaleString("en-GB")}.`;
              return (
                <span title={tooltip} className="inline-flex items-center gap-1 cursor-help">
                  AI-attributed (included): <b style={{ color: "#22c55e" }}>{boostPct}%</b>
                  <span style={{ color: "#22c55e" }}>(£{Math.round(sumAiBoostGbp).toLocaleString("en-GB")})</span>
                  <span
                    aria-label="AI Boost details"
                    className="inline-flex items-center justify-center text-[8px] w-[12px] h-[12px] rounded-full border border-[#22c55e80] text-[#22c55e]"
                  >i</span>
                </span>
              );
            })()}
          </div>
        )}

        {/* Chart mode toggle */}
        <div className="flex gap-1 mb-2">
          <button onClick={() => setChartWindow((w) => w === "recent" ? "all" : "recent")} className="mr-2 rounded-full border border-slate-700 px-2.5 py-0.5 text-[11px] text-slate-300">{chartWindow === "recent" ? "Last 12 months · show all" : "All history · show recent"}</button>
          <button
            onClick={() => setChartMode("bars")}
            className="text-[11px] px-2.5 py-0.5 rounded-full transition-all hover:opacity-90"
            style={{
              border: "1px solid " + (chartMode === "bars" ? "#22c55e80" : "#3a3f4b"),
              color: chartMode === "bars" ? "#22c55e" : "#6b7280",
              background: chartMode === "bars" ? "rgba(34,197,94,0.08)" : "rgba(255,255,255,0.02)",
              opacity: chartMode === "bars" ? 1 : 0.5,
            }}
          >Bars</button>
          <button
            onClick={() => setChartMode("lines")}
            className="text-[11px] px-2.5 py-0.5 rounded-full transition-all hover:opacity-90"
            style={{
              border: "1px solid " + (chartMode === "lines" ? "#22c55e80" : "#3a3f4b"),
              color: chartMode === "lines" ? "#22c55e" : "#6b7280",
              background: chartMode === "lines" ? "rgba(34,197,94,0.08)" : "rgba(255,255,255,0.02)",
              opacity: chartMode === "lines" ? 1 : 0.5,
            }}
          >Lines</button>
        </div>

        {/* Toggleable legend — two-line pills (label on top, £ amount below).
            Daniel's explicit design. To prevent the taller header from pushing
            the chart out of the Card's overflow-hidden boundary, the outer
            Card has min-h-[460px] and the chart was reduced from h=300 → 280.
            Pill row is capped at max-h-[80px] with overflow-y-auto so 3+ rows
            of wrapping scroll internally instead of pushing the chart down. */}
        <div className="flex flex-wrap gap-1 mb-3 max-h-[80px] overflow-y-auto">
          {SERIES.map((s) => {
            const isHidden = hidden[s.key] ?? false;
            const amount = s.key === "predictedRemainder" ? "by month" : fmtGbp(seriesTotals[s.key] ?? 0);
            return (
              <button
                key={s.key}
                onClick={() => toggle(s.key)}
                title={`${s.label} · ${amount}`}
                className="flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full transition-all hover:opacity-90"
                style={{
                  border: "1px solid " + (isHidden ? "#3a3f4b" : s.color + "80"),
                  color: isHidden ? "#6b7280" : s.color,
                  background: isHidden ? "rgba(255,255,255,0.02)" : s.color + "14",
                  opacity: isHidden ? 0.5 : 1,
                }}
              >
                <span
                  style={{
                    display: "inline-block",
                    width: 6,
                    height: 6,
                    borderRadius: 9999,
                    background: isHidden ? "#6b7280" : s.color,
                  }}
                />
                <span className="flex flex-col items-start leading-tight">
                  <span>{s.label}</span>
                  <span className="text-[9px] opacity-70 tabular-nums">{amount}</span>
                </span>
              </button>
            );
          })}
          {/* Cumulative toggle */}
          <button
            onClick={() => toggle("cumulative")}
            title={`Cumulative · ${fmtGbp(totalRevenue)}`}
            className="flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full transition-all hover:opacity-90"
            style={{
              border: "1px solid " + (hidden.cumulative ? "#3a3f4b" : "#22c55e80"),
              color: hidden.cumulative ? "#6b7280" : "#22c55e",
              background: hidden.cumulative ? "rgba(255,255,255,0.02)" : "rgba(34,197,94,0.08)",
              opacity: hidden.cumulative ? 0.5 : 1,
            }}
          >
            <span
              style={{
                display: "inline-block",
                width: 6,
                height: 6,
                borderRadius: 9999,
                background: hidden.cumulative ? "#6b7280" : "#22c55e",
              }}
            />
            <span className="flex flex-col items-start leading-tight">
              <span>Cumulative</span>
              <span className="text-[9px] opacity-70 tabular-nums">{fmtGbp(totalRevenue)}</span>
            </span>
          </button>
          {/* Target toggle — gates the current-month projected-total marker */}
          {expectedMonthlyTarget > 0 && (
            <button
              onClick={() => toggle("target")}
              title={`Usual month · ${fmtGbp(expectedMonthlyTarget)}`}
              className="flex items-center gap-1.5 text-[11px] px-2.5 py-1 rounded-full transition-all hover:opacity-90"
              style={{
                border: "1px solid " + (hidden.target ? "#3a3f4b" : "#eab30880"),
                color: hidden.target ? "#6b7280" : "#eab308",
                background: hidden.target ? "rgba(255,255,255,0.02)" : "rgba(234,179,8,0.08)",
                opacity: hidden.target ? 0.5 : 1,
              }}
            >
              <span
                style={{
                  display: "inline-block",
                  width: 6,
                  height: 6,
                  borderRadius: 9999,
                  background: hidden.target ? "#6b7280" : "#eab308",
                }}
              />
              <span className="flex flex-col items-start leading-tight">
                <span>Usual month</span>
                <span className="text-[9px] opacity-70 tabular-nums">{fmtGbp(expectedMonthlyTarget)}</span>
              </span>
            </button>
          )}
        </div>

        {/* Chart */}
        {raw === undefined ? (
          <SkeletonBlock className="h-[280px] w-full" />
        ) : data.length === 0 ? (
          <div className="flex items-center justify-center h-[280px] text-sm text-[#8b8fa3]">
            No revenue data
          </div>
        ) : (
          <ResponsiveContainer width="100%" height={280}>
            <ComposedChart data={data} margin={{ top: 24, right: 16, left: 0, bottom: 0 }}>
              <defs>
                {/* Per-series vertical gradients — lighter at top of bar, darker at base.
                    Gives bars a depth/sheen instead of flat rgba. */}
                <linearGradient id="grad-daniel" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#f472b6" stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#be185d" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-vertus" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#b07a4a" stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#5c3a1c" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-dbcinema" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#818cf8" stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#4338ca" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-dbcinema-web" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={accountAccent("dbcinema_web")} stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#047857" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-leo" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#c084fc" stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#7e22ce" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-diogo" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#fb923c" stopOpacity={0.95} />
                  <stop offset="100%" stopColor="#c2410c" stopOpacity={0.85} />
                </linearGradient>
                <linearGradient id="grad-ai" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#4ade80" stopOpacity={0.9} />
                  <stop offset="100%" stopColor="#15803d" stopOpacity={0.8} />
                </linearGradient>
                <linearGradient id="grad-damage" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#ffffff" stopOpacity={0.85} />
                  <stop offset="100%" stopColor="#cbd5e1" stopOpacity={0.65} />
                </linearGradient>
                <linearGradient id="grad-booked" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#cbd5e1" stopOpacity={0.7} />
                  <stop offset="100%" stopColor="#64748b" stopOpacity={0.55} />
                </linearGradient>
                {/* Ghost "predicted" bar — very low opacity slate, dashed border drawn on the Bar itself. */}
                <linearGradient id="grad-predicted" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#94a3b8" stopOpacity={0.22} />
                  <stop offset="100%" stopColor="#475569" stopOpacity={0.12} />
                </linearGradient>
                {/* Pending = V1's caution-tape pattern: translucent yellow tile + white diagonal stripes. */}
                <pattern
                  id="pending-stripe"
                  patternUnits="userSpaceOnUse"
                  width="14"
                  height="14"
                  patternTransform="rotate(-45)"
                >
                  <rect width="14" height="14" fill="rgba(234,179,8,0.6)" />
                  <line x1="0" y1="0" x2="0" y2="14" stroke="rgba(255,255,255,0.55)" strokeWidth={3} />
                </pattern>
                {/* Awaiting payment = orange caution-tape pattern (opposite stripe
                    angle from Pending so the two read distinctly when both stack
                    on the next-month bar). */}
                <pattern
                  id="awaiting-stripe"
                  patternUnits="userSpaceOnUse"
                  width="14"
                  height="14"
                  patternTransform="rotate(45)"
                >
                  <rect width="14" height="14" fill="rgba(251,146,60,0.55)" />
                  <line x1="0" y1="0" x2="0" y2="14" stroke="rgba(255,255,255,0.55)" strokeWidth={3} />
                </pattern>
                {/* Per-series line-mode gradients — use exact series color faded to transparent. */}
                {SERIES.map((s) => (
                  <linearGradient key={s.key} id={`grad-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.55} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
                  </linearGradient>
                ))}
                {/* Cumulative area gradient — green fading to transparent below the line. */}
                <linearGradient id="cumulative-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#22c55e" stopOpacity={0.42} />
                  <stop offset="60%" stopColor="#22c55e" stopOpacity={0.12} />
                  <stop offset="100%" stopColor="#22c55e" stopOpacity={0} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke="rgba(255,255,255,0.06)" strokeDasharray="0" />
              <XAxis
                dataKey="label"
                ticks={xAxisTicks}
                tick={{ fill: "#8b8fa3", fontSize: 9 }}
                axisLine={false}
                tickLine={false}
                interval={0}
              />
              {/* Left axis: cumulative (green) */}
              <YAxis
                yAxisId="left"
                orientation="left"
                tickFormatter={fmtK}
                tick={{ fill: "#22c55e", fontSize: 10 }}
                axisLine={false}
                tickLine={false}
                width={48}
              />
              {/* Right axis: monthly (blue) */}
              <YAxis
                yAxisId="right"
                orientation="right"
                tickFormatter={fmtK}
                tick={{ fill: "#6ea8fe", fontSize: 10 }}
                axisLine={false}
                tickLine={false}
                width={40}
              />
              <Tooltip
                cursor={{ fill: "rgba(255,255,255,0.04)" }}
                content={(props: TooltipContentProps<ValueType, NameType>) => {
                  const { active, payload, label } = props;
                  if (!active || !payload || payload.length === 0) return null;
                  // Filter zero/null entries; sort biggest first; collapse the predicted &
                  // cumulative-area duplicates the same series renders to keep tooltip tight.
                  const barData = payload[0]?.payload as Record<string, unknown> | undefined;
                  const barTotal = ACTUAL_KEYS.reduce((sum, key) => sum + (typeof barData?.[key] === "number" ? Number(barData[key]) : 0), 0);
                  const seen = new Set<string>();
                  const numValue = (p: { value?: ValueType }): number => {
                    const x = p.value;
                    if (typeof x === "number") return x;
                    if (typeof x === "string") return parseFloat(x) || 0;
                    return 0;
                  };
                  const rows = payload
                    .filter((p) => {
                      const v = numValue(p);
                      // Drop exact zeros AND tiny floats that would render as "£0".
                      if (Math.round(v) === 0) return false;
                      const k = String(p.name ?? "");
                      // Skip the cumulative-area duplicate row entirely.
                      if (k === "cumulative-area") return false;
                      if (seen.has(k)) return false;
                      seen.add(k);
                      return true;
                    })
                    .sort((a, b) => numValue(b) - numValue(a));
                  if (rows.length === 0 && chartMode !== "bars") return null;
                  return (
                    <div
                      style={{
                        background: "rgba(14,17,28,0.95)",
                        border: "1px solid rgba(255,255,255,0.12)",
                        borderRadius: 8,
                        fontSize: 12,
                        padding: "8px 10px",
                        minWidth: 180,
                        boxShadow: "0 8px 24px rgba(0,0,0,0.45)",
                      }}
                    >
                      <div style={{ color: "#e4e6eb", marginBottom: 6, fontWeight: 600 }}>{label}</div>
                      {chartMode === "bars" && <div data-revenue-bar-total style={{ display: "flex", justifyContent: "space-between", gap: 16, paddingBottom: 6, marginBottom: 6, borderBottom: "1px solid rgba(255,255,255,0.12)", color: "#fff", fontWeight: 700 }}><span>Actual revenue</span><span>{fmtGbp(barTotal)}</span></div>}
                      {chartMode === "bars" && <div style={{ color: "#cbd5e1", marginBottom: 6 }}>Rentals {cashPounds(Math.round((barTotal - (Number(barData?.damageClaims) || 0)) * 100))} · compensation {cashPounds(Math.round((Number(barData?.damageClaims) || 0) * 100))}</div>}
                      {rows.map((p, i) => {
                        const series = SERIES.find((s) => s.key === p.name);
                        const niceLabel =
                          p.name === "cumulative" ? "Cumulative" :
                          p.name === "cumulative-area" ? null :
                          p.name === "forecastLine" ? "Forecast total" :
                          p.name === "predictedRemainder" ? "Expected additional bookings" :
                          series?.label ?? String(p.name);
                        if (niceLabel === null) return null;
                        const dotColor = series?.color ?? (p.name === "cumulative" ? "#22c55e" : "#94a3b8");
                        const v = numValue(p);
                        return (
                          <div key={i} style={{ display: "flex", alignItems: "center", gap: 6, lineHeight: "18px" }}>
                            <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, background: dotColor }} />
                            <span style={{ color: "#94a3b8", flex: 1 }}>{niceLabel}</span>
                            <span style={{ color: "#e4e6eb", fontVariantNumeric: "tabular-nums" }}>£{v.toLocaleString("en-GB", { maximumFractionDigits: 0 })}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                }}
              />
              {hasLeoTakeoverBoundary && (
                <ReferenceLine
                  yAxisId="right"
                  x={fmtMonth(LEO_TAKEOVER_MONTH)}
                  position="start"
                  stroke="#f97316"
                  strokeWidth={1.5}
                  strokeDasharray="2 5"
                  strokeOpacity={0.65}
                  label={{
                    value: "Leo",
                    position: "top",
                    fill: "#fb923c",
                    fontSize: 9,
                    opacity: 0.58,
                  }}
                />
              )}
              {/* Stacked bars — actual revenue only. Forecast is a separate dashed line
                  so the current-month bar stays comparable to Month Confirmed. Only segments that can
                  cap the stack (aiBoost / damage / booked / pending)
                  get a rounded top, matching V1's borderRadius:3 selection.
                  Animated toggle: legend click → Recharts fades opacity over 350ms. */}
              {chartMode === "bars" && SERIES.filter((s) => s.key !== "predictedRemainder").map((s) => (
                <Bar
                  key={s.key}
                  yAxisId="right"
                  dataKey={s.key}
                  name={s.key}
                  stackId="monthly"
                  fill={s.fill}
                  radius={s.roundTop ? [4, 4, 0, 0] : 0}
                  maxBarSize={28}
                  isAnimationActive
                  animationDuration={650}
                  animationEasing="ease-in-out"
                />
              ))}
              {chartMode === "bars" && !hidden.predictedRemainder && (
                <Line
                  yAxisId="right"
                  type="monotone"
                  dataKey="forecastLine"
                  name="forecastLine"
                  stroke="#94a3b8"
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={{ r: 3, fill: "#94a3b8" }}
                  activeDot={{ r: 4, stroke: "#94a3b8", fill: "#0f1115", strokeWidth: 2 }}
                  isAnimationActive
                  animationDuration={650}
                />
              )}
              {chartMode === "lines" && SERIES.filter((s) => s.key !== "predictedRemainder").map((s) => (
                <Area
                  key={s.key}
                  yAxisId="right"
                  type="monotone"
                  dataKey={s.key}
                  name={s.key}
                  stroke={s.color}
                  strokeWidth={2}
                  fill={`url(#grad-${s.key})`}
                  fillOpacity={1}
                  isAnimationActive
                  animationDuration={900}
                  animationEasing="ease-out"
                  activeDot={{ r: 4, stroke: s.color, fill: "#0f1115", strokeWidth: 2 }}
                  hide={hidden[s.key] ?? false}
                />
              ))}
              {/* Line-mode forecast continuation: dashed slate area showing the
                  projected remainder for the current + future months. Mirrors
                  the bar-mode predictedRemainder so the line view also shows
                  forward-looking expectations. Gated on hidden.predictedRemainder
                  so the "Projected" toggle controls both modes uniformly. */}
              {chartMode === "lines" && !hidden.predictedRemainder && (
                <Area
                  yAxisId="right"
                  type="monotone"
                  dataKey="forecastLine"
                  name="forecastLine"
                  stroke="#94a3b8"
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  fill="url(#grad-predictedRemainder)"
                  fillOpacity={0.6}
                  isAnimationActive
                  animationDuration={900}
                  animationEasing="ease-out"
                  activeDot={{ r: 4, stroke: "#94a3b8", fill: "#0f1115", strokeWidth: 2 }}
                />
              )}
              {/* Vertical boundary marking where actuals end and projections begin.
                  Only renders in line mode. Gated on hidden.predictedRemainder
                  so the "Projected" legend pill hides this too. */}
              {chartMode === "lines" && rawCurrentMonth && !hidden.predictedRemainder && (
                <ReferenceLine
                  yAxisId="right"
                  x={fmtMonth(rawCurrentMonth)}
                  stroke="#94a3b8"
                  strokeDasharray="4 4"
                  strokeOpacity={0.5}
                  label={{
                    value: "Forecast →",
                    position: "top",
                    fill: "#94a3b8",
                    fontSize: 10,
                    opacity: 0.7,
                  }}
                />
              )}
              {/* Cumulative area: gradient falloff. Animation starts AFTER the line
                  finishes drawing (animationBegin) so the gradient doesn't bloom
                  ahead of the line stroke. */}
              <Area
                yAxisId="left"
                dataKey="cumulative"
                name="cumulative-area"
                type="monotone"
                stroke="none"
                fill="url(#cumulative-area)"
                isAnimationActive
                animationBegin={1100}
                animationDuration={500}
                animationEasing="ease-out"
                hide={hidden.cumulative ?? false}
                legendType="none"
              />
              {/* Cumulative — solid green line, left axis. Pulse dot only on the
                  final data point to draw the eye to the latest cumulative value. */}
              <Line
                yAxisId="left"
                dataKey="cumulative"
                name="cumulative"
                type="monotone"
                stroke="#22c55e"
                strokeWidth={2.5}
                dot={(props: { cx?: number; cy?: number; index?: number; payload?: { cumulative?: number | null } }) => {
                  const { cx, cy, index, payload } = props;
                  const isLast = index === data.length - 1;
                  if (!isLast || cx == null || cy == null || payload?.cumulative == null) {
                    return <g key={index} />;
                  }
                  // Gentle pulse: small amplitude, slow cadence — "alive" not flashy.
                  return (
                    <g key={index}>
                      <circle cx={cx} cy={cy} r={4} fill="#22c55e" opacity={0.4}>
                        <animate attributeName="r"       values="4;8;4"     dur="2.6s" repeatCount="indefinite" />
                        <animate attributeName="opacity" values="0.4;0;0.4" dur="2.6s" repeatCount="indefinite" />
                      </circle>
                      <circle cx={cx} cy={cy} r={3} fill="#22c55e" stroke="#0b0e18" strokeWidth={1.5} />
                    </g>
                  );
                }}
                activeDot={{ r: 5, fill: "#22c55e" }}
                isAnimationActive
                animationDuration={1200}
                animationEasing="ease-out"
                hide={hidden.cumulative ?? false}
              />
              {/* Usual-month baseline is a separate reference from the estimate. */}
              {raw && expectedMonthlyTarget > 0 && !hidden.target && (() => {

                const rawWithMonth = raw as typeof raw & { currentMonth?: string };
                const target = expectedMonthlyTarget;
                const currentLabel = data.find((d) => d.month === rawWithMonth.currentMonth)?.label;
                if (!currentLabel || target <= 0) return null;
                return (
                  <ReferenceDot
                    yAxisId="right"
                    x={currentLabel}
                    y={target}
                    ifOverflow="extendDomain"
                    shape={(props: { cx?: number; cy?: number }) => {
                      const { cx, cy } = props;
                      if (cx == null || cy == null) return <g />;
                      // Match bar width (maxBarSize 28 → ±16). Bright yellow line + glow + label.
                      const w = 18;
                      const fmtTarget = target >= 1000 ? "£" + (target / 1000).toFixed(1) + "k" : "£" + Math.round(target);
                      return (
                        <g>
                          <line
                            x1={cx - w} x2={cx + w} y1={cy} y2={cy}
                            stroke="#facc15" strokeWidth={2.5} strokeDasharray="5 3"
                            style={{ filter: "drop-shadow(0 0 4px rgba(250,204,21,0.55))" }}
                          />
                          <line x1={cx - w} x2={cx - w} y1={cy - 3} y2={cy + 3} stroke="#facc15" strokeWidth={2} />
                          <line x1={cx + w} x2={cx + w} y1={cy - 3} y2={cy + 3} stroke="#facc15" strokeWidth={2} />
                          <text
                            x={cx - w - 5} y={cy + 3} textAnchor="end"
                            fill="#facc15" fontSize={9.5} fontWeight={700}
                            style={{ filter: "drop-shadow(0 0 3px rgba(0,0,0,0.6))" }}
                          >
                            usual {fmtTarget}
                          </text>
                        </g>
                      );
                    }}
                  />
                );
              })()}
            </ComposedChart>
          </ResponsiveContainer>
        )}

      </Card>
    </>
  );
}
