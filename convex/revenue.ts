import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { startDateWindow, accountStatusRows, type ItemAnalyticsInputs } from "./lib/analytics_source_order";
import { claimRevenuePayout } from "./lib/claimRevenue";
import { loadPricingRows } from "./lib/pricing_input_cache";
import { internalQuery, query, internalQueryOf } from "./owner_functions";
import { v } from "convex/values";
import { SLOW_WIDGET_MAX_AGE_MS } from "./lib/widget_mv";
import { dedupByLogicalRental, effectiveDate, isConfirmedWithDates, isLive, isPaidWebsiteRevenue, isPaidHyggloCancellation, isPendingVerification, netOf, revenueDate } from "./lib/reservations/predicates";
import { realisedMonthRevenue, rentalMonthProjectionInputs, isRealisedMonthRow } from "./lib/reservations/monthRevenue";
import { websiteCashBreakdown } from "./lib/websiteCashTiming";
import { computeEarningsByPeriod, readCachedEarnings, readEarningsSource } from "./mv/earnings_by_period";
import { ACCOUNT_ALL, ACCOUNTS } from "./mv/constants";
import { assembleLifetimeAll, publicLifetimePayload } from "./mv/lifetime_parts";
import { ACCOUNT_SLUGS } from "./lib/reservations/accounts";
import { projectCurrentMonth, previousMonthKeys, trailingBaseline } from "./lib/month_projection";
import { isPaid, isAwaitingPayment } from "./order_step_semantics";
import { computeMissedRevenue, OWNER_SHARE } from "./lib/missed_revenue";
import { missedAnalyticsKey, ownerAnalyticsCovers, readOwnerAnalytics } from "./lib/owner_analytics";
import {
  tieredCreditTotals,
  type AiDecisionLite,
  type AiDecisionAuditLite,
} from "./lib/ai_attribution";
import { diagnoseDenialAvailability } from "./lib/availability";
import {
  buildCommitmentMap,
  diagnoseDenialCapacity,
  isCompletedCommitting,
} from "./lib/capacity_gap";
import {
  attributeRevenue,
  type RentalForAttribution,
} from "./lib/revenue_attribution";
import { resolveListingToInventory } from "./lib/listing_equivalence";
import { MASTER_INVENTORY_KEYS } from "./lib/item_matcher";
import {
  computeMissedAndDeniedByCategory,
  fetchMissedDeniedData,
  isOwnerDeniedLike,
  kindFromKeywords,
  missedLabelFor,
  r2,
  MISSED_KIND_LABELS,
  MISSED_PALETTE,
  MISSED_OTHER_COLOR,
  MISSED_UNMATCHED_COLOR,
} from "./mv/missed_denied_compute";

/** Bounded list of provider earnings that require invoice reconciliation. */
export const earningsNeedingReview = query({
  args: { accountSlug: v.union(v.string(), v.null()) },
  handler: async (ctx, { accountSlug }) => {
    const records = accountSlug
      ? await ctx.db.query("reservations").withIndex("by_hygglo_income_review", q =>
          q.eq("hygglo_income_review", true).eq("account_slug", accountSlug)).take(51)
      : await ctx.db.query("reservations").withIndex("by_hygglo_income_review", q =>
          q.eq("hygglo_income_review", true)).take(51);
    return { truncated: records.length > 50, records: records.slice(0, 50).map(r => ({
      id: r._id, order: r.hygglo_order_id, account: r.account_slug,
      month: revenueDate(r)?.slice(0, 7), reported: r.hygglo_reported_income_gbp,
      currentlyCounted: r.net_to_owner_gbp,
    })) };
  },
});

// `isOwnerDeniedLike` moved to ./mv/missed_denied_compute (imported above) so the
// single-pass compute and revenue.ts drill-downs share ONE definition.

/**
 * W04 Earnings Chart — revenue grouped by month or week.
 *
 * Phase 6b (2026-05-24): swapped from live compute to mv_earnings_by_period.
 * The MV stores 24 months of buckets per (account, granularity); this query
 * slices the tail to the requested `months` window. Cold-start fallback
 * runs the live compute for the first cron tick post-deploy.
 */
export async function loadEarningsByPeriod(
  ctx: QueryCtx,
  { accountSlug, granularity, months }: {
    accountSlug: string | null;
    granularity: "monthly" | "weekly";
    months: number;
  },
) {
    const cached = await readCachedEarnings(ctx, accountSlug ?? ACCOUNT_ALL, granularity, months);
    if (cached) return cached;
    // Use the canonical build during cold start or while the old cache basis
    // rolls over. The account/date indexes bound this to the requested range.
    const now = new Date();
    const reservations = await readEarningsSource(ctx, accountSlug, now, months);
    const rows = computeEarningsByPeriod({ reservations, generatedAt: now.getTime() });
    return rows.find(row => row.account === ACCOUNT_ALL && row.granularity === granularity)?.buckets ?? [];
}

export const getEarningsByPeriod = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    granularity: v.union(v.literal("monthly"), v.literal("weekly")),
    months: v.number(),
  },
  handler: async (ctx, args) => loadEarningsByPeriod(ctx, args),
});

/**
 * W14 Missed Revenue — denial losses + pricing_catalog estimated gap.
 *
 * Phase 6a (2026-05-24): swapped from live compute to mv_missed_revenue
 * lookup. The MV refresher (master.refreshFast, hourly) pre-aggregates
 * per (account, days), so this query is now a single indexed row read
 * regardless of how many reservations/denials mutate. Cold-start fallback
 * delegates to the live helper for the first cron tick after deploy and
 * for any non-standard `days` window the MV doesn't pre-compute.
 */
export async function loadMissedRevenue(
  ctx: QueryCtx,
  { accountSlug, days, _bypassMv }: {
    accountSlug: string | null;
    days: number;
    _bypassMv?: boolean;
  },
) {
    // Turned-away DEMAND, classified live (2026-06-27 overhaul). The old
    // idle-capacity mv_missed_revenue is no longer read — idle days × price was
    // not actually missed revenue. Serve the last published row while a rebuild
    // is queued; other windows and a missing row stay live.
    if (!_bypassMv && ownerAnalyticsCovers(accountSlug, days)) {
      const cached = await readOwnerAnalytics<Awaited<ReturnType<typeof computeMissedRevenue>>>(ctx, missedAnalyticsKey(accountSlug, days));
      if (cached) return cached;
    }
    const result = await computeMissedRevenue(ctx, accountSlug, days);
    return {
      totalMissed: result.totalMissed,
      lostRevenueTotal: result.lostRevenueTotal,
      missedMarketingTotal: result.missedMarketingTotal,
      denialTotal: result.denialTotal,
      lostItems: result.lostItems,
      marketingItems: result.marketingItems,
      denialLosses: result.denialLosses,
    };
}

export const getMissedRevenue = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => loadMissedRevenue(ctx, args),
});

export const __service_getMissedRevenue = internalQueryOf(getMissedRevenue);

/**
 * W15 Investment Scorecard — ROI using items.acquisition_cost_gbp
 */
export function computeInvestmentScorecard(input: ItemAnalyticsInputs, accountSlug: string | null, now = Date.now()) {
  const allItems = input.items;
  // Only count active non-marketing items WITH known acquisition cost (null items excluded, not treated as 0)
  const itemsWithCost = allItems.filter(
    (i) => !i.is_marketing_only && i.status !== "inactive" && i.status !== "archived" &&
           i.acquisition_cost_gbp != null && i.acquisition_cost_gbp > 0
  );
  const totalInvested = itemsWithCost.reduce((sum, i) => sum + (i.acquisition_cost_gbp ?? 0), 0);
  const itemsWithCostCount = itemsWithCost.length;
  const itemsMissingCostCount = allItems.filter(
    (i) => !i.is_marketing_only && i.status === "active" && (i.acquisition_cost_gbp == null || i.acquisition_cost_gbp === 0)
  ).length;

  // 2-year window for lifetime ROI scorecard. Same trade-off as
  // intel.ts:getItemROIRanking — forward-safe today, migrate to MV when
  // history > 2y.
  const roiScorecardCutoff = new Date(now - 730 * 86400000)
    .toISOString()
    .slice(0, 10);
  let reservations = accountSlug
    ? accountStatusRows(input.reservations, accountSlug)
    : startDateWindow(input.reservations, roiScorecardCutoff);
  // The account-prefixed index avoids reading every other account's rental
  // history for each per-account MV row. Keep the same 730-day cutoff after
  // the indexed account read; the prefix also preserves any future status.
  if (accountSlug) {
    reservations = reservations.filter(
      (r) => r.start_date != null && r.start_date >= roiScorecardCutoff,
    );
  }
  // REVENUE-SUM CANON (order_step_semantics.ts): exclude
  //   • obsolete / cancelled / declined rows,
  //   • future-dated rows (haven't earned yet),
  //   • rows where the renter has not paid escrow yet (APPROVED /
  //     FUNDS_RESERVED carry poller-populated gross_paid_gbp but it's
  //     a would-pay projection, not a cash event).
  // Older rows imported from v1 have null order_step + status="completed"
  // — those ARE realised revenue, so accept them via the v1-legacy escape
  // hatch (mirrors isPaidWithV1Legacy in predicates.ts).
  const todayStr = new Date(now).toISOString().slice(0, 10);
  const realisedReservations = reservations.filter((r) => {
    if (r.is_obsolete) return false;
    if (r.status === "cancelled" || r.status === "declined") return false;
    const startDate = r.start_date as string | undefined;
    if (startDate && startDate > todayStr) return false;
    if (r.order_step) return isPaid(r.order_step);
    // v1 imports: no order_step, but status="completed" on every paid row.
    return r.status === "confirmed" || r.status === "completed";
  });
  // NET take-home (post ~36% Hygglo fee) to match every other revenue widget.
  // Previously summed GROSS, which inflated revenue + ROI ~1.5x.
  const totalRevenue = realisedReservations.reduce(
    (sum, r) => sum + (r.net_to_owner_gbp ?? (r.gross_paid_gbp ?? 0) * OWNER_SHARE),
    0
  );

  const netProfit = totalRevenue - totalInvested;
  const roiPct =
    totalInvested > 0 ? (netProfit / totalInvested) * 100 : 0;

  // Monthly rate from earliest reservation
  const sortedDates = realisedReservations
    .filter((r) => r.start_date)
    .map((r) => r.start_date as string)
    .sort();
  const earliestDate =
    sortedDates.length > 0 ? new Date(sortedDates[0]) : new Date(now);
  const monthsElapsed = Math.max(
    1,
    (now - earliestDate.getTime()) / (1000 * 60 * 60 * 24 * 30)
  );
  const monthlyRate = totalRevenue / monthsElapsed;
  const paybackMonths =
    monthlyRate > 0 ? totalInvested / monthlyRate : Infinity;

  return {
    totalInvested,
    totalRevenue,
    netProfit,
    roiPct,
    paybackMonths: isFinite(paybackMonths) ? paybackMonths : null,
    monthlyRate,
    itemsWithCostCount,
    itemsMissingCostCount,
  };
}

export const getInvestmentScorecard = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, _bypassMv }) => {
    // 2026-07-12 cost audit: MV fast path RESTORED. The 2026-06-27 NET rework
    // disconnected the reader "for correctness" but left the daily refresher
    // running — and the refresher calls THIS handler with _bypassMv, so the
    // cached payload has carried the current NET shape since the rework
    // shipped. The disconnect meant every open tab re-ran a full items scan
    // + 730d reservations scan on every poller write (~24 GB/period) while
    // a correct daily row sat unread. Stale/missing rows fall through live.
    if (!_bypassMv) {
      const row = await ctx.db
        .query("mv_investment_scorecard")
        .withIndex("by_account", (q) => q.eq("account", accountSlug ?? "all"))
        .first();
      if (row && Date.now() - (row.generatedAt ?? 0) <= SLOW_WIDGET_MAX_AGE_MS) {
        return row.payload;
      }
    }
    const items = await ctx.db.query("items").collect();
    const cutoff = new Date(Date.now() - 730 * 86400000).toISOString().slice(0,10);
    const reservations = accountSlug
      ? await ctx.db.query("reservations").withIndex("by_account_status", q => q.eq("account_slug", accountSlug)).collect()
      : await ctx.db.query("reservations").withIndex("by_start_date", q => q.gte("start_date", cutoff)).collect();
    return computeInvestmentScorecard({ reservations, items }, accountSlug);

  },
});

/**
 * W03 Lifetime Revenue Chart — monthly stacked bars + cumulative line
 * Returns every month from first reservation to today (inclusive), with zeros for empty months.
 * accountSlug: null = all accounts combined
 */

/**
 * W03 Lifetime Revenue Chart — full series: organic per account, AI Boost,
 * damage/claims, booked-next, pending-next, cumulative line, forecast.
 * Returns months from first reservation through current+3 (forecast tail).
 * accountSlug: null = all accounts combined
 */
export async function loadLifetimeByMonth(
  ctx: QueryCtx,
  { accountSlug, _bypassMv }: { accountSlug: string | null; _bypassMv?: boolean },
) {
    if (!_bypassMv) {
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_lifetime_revenue")
        .withIndex("by_account", (q) => q.eq("account", accountKey))
        .first();
      if (cached?.payload?.accountBreakdownVersion === 4 &&
          cached.payload.realisedHistoryVersion === 1 &&
          ((accountSlug && accountSlug !== "dbcinema_web") || cached.payload.websiteCashVersion === 1)) return publicLifetimePayload(cached.payload);
    }
    return publicLifetimePayload(computeLifetimeByMonth(await loadLifetimeInputs(ctx, accountSlug), accountSlug));
}

export const getLifetimeByMonth = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => loadLifetimeByMonth(ctx, args),
});

type LifetimeInputs = {
  aiActiveFrom: string;
  boostRate: number;
  allReservations: Doc<"reservations">[];
  websiteCash: Awaited<ReturnType<typeof websiteCashBreakdown>>;
  allAiDecisions: AiDecisionLite[];
  allAiAudits: AiDecisionAuditLite[];
  histByMonth: Map<string, {
    total: number; damage: number; totalOverallMade: number;
    dbcinema?: number; leo?: number; daniel?: number; vertus?: number;
  }>;
  allClaims: Doc<"insurance_claims">[];
  firstGlobalReservation: { start_date?: string } | null;
};

async function loadLifetimeInputs(ctx: QueryCtx, accountSlug: string | null): Promise<LifetimeInputs> {
  const settings = await ctx.db.query("settings").first();
  const aiActiveFrom: string = (settings as unknown as Record<string, string>)?.ai_active_from ?? "2026-02";
  const boostRate: number = (settings as unknown as Record<string, number>)?.ai_boost_rate ?? 0.24;
  const allReservations = accountSlug
    ? await ctx.db
        .query("reservations")
        .withIndex("by_account_slug", (q) => q.eq("account_slug", accountSlug))
        .collect()
    : await ctx.db.query("reservations").collect(); // check-patterns:ok — lifetime aggregate; TODO back with an MV
  const websiteCash = await websiteCashBreakdown(ctx, accountSlug, allReservations);
  const decisionRows = accountSlug
    ? await ctx.db.query("ai_decision").withIndex("by_account_status", (q) => q.eq("account_slug", accountSlug)).collect()
    : await ctx.db.query("ai_decision").collect();
  const allAiDecisions = decisionRows as unknown as AiDecisionLite[];
  const allAiAudits = (await ctx.db.query("ai_decision_audit").collect()) as unknown as AiDecisionAuditLite[];
  const histRows = await ctx.db.query("historical_revenue").collect();
  const histByMonth = new Map<string, {
    total: number; damage: number; totalOverallMade: number;
    dbcinema?: number; leo?: number; daniel?: number; vertus?: number;
  }>();
  for (const row of histRows) {
    histByMonth.set(row.month, {
      total: row.total_revenue_gbp,
      damage: row.damage_costs_gbp,
      totalOverallMade: row.total_overall_made_gbp ?? 0,
      dbcinema: (row as unknown as Record<string, number>).dbcinema_revenue_gbp,
      leo: (row as unknown as Record<string, number>).leo_revenue_gbp,
      daniel: (row as unknown as Record<string, number>).daniel_revenue_gbp,
      vertus: (row as unknown as Record<string, number>).vertus_revenue_gbp,
    });
  }
  const allClaims = await ctx.db.query("insurance_claims").collect();
  const firstGlobalReservation = accountSlug
    ? await ctx.db.query("reservations").withIndex("by_start_date", (q) => q).first()
    : null;
  return { aiActiveFrom, boostRate, allReservations, websiteCash, allAiDecisions, allAiAudits, histByMonth, allClaims, firstGlobalReservation };
}

function earliestStartRow(rows: Doc<"reservations">[]) {
  let best: Doc<"reservations"> | null = null;
  for (const row of rows) {
    if (!best) { best = row; continue; }
    const a = best.start_date as string | undefined;
    const b = row.start_date as string | undefined;
    if (a === b) { if (row._creationTime < best._creationTime) best = row; continue; }
    if (b === undefined) { best = row; continue; }
    if (a === undefined) continue;
    if (b < a) best = row;
  }
  return best;
}

function scopeLifetimeInputs(full: LifetimeInputs, accountSlug: string): LifetimeInputs {
  return {
    ...full,
    allReservations: full.allReservations.filter((row) => row.account_slug === accountSlug),
    allAiDecisions: full.allAiDecisions.filter((row) => (row as { account_slug?: string }).account_slug === accountSlug),
    websiteCash: accountSlug === "dbcinema_web" ? full.websiteCash : null,
    firstGlobalReservation: earliestStartRow(full.allReservations),
  };
}

function computeLifetimeByMonth(loaded: LifetimeInputs, accountSlug: string | null) {
  const {
    aiActiveFrom: AI_ACTIVE_FROM, boostRate, allReservations, websiteCash,
    allAiDecisions, allAiAudits, histByMonth, allClaims, firstGlobalReservation,
  } = loaded;
    const allDates = allReservations
      .filter((r) => r.start_date)
      .map((r) => r.start_date as string)
      .sort();

    // Determine the earliest month across live reservations AND historical data
    const histMonths = [...histByMonth.keys()].sort();
    const firstHistMonth = histMonths[0] ?? null;
    const reservationDates = [
      ...(accountSlug && firstGlobalReservation?.start_date ? [firstGlobalReservation.start_date] : []),
      ...(allDates[0] ? [allDates[0]] : []),
      ...allReservations
        .filter((r) => isPaidWebsiteRevenue(r as any) && !!r.revenue_date)
        .map((r) => r.revenue_date as string),
      ...allReservations.filter(isPaidHyggloCancellation).map(r => r.cancellation_revenue_date!),
    ].sort();
    const firstReservationDate = reservationDates[0];
    const firstResMonth = firstReservationDate
      ? firstReservationDate.slice(0, 7)
      : null;

    const firstMonth =
      firstResMonth && firstHistMonth
        ? firstResMonth < firstHistMonth ? firstResMonth : firstHistMonth
        : firstResMonth ?? firstHistMonth;

    if (!firstMonth) {
      return {
        accountBreakdownVersion: 4,
        realisedHistoryVersion: 1,
        websiteCashVersion: 1,
        websiteCash,
        months: [],
        totalRevenue: 0,
        avgMonthly: 0,
        strongestMonth: null,
        weakestMonth: null,
        boostRate,
        aiActiveFrom: AI_ACTIVE_FROM,
        forecast: [],
        _parts: { realisedToDate: 0, bookedRemainder: 0, recent: [0, 0, 0] },
      };
    }
    const now = new Date();
    const currentMonth = now.toISOString().slice(0, 7);
    const forecastEnd = new Date(now.getFullYear(), now.getMonth() + 4, 1);

    const monthKeys: string[] = [];
    {
      const c = new Date(firstMonth + "-01");
      while (c < forecastEnd) {
        monthKeys.push(c.toISOString().slice(0, 7));
        c.setMonth(c.getMonth() + 1);
      }
    }

    const filtered = accountSlug
      ? allReservations.filter((r) => r.account_slug === accountSlug)
      : allReservations;

    // Insurance claims — only those EXPLICITLY credited to a month by the
    // owner (stage='added_to_revenue') contribute to the lifetime chart.
    // payout_amount_gbp is the recovered figure (may differ from amount_gbp).
    // Source: pipeline in InsuranceClaimsDrawer.tsx → creditToRevenue mutation.
    const claimsByMonth = new Map<string, number>();
    const excludedClaimMonths = new Set(allClaims.filter(c => c.revenue_excluded_at !== undefined && c.credited_to_month)
      .map(c => c.credited_to_month!));
    for (const c of allClaims) {
      if (accountSlug && c.account_slug !== accountSlug) continue;
      const credited = (c as any).credited_to_month as string | undefined;
      const payout = claimRevenuePayout(c);
      if (!credited || !payout) continue;
      claimsByMonth.set(credited, r2((claimsByMonth.get(credited) ?? 0) + payout));
    }

    // Historical damage costs — overlay onto claimsByMonth if no tracked claim exists.
    if (!accountSlug) {
      for (const [month, hist] of histByMonth) {
        if (hist.damage > 0 && !claimsByMonth.has(month) && !excludedClaimMonths.has(month)) {
          claimsByMonth.set(month, hist.damage);
        }
      }
    }

    const dbGross = new Map<string, number>();
    const webGross = new Map<string, number>();
    const leoGross = new Map<string, number>();
    // diogo — live-only account (no v1 / historical_revenue rows). Its realised
    // gross flows purely through this map (mirrors leoGross), keeping diogo's
    // revenue out of the dbcinema bucket (the `else` fallback below).
    const diogoGross = new Map<string, number>();
    const bookedByMonth = new Map<string, number>();
    const pendingByMonth = new Map<string, number>();
    // "Awaiting payment" = owner-accepted but renter not-yet-paid (APPROVED |
    // FUNDS_RESERVED). Surfaced separately from bookedNext so commitments
    // are visible without inflating realised/booked revenue. See
    // order_step_semantics.ts REVENUE-SUM CANON.
    const awaitingPaymentByMonth = new Map<string, number>();

    // Dedup by canonical logical-rental key (hygglo_order_id > v1_rental_id
    // > renter+dates+account composite). Collisions keep the row with the
    // highest net_to_owner_gbp — revenue-safe vs the prior "keep first".
    // Shared with dashboard.getStatsDrawerData via dedupByLogicalRental.
    const dedupedFiltered = dedupByLogicalRental(filtered as any) as typeof filtered;

    // Historical bars use the same eligibility and deduplication contract as
    // Month Confirmed. Group first so each month is evaluated independently.
    const historicalRows = new Map<string, typeof filtered>();
    for (const res of filtered) {
      const month = revenueDate(res)?.slice(0, 7);
      if (!month || month >= currentMonth) continue;
      const rows = historicalRows.get(month) ?? [];
      rows.push(res);
      historicalRows.set(month, rows);
    }
    const historicalRentals = new Map<string, typeof filtered>();
    for (const [month, rows] of historicalRows) {
      const rentals = realisedMonthRevenue(rows, month).rentals;
      historicalRentals.set(month, rentals);
      for (const res of rentals) {
        const slug = res.account_slug ?? "dbcinema";
        const amounts = slug === "leo" ? leoGross : slug === "dbcinema_web" ? webGross :
          slug === "diogo" ? diogoGross : dbGross;
        amounts.set(month, r2((amounts.get(month) ?? 0) + netOf(res)));
      }
    }

    for (const res of dedupedFiltered) {
      const dateStr = revenueDate(res as any);
      if (!dateStr) continue;
      const paidWebsiteRevenue = isPaidWebsiteRevenue(res as any) && !!res.revenue_date;
      if (!paidWebsiteRevenue && (res.is_obsolete || res.status === "cancelled" || res.status === "declined")) continue;
      // Past/current-month bars represent realised revenue — only count
      // confirmed (FUNDS_RESERVED+ per the source-filter rule) or completed.
      // Pending (renter paid, doc verification in flight → order_step==="VERIFIED")
      // is shown ONLY in the next-month "Pending" overlay, never as historical
      // revenue. Standardised on canonical isPendingVerification (R2, 2026-05-22).
      const isPending = isPendingVerification(res as any) && !paidWebsiteRevenue;
      const amount = res.net_to_owner_gbp ?? 0;
      const isFutureRes = dateStr.slice(0, 7) > currentMonth;

      // Pending bucket = ALL currently-pending verifications (regardless of
      // start_date). This matches the Active Rentals widget's pending_value_gbp,
      // which sums netOf(r) for every isPendingVerification(r) row (see
      // convex/dashboard.ts:getStatsDrawerData → pendingValueGbp). Rolling
      // them into the next-month overlay bucket lets the lifetime chart
      // surface the same forward-looking pending revenue figure.
      if (isPending) {
        const mo = dateStr.slice(0, 7);
        pendingByMonth.set(mo, r2((pendingByMonth.get(mo) ?? 0) + amount));
        continue;
      }

      if (isFutureRes) {
        const futureMo = dateStr.slice(0, 7);
        {
          // REVENUE-SUM CANON: only paid rows count as booked revenue.
          // APPROVED / FUNDS_RESERVED rows have poller-populated prices but
          // the renter has not funded escrow yet — surface them in the
          // awaitingPayment bucket so commitments stay visible without
          // inflating booked / realised totals. (incident 2026-05-23: June
          // 2026 dbcinema showed £970 booked vs only £281 actually paid.)
          if (isPaid(res.order_step)) {
            bookedByMonth.set(futureMo, r2((bookedByMonth.get(futureMo) ?? 0) + amount));
          } else if (isAwaitingPayment(res.order_step)) {
            awaitingPaymentByMonth.set(futureMo, r2((awaitingPaymentByMonth.get(futureMo) ?? 0) + amount));
          }
          // REQUEST / null / dead rows: deliberately dropped (no commitment).
        }
        continue;
      }

      // Past and current months are calculated by realisedMonthRevenue.
    }

    // ── CURRENT-MONTH per-slug buckets — single source of truth ──────
    // Replace the inline loop with `realisedMonthRevenue`, which is the
    // same helper called by `dashboard.getStatsDrawerData` for the Month
    // Confirmed tile. Per-account scoped so the lifetime chart's renter
    // breakdown adds up to the tile.
    //
    // Note: dedup runs PER ACCOUNT here (matching the dashboard's
    // accountSlug-scoped path). Cross-account dedup would only matter if
    // the same hygglo_order_id appeared under two slugs, which never
    // happens in this dataset.
    {
      // Iterate ACCOUNT_SLUGS so adding a 5th account picks up automatically
      // here AND in dashboard.getStatsDrawerData's runtime invariant. Today
      // dbcinema/website/leo/diogo have live gross maps; daniel/vertus join the
      // per-account `byAccount` totals below via hist + isFuture branches.
      const perSlug = Object.fromEntries(
        ACCOUNT_SLUGS.map((slug) => [slug, realisedMonthRevenue(filtered as any, currentMonth, slug)]),
      ) as Record<(typeof ACCOUNT_SLUGS)[number], ReturnType<typeof realisedMonthRevenue>>;
      const dbCurrent = perSlug.dbcinema.netGbp;
      if (perSlug.dbcinema_web.netGbp > 0) webGross.set(currentMonth, r2(perSlug.dbcinema_web.netGbp));
      if (dbCurrent > 0) dbGross.set(currentMonth, r2(dbCurrent));
      if (perSlug.leo.netGbp > 0) leoGross.set(currentMonth, r2(perSlug.leo.netGbp));
      if (perSlug.diogo.netGbp > 0) diogoGross.set(currentMonth, r2(perSlug.diogo.netGbp));
      // daniel/vertus realised current-month buckets are derived elsewhere
      // (hist columns + paid filter); if a future account joins the realised
      // bar directly, surface it here by extending the map writes above.
    }

    const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

    type AiAttributionMonth = {
      hard_ai_gbp: number;
      soft_ai_gbp: number;
      soft_ai_credit_gbp: number;
      baseline_gbp: number;
      assisted_gbp: number;
      hard_count: number;
      soft_count: number;
      assisted_count: number;
      baseline_count: number;
    };

    type MonthRow = {
      month: string;
      monthLabel: string;
      dbcinemaOrganic: number;
      dbcinemaWebOrganic: number;
      leoOrganic: number;
      diogoOrganic: number;
      danielOrganic: number;
      vertusOrganic: number;
      aiBoost: number;
      damageClaims: number;
      bookedNext: number;
      pendingNext: number;
      awaitingPaymentNext: number;
      cumulative: number;
      count: number;
      // v1-parity response shape
      revenue: number;
      byAccount: { dbcinema_web: number; dbcinema: number; leo: number; diogo: number; daniel: number; vertus: number };
      damage: number;
      aiAttribution: AiAttributionMonth;
    };

    // ── Bucket dedup'd, scoped reservations by their effective month ───
    // We re-use the same scope rules as the gross-summing loop above
    // (skip obsolete/cancelled/declined/pending; only past/current months).
    // This array is what tieredCreditTotals classifies per month.
    const resByMonth = new Map<string, Array<typeof dedupedFiltered[number]>>();
    for (const res of dedupedFiltered) {
      const dateStr = revenueDate(res as any);
      if (!dateStr) continue;
      const paidWebsiteRevenue = isPaidWebsiteRevenue(res as any) && !!res.revenue_date;
      if (!paidWebsiteRevenue && (res.is_obsolete || res.status === "cancelled" || res.status === "declined" || isPendingVerification(res as any))) continue;
      const mo = dateStr.slice(0, 7);
      if (mo > currentMonth) continue;
      let arr = resByMonth.get(mo);
      if (!arr) {
        arr = [];
        resByMonth.set(mo, arr);
      }
      arr.push(res);
    }

    const rows: MonthRow[] = [];
    let cumulative = 0;

    for (const mo of monthKeys) {
      const [yr, mIdx] = mo.split("-").map(Number);
      const label = MONTH_NAMES[mIdx - 1] + " " + String(yr).slice(2);
      const isFuture = mo > currentMonth;

      let dbOrganic = 0;
      let webOrganic = 0;
      let leoOrganic = 0;
      let diogoOrganic = 0;
      let danielOrganic = 0;
      let vertusOrganic = 0;
      let aiBoost = 0;
      let damageClaims = 0;
      let bookedNextVal = 0;
      let pendingNextVal = 0;
      let awaitingPaymentNextVal = 0;
      // AI tiered attribution accumulator (default empty; populated below
      // whenever the month has live reservations in scope).
      let aiAttrMonth: AiAttributionMonth = {
        hard_ai_gbp: 0,
        soft_ai_gbp: 0,
        soft_ai_credit_gbp: 0,
        baseline_gbp: 0,
        assisted_gbp: 0,
        hard_count: 0,
        soft_count: 0,
        assisted_count: 0,
        baseline_count: 0,
      };

      if (!isFuture) {
        const dbRaw = dbGross.get(mo) ?? 0;
        const leoRaw = leoGross.get(mo) ?? 0;
        const diogoRaw = diogoGross.get(mo) ?? 0;
        const webRaw = webGross.get(mo) ?? 0;
        const totalRaw = dbRaw + webRaw + leoRaw + diogoRaw;
        // Website revenue has no legacy Hygglo historical column.
        webOrganic = webRaw;
        const hist = histByMonth.get(mo);

        // Determine whether per-account hist columns are present for this month.
        // These columns surface regardless of totalOverallMade (fixes gate bug for 2024-08+ leo).
        const hasPerAccountHist = hist &&
          (hist.dbcinema !== undefined || hist.leo !== undefined ||
           hist.daniel !== undefined || hist.vertus !== undefined);

        if (!accountSlug && hist && hist.totalOverallMade > 0) {
          // v1 pre-tracking window (2022-08→2024-07): totalOverallMade is the definitive total.
          // Use stored per-account splits when available (populated by extended backfill script).
          // Fall back to v1's subtraction formula if splits not yet written.
          damageClaims = excludedClaimMonths.has(mo) ? (claimsByMonth.get(mo) ?? 0) : hist.damage;
          if (hasPerAccountHist) {
            // Per-account splits already computed + stored by backfill script
            dbOrganic = hist.dbcinema ?? 0;
            leoOrganic = hist.leo ?? 0;
            danielOrganic = hist.daniel ?? 0;
            vertusOrganic = hist.vertus ?? 0;
          } else {
            // Legacy fallback: v1's ratio-cap + 50/50 split on remainder
            const netRental = hist.totalOverallMade - hist.damage;
            const totalTracked = dbRaw + leoRaw;
            let cappedDb = dbRaw;
            let cappedLeo = leoRaw;
            if (totalTracked > netRental && totalTracked > 0) {
              const ratio = netRental / totalTracked;
              cappedDb = r2(dbRaw * ratio);
              cappedLeo = r2(leoRaw * ratio);
            }
            const cappedTracked = cappedDb + cappedLeo;
            const remainder = Math.max(0, netRental - cappedTracked);
            dbOrganic = cappedDb;
            leoOrganic = cappedLeo;
            danielOrganic = r2(remainder / 2);
            vertusOrganic = r2(remainder - danielOrganic);
          }
        } else if (!accountSlug && hasPerAccountHist) {
          // Per-account hist columns present (e.g. 2024-08+ leo activity, or zero-live months).
          // Stored values take precedence; live gross is fallback for any absent column.
          dbOrganic = hist!.dbcinema !== undefined ? hist!.dbcinema : dbRaw;
          leoOrganic = hist!.leo !== undefined ? hist!.leo : leoRaw;
          diogoOrganic = diogoRaw; // diogo is live-only — no hist column to prefer
          danielOrganic = hist!.daniel !== undefined ? hist!.daniel : 0;
          vertusOrganic = hist!.vertus !== undefined ? hist!.vertus : 0;
          damageClaims = excludedClaimMonths.has(mo) ? (claimsByMonth.get(mo) ?? 0) :
            hist!.damage > 0 ? hist!.damage : (claimsByMonth.get(mo) ?? 0);
          aiBoost = 0; // already baked into hist splits
        } else if (!accountSlug && totalRaw === 0 && hist && hist.total > 0 && !excludedClaimMonths.has(mo)) {
          // No live reservations and no per-account splits — use historical aggregate.
          dbOrganic = hist.total;
          damageClaims = claimsByMonth.get(mo) ?? 0;
        } else {
          // ── AI-BE rework (2026-05-22) ─────────────────────────
          // Per-account organics no longer have aiBoost subtracted —
          // aiBoost sits as a chart OVERLAY (additive series), not a
          // skim from organic. The flat boostRate skim is retired;
          // aiBoost is computed from real ai_decision tiers below.
          dbOrganic = dbRaw;
          leoOrganic = leoRaw;
          diogoOrganic = diogoRaw;

          const monthReservations = resByMonth.get(mo) ?? [];
          if (monthReservations.length > 0) {
            const totals = tieredCreditTotals(
              monthReservations as any,
              allAiDecisions,
              allAiAudits,
            );
            aiAttrMonth = {
              hard_ai_gbp: totals.hard_ai_gbp,
              soft_ai_gbp: totals.soft_ai_gbp,
              soft_ai_credit_gbp: totals.soft_ai_credit_gbp,
              baseline_gbp: totals.baseline_gbp,
              assisted_gbp: totals.assisted_gbp,
              hard_count: totals.hard_count,
              soft_count: totals.soft_count,
              assisted_count: totals.assisted_count,
              baseline_count: totals.baseline_count,
            };
            aiBoost = r2(totals.total_attributed_gbp);
          }
          damageClaims = claimsByMonth.get(mo) ?? 0;
        }

        if (accountSlug && accountSlug !== "dbcinema_web") webOrganic = 0;
        // Per-account filter: zero out accounts not requested.
        // For retired accounts (daniel/vertus), also pull in hist columns that live polling skips.
        if (accountSlug === "dbcinema") {
          // Always incorporate hist.dbcinema so pre-import months surface in the dbcinema-only view.
          dbOrganic = (hist?.dbcinema !== undefined ? hist.dbcinema : 0) + dbRaw;
          leoOrganic = 0; diogoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        } else if (accountSlug === "dbcinema_web") {
          webOrganic = webRaw;
          dbOrganic = 0; leoOrganic = 0; diogoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        } else if (accountSlug === "leo") {
          // Always incorporate hist.leo so pre-import months surface in the leo-only view.
          leoOrganic = (hist?.leo !== undefined ? hist.leo : 0) + leoRaw;
          dbOrganic = 0; diogoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        } else if (accountSlug === "diogo") {
          // diogo is live-only (no hist column) — realised gross is the value.
          diogoOrganic = diogoRaw;
          dbOrganic = 0; leoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        } else if (accountSlug === "daniel") {
          const histDaniel = hist?.daniel !== undefined ? hist.daniel : 0;
          dbOrganic = histDaniel; // surface hist column; live polling is retired
          leoOrganic = 0; diogoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        } else if (accountSlug === "vertus") {
          const histVertus = hist?.vertus !== undefined ? hist.vertus : 0;
          dbOrganic = histVertus; // surface hist column; live polling is retired
          leoOrganic = 0; diogoOrganic = 0; danielOrganic = 0; vertusOrganic = 0; damageClaims = claimsByMonth.get(mo) ?? 0;
        }
      } else {
        bookedNextVal = bookedByMonth.get(mo) ?? 0;
      }
      pendingNextVal = pendingByMonth.get(mo) ?? 0;
      awaitingPaymentNextVal = awaitingPaymentByMonth.get(mo) ?? 0;

      const monthTotal = dbOrganic + webOrganic + leoOrganic + diogoOrganic + danielOrganic + vertusOrganic + damageClaims + bookedNextVal;
      if (!isFuture) cumulative = r2(cumulative + monthTotal);

      const countedRentals = mo === currentMonth
        ? realisedMonthRevenue(filtered, mo).rentals
        : historicalRentals.get(mo) ?? [];
      const count = isFuture ? 0 : countedRentals.filter(r =>
        (r.gross_paid_gbp ?? 0) > 0 || netOf(r) > 0).length;

      rows.push({
        month: mo,
        monthLabel: label,
        dbcinemaOrganic: dbOrganic,
        dbcinemaWebOrganic: webOrganic,
        leoOrganic,
        diogoOrganic,
        danielOrganic,
        vertusOrganic,
        aiBoost,
        damageClaims,
        bookedNext: bookedNextVal,
        pendingNext: pendingNextVal,
        awaitingPaymentNext: awaitingPaymentNextVal,
        cumulative,
        count,
        // v1-parity response shape
        revenue: monthTotal,
        byAccount: {
          dbcinema_web: webOrganic,
          dbcinema: accountSlug === "daniel" || accountSlug === "vertus" ? 0 : dbOrganic,
          leo: leoOrganic,
          diogo: diogoOrganic,
          daniel: danielOrganic,
          vertus: vertusOrganic,
        },
        damage: damageClaims,
        aiAttribution: aiAttrMonth,
      });
    }

    // Include the current (partial) month in totals for BOTH per-account and
    // all-accounts views — the chart shows the bar for it, so the header total
    // must include it. Otherwise users see the bar but no £ attribution.
    const completedRows = rows.filter(
      (row) =>
        row.month <= currentMonth &&
        row.dbcinemaOrganic + row.dbcinemaWebOrganic + row.leoOrganic + row.diogoOrganic + row.danielOrganic + row.vertusOrganic + row.damageClaims > 0
    );

    const monthRev = (row: MonthRow) =>
      row.dbcinemaOrganic + row.dbcinemaWebOrganic + row.leoOrganic + row.diogoOrganic + row.danielOrganic + row.vertusOrganic + row.damageClaims;

    const totalRevenue = r2(completedRows.reduce((s, row) => s + monthRev(row), 0));
    const avgMonthly =
      completedRows.length > 0 ? Math.round(totalRevenue / completedRows.length) : 0;

    const strongestMonth =
      completedRows.length > 0
        ? completedRows.reduce((best, row) => (monthRev(row) > monthRev(best) ? row : best))
        : null;
    const weakestMonth =
      completedRows.length > 0
        ? completedRows.reduce((worst, row) => (monthRev(row) < monthRev(worst) ? row : worst))
        : null;

    // Recurring rental forecasts use only the three completed calendar months,
    // with the exact same predicate/net values as Expected Monthly. Claims and
    // a partly-complete current month never enter the historical baseline.
    const todayStr = now.toISOString().slice(0, 10);
    const inputs = rentalMonthProjectionInputs(filtered as any, todayStr, accountSlug);
    const currentProjection = projectCurrentMonth(inputs);
    const recent = previousMonthKeys(currentMonth).map((month) =>
      realisedMonthRevenue(filtered as any, month, accountSlug).netGbp);
    const baseline = trailingBaseline(recent);
    const forecast = Array.from({ length: 4 }, (_, offset) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
      const month = date.toISOString().slice(0, 7);
      const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      const committed = offset === 0 ? currentProjection.committed : (bookedByMonth.get(month) ?? 0);
      const value = offset === 0 ? currentProjection.projected : Math.max(Math.round(baseline * days / inputs.daysInMonth), Math.ceil(committed));
      // A historical spread, not a statistical confidence interval.
      const low = offset === 0 ? projectCurrentMonth({ ...inputs, baseline: Math.min(...recent) }).projected
        : Math.max(Math.round(Math.min(...recent) * days / inputs.daysInMonth), Math.ceil(committed));
      const high = offset === 0 ? projectCurrentMonth({ ...inputs, baseline: Math.max(...recent) }).projected
        : Math.max(Math.round(Math.max(...recent) * days / inputs.daysInMonth), Math.ceil(committed));
      return { month, value, low: Math.min(low, value), high: Math.max(high, value), committed,
        basis: offset === 0 ? currentProjection.basis : "baseline", historyMonths: recent.length };
    });
    const currentMonthTarget = currentProjection.target;

    // Keep a compact explanation of recent published figures so the next
    // refresh can identify which rentals or claims changed. Only publish a
    // source snapshot when it reconciles to the displayed total, since old
    // imported aggregates can override individual reservation rows.
    const sourceSnapshots = [currentMonth, ...previousMonthKeys(currentMonth)].flatMap(month => {
      const monthRow = rows.find(row => row.month === month);
      if (!monthRow) return [];
      const rentals = realisedMonthRevenue(filtered, month).rentals.map(r => ({
        id: String(r._id), kind: "rental" as const, account: r.account_slug,
        reference: r.hygglo_order_id ?? String(r._id),
        date: revenueDate(r), amountPence: Math.round(netOf(r) * 100),
      }));
      const claims = allClaims.filter(c => c.credited_to_month === month && claimRevenuePayout(c) &&
        (!accountSlug || c.account_slug === accountSlug)).map(c => ({
          id: String(c._id), kind: "claim" as const, account: c.account_slug,
          reference: String(c._id),
          date: c.credited_to_month, amountPence: Math.round(c.payout_amount_gbp! * 100),
        }));
      const sources = [...rentals, ...claims];
      return sources.reduce((sum, source) => sum + source.amountPence, 0) === Math.round(monthRow.revenue * 100)
        ? [{ month, sources }] : [];
    });

    return {
      accountBreakdownVersion: 4,
      realisedHistoryVersion: 1,
      websiteCashVersion: 1,
      websiteCash,
      sourceSnapshots,
      months: rows,
      totalRevenue,
      avgMonthly,
      strongestMonth: strongestMonth
        ? { month: strongestMonth.month, revenue: r2(monthRev(strongestMonth)) }
        : null,
      weakestMonth: weakestMonth
        ? { month: weakestMonth.month, revenue: r2(monthRev(weakestMonth)) }
        : null,
      boostRate,
      aiActiveFrom: AI_ACTIVE_FROM,
      forecast,
      currentMonthTarget,
      currentMonth,
      _parts: { realisedToDate: inputs.realisedToDate, bookedRemainder: inputs.bookedRemainder, recent },
    };
}

async function fullLifetimeScopes(ctx: QueryCtx) {
  const full = await loadLifetimeInputs(ctx, null);
  const scopes: Record<string, ReturnType<typeof computeLifetimeByMonth>> = {
    all: computeLifetimeByMonth(full, null),
  };
  for (const slug of ACCOUNTS) scopes[slug] = computeLifetimeByMonth(scopeLifetimeInputs(full, slug), slug);
  return scopes;
}

export const __service_getLifetimeScopes = internalQuery({
  args: {},
  handler: async (ctx) => fullLifetimeScopes(ctx),
});

export const __service_getLifetimeScopesFor = internalQuery({
  args: { accounts: v.optional(v.array(v.string())) },
  handler: async (ctx, { accounts }) => {
    const requested = [...new Set((accounts ?? []).filter((slug) => (ACCOUNTS as readonly string[]).includes(slug)))];
    if (!requested.length) return fullLifetimeScopes(ctx);
    const stored: Record<string, any> = {};
    for (const account of [ACCOUNT_ALL, ...ACCOUNTS]) {
      const row = await ctx.db.query("mv_lifetime_revenue").withIndex("by_account", (q) => q.eq("account", account)).first();
      stored[account] = row?.payload ?? null;
    }
    const fresh: Record<string, any> = {};
    for (const slug of requested) fresh[slug] = computeLifetimeByMonth(await loadLifetimeInputs(ctx, slug), slug);
    const next: Record<string, any> = {};
    for (const slug of ACCOUNTS) next[slug] = fresh[slug] ?? stored[slug];
    const hist = await ctx.db.query("historical_revenue").collect();
    const all = assembleLifetimeAll({
      previousAll: stored[ACCOUNT_ALL],
      previousAccounts: stored,
      nextAccounts: next,
      changed: requested,
      hist,
      now: new Date(),
    });
    if (!all) return fullLifetimeScopes(ctx);
    const scopes: Record<string, any> = { all };
    for (const slug of requested) scopes[slug] = fresh[slug];
    return scopes;
  },
});


// r2, MISSED_KIND_LABELS, MISSED_PALETTE, MISSED_OTHER_COLOR,
// MISSED_UNMATCHED_COLOR, missedLabelFor, kindFromKeywords moved to
// ./mv/missed_denied_compute (imported above). MISSED_KIND_LABELS is re-imported
// only for any downstream reference; void it here to keep the symbol referenced
// without changing behavior.
void MISSED_KIND_LABELS;

/**
 * Phase 9.1 — Missed/Denied by Category (two-ring pie data).
 *
 * Outer ring: total missed (denials + idle-gap) per kind.
 * Inner ring: denials only per kind (same kinds order as outer).
 * 7th "Unmatched" slice for denial rows whose item_name doesn't resolve.
 *
 * Single-pass refactor (2026-06-02): the live branch now delegates to the pure
 * `computeMissedAndDeniedByCategory` over one `fetchMissedDeniedData` snapshot.
 * Output is byte-identical to the prior full-scan implementation (parity-verified
 * 2026-06-02 across all 9 account×window cells before deploy).
 */
export async function loadMissedAndDeniedByCategory(
  ctx: QueryCtx,
  { accountSlug, days, _bypassMv }: {
    accountSlug: string | null;
    days: number;
    _bypassMv?: boolean;
  },
) {
    if (!_bypassMv) {
      // Pass 9d cached path. The MV refresher (master.refreshSlow) writes
      // 9 rows total (3 accounts × {30, 90, 365}). Falls through to live
      // compute below when the row is missing (cold-start window after
      // deploy OR a non-standard days arg).
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_missed_and_denied_by_category")
        .withIndex("by_account_days", (q) =>
          q.eq("account", accountKey).eq("days", days),
        )
        .first();
      if (cached) {
        return cached.payload;
      }
    }
    // Single-pass refactor (2026-06-02): the 4 reads happen ONCE, then the pure
    // compute derives this cell in memory. Byte-identical to the prior full-scan
    // implementation (parity-verified before deploy).
    const now = Date.now();
    const data = await fetchMissedDeniedData(ctx, now);
    return computeMissedAndDeniedByCategory(data, { accountSlug, days, now });
}

export const getMissedAndDeniedByCategory = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
    // Pass 9d (2026-05-25): when true, skip mv_missed_and_denied_by_category
    // and run the live compute below. Set ONLY by
    // mv/missed_denied_by_category.ts:refreshAll. Public callers leave it
    // undefined to hit the cached path.
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => loadMissedAndDeniedByCategory(ctx, args),
});


/**
 * Phase 7.5 — Missed-mode drill-down (per-item breakdown within a kind).
 *
 * Returns per-item slices for a specific kind within the Missed view, so
 * clicking a kind ring in Missed mode reveals which individual items drove
 * the loss. Parity with `dashboard:getRentalVolumeKindBreakdown` (Earned).
 *
 * `view` selects the component:
 *   - "denied"  : only owner_denied reservations (mirrors inner ring)
 *   - "gap"     : capacity_gap + marketing_only diagnoses
 *   - "demand"  : voluntary_demand_lost + gap (all demand the owner couldn't fulfil)
 *   - "all"     : total missed (denied + gap + demand) — matches outer ring
 */
export const getMissedKindBreakdown = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
    kind: v.string(),
    view: v.optional(v.union(
      v.literal("all"),
      v.literal("denied"),
      v.literal("gap"),
      v.literal("demand"),
    )),
  },
  handler: async (ctx, { accountSlug, days, kind, view }) => {
    const effView = view ?? "all";
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffMs = cutoff.getTime();
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    // Build kind maps from items.
    const allItems = await ctx.db.query("items").collect();
    const itemById = new Map<string, { kind: string; name: string }>();
    const itemKindByCanonical = new Map<string, string>();
    for (const it of allItems) {
      const k = it.kind ?? "unknown";
      const name = (it as { name_canonical?: string }).name_canonical ?? String(it._id);
      itemById.set(String(it._id), { kind: k, name });
      if ((it as { name_canonical?: string }).name_canonical) {
        itemKindByCanonical.set((it as { name_canonical?: string }).name_canonical!, k);
      }
    }

    const pricingRows = await loadPricingRows(ctx);
    const priceByName = new Map(
      pricingRows.map((p) => [p.item_name_canonical, p.daily_price_min]),
    );

    // Owner-denied reservations within the window.
    // Pass 13e (2026-05-26): use by_is_obsolete index — was scanning the
    // full 1700-row table to filter to ~50 obsolete rows.
    let obsoleteRes = await ctx.db
      .query("reservations")
      .withIndex("by_is_obsolete", (q) => q.eq("is_obsolete", true))
      .collect();
    if (accountSlug) {
      obsoleteRes = obsoleteRes.filter((r) => r.account_slug === accountSlug);
    }
    obsoleteRes = obsoleteRes.filter((r) => {
      const ts = r.obsolete_at ?? r.v1_updated_at ?? r._creationTime;
      return ts >= cutoffMs;
    });
    // EQ-B: use shared module-scope `isOwnerDeniedLike` so the drill-down's
    // population matches the parent ring's broadened predicate (was previously
    // only narrow `actor === "owner_denied"`, missing pre-handover cancels).
    const ownerDenied = obsoleteRes.filter(isOwnerDeniedLike);
    const ownedSkus = new Set<string>(MASTER_INVENTORY_KEYS);

    // Per-item aggregator. Each item gets {revenue, count} bucket.
    const perItem = new Map<string, { name: string; revenue: number; count: number }>();
    const bumpItem = (id: string, name: string, revenue: number) => {
      const slot = perItem.get(id) ?? { name, revenue: 0, count: 0 };
      slot.revenue += revenue;
      slot.count += 1;
      perItem.set(id, slot);
    };

    // Denied component: attribute the whole estimated value to the first
    // resolved item (matches how the outer/inner denied math is computed).
    if (effView === "all" || effView === "denied") {
      for (const r of ownerDenied) {
        let estimatedValue = r.gross_paid_gbp ?? 0;
        const firstItem = (r.items ?? [])[0];
        const resolved0 = (r.resolved_items ?? [])[0];
        const itemNameForLookup =
          resolved0?.item_name_canonical ?? firstItem?.item_name;
        if (estimatedValue === 0 && itemNameForLookup) {
          const dp = priceByName.get(itemNameForLookup);
          if (dp) estimatedValue = dp * Math.max(1, r.duration_days ?? 2);
        }
        if (estimatedValue <= 0) continue;

        // Resolve kind for this item; only contribute if it matches `kind`.
        let resolvedKind: string | undefined;
        let itemId: string | undefined;
        let itemName: string | undefined;
        if (resolved0?.item_id) {
          itemId = String(resolved0.item_id);
          const info = itemById.get(itemId);
          resolvedKind = info?.kind;
          itemName = info?.name ?? resolved0.item_name_canonical;
        }
        if (!resolvedKind && resolved0?.item_name_canonical) {
          resolvedKind = itemKindByCanonical.get(resolved0.item_name_canonical);
          itemName = resolved0.item_name_canonical;
          itemId = itemId ?? resolved0.item_name_canonical;
        }
        if (!resolvedKind && firstItem?.item_name) {
          resolvedKind = itemKindByCanonical.get(firstItem.item_name);
          itemName = firstItem.item_name;
          itemId = itemId ?? firstItem.item_name;
        }
        if (!resolvedKind || resolvedKind !== kind) continue;
        bumpItem(itemId ?? itemName ?? "unknown", itemName ?? "Unknown", estimatedValue);
      }
    }

    // Gap + demand components: use diagnoseDenialCapacity per reservation.
    if (effView === "all" || effView === "gap" || effView === "demand") {
      // Build commitment map from completed reservations.
      const completedAll = await ctx.db
        .query("reservations")
        .withIndex("by_start_date", (q) => q.gte("start_date", cutoffStr))
        .collect();
      const completedScoped = accountSlug
        ? completedAll.filter((c) => c.account_slug === accountSlug)
        : completedAll;
      const commitMap = buildCommitmentMap(
        completedScoped.filter(isCompletedCommitting),
      );

      for (const r of ownerDenied) {
        const diag = await diagnoseDenialCapacity(ctx, r, commitMap, priceByName);
        const estimated = diag.estimated_loss_gbp;
        const totalBuckets = diag.per_item_diagnosis.length;
        if (estimated <= 0 || totalBuckets === 0) continue;
        const sharePer = estimated / totalBuckets;

        for (const p of diag.per_item_diagnosis) {
          const itemIdStr = p.item_id ? String(p.item_id) : undefined;
          const info = itemIdStr ? itemById.get(itemIdStr) : undefined;
          const itemKind = info?.kind ?? "unknown";
          if (itemKind !== kind) continue;

          const cls = p.classification;
          let includeAsGap = false;
          let includeAsDemand = false;
          if (cls === "capacity_gap" || cls === "marketing_only") {
            includeAsGap = true;
            includeAsDemand = true;
          } else {
            // voluntary
            includeAsDemand = true;
          }
          const shouldInclude =
            effView === "all"
              ? includeAsDemand // demand subsumes gap
              : effView === "gap"
                ? includeAsGap
                : effView === "demand"
                  ? includeAsDemand
                  : false;
          if (!shouldInclude) continue;
          bumpItem(
            itemIdStr ?? "unknown",
            info?.name ?? "Unknown",
            sharePer,
          );
        }
      }

      // EQ-B: equivalence pass for marketing-only owner-denied (resolved_items
      // empty). Mirror the parent ring's marketing_only branch — credit demand
      // + gap to the equivalent SKU's slice so drill-down to a kind reflects
      // demand from unowned listings (e.g. "GoPro Hero 11" → GoPro 12 Hero).
      for (const r of ownerDenied) {
        const resolved = r.resolved_items ?? [];
        if (resolved.length > 0) continue;
        const items = r.items ?? [];
        const title = items[0]?.item_name ?? "";
        if (!title) continue;
        const lcTitle = title.toLowerCase();
        const directHit = Array.from(ownedSkus).some(
          (sku) => lcTitle.includes(sku.toLowerCase()),
        );
        if (directHit) continue;
        const eq = resolveListingToInventory(title, null, ownedSkus);
        if (eq.matchType !== "equivalence" || !eq.sku) continue;
        const eqKind = itemKindByCanonical.get(eq.sku);
        if (!eqKind || eqKind !== kind) continue;

        let estimatedValue = r.gross_paid_gbp ?? 0;
        if (estimatedValue === 0) {
          const dp = priceByName.get(eq.sku) ?? priceByName.get(title);
          if (dp) estimatedValue = dp * Math.max(1, r.duration_days ?? 2);
        }
        if (estimatedValue <= 0) continue;

        // Marketing-only equivalence ⇒ counts as gap + demand (matches parent).
        const includeAsGap = effView === "all" || effView === "gap" || effView === "demand";
        if (!includeAsGap) continue;
        bumpItem(eq.sku, eq.sku, estimatedValue);
      }
    }

    // Sort, slice top-15, attach colours.
    const PALETTE = [
      "#fde047", "#fbbf24", "#f59e0b", "#fb923c", "#f97316",
      "#ef4444", "#ec4899", "#a78bfa", "#60a5fa", "#22d3ee",
      "#34d399", "#84cc16", "#eab308", "#d946ef", "#8b5cf6",
    ];
    const entries = Array.from(perItem.entries())
      .map(([id, v]) => ({ itemId: id, name: v.name, count: v.count, revenue: r2(v.revenue) }))
      .filter((e) => e.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue);
    const items_out = entries.slice(0, 15).map((e, i) => ({
      ...e,
      color: PALETTE[i % PALETTE.length],
    }));

    const totals = {
      count: items_out.reduce((s, e) => s + e.count, 0),
      revenue: r2(items_out.reduce((s, e) => s + e.revenue, 0)),
    };

    return {
      days,
      periodStart: cutoffStr,
      kind,
      kindLabel: missedLabelFor(kind),
      view: effView,
      items: items_out,
      totals,
    };
  },
});

// ────────────────────────────────────────────────────────────────────────
// Phase 7.9 — Top 6 rentals for a clicked item.
// Returns the 6 largest rentals (by attributed share for the specified item)
// scoped to mode (earned/missed) and view (denied/gap/demand). Used by the
// CategoryVolumePie grid that renders under the ring after a per-item slice
// is clicked.
// ────────────────────────────────────────────────────────────────────────

const MONTH_ABBR = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/** "May 15" or "May 15-18" (multi-day, same month) or "May 15 - Jun 02". */
function formatDateLabel(startStr?: string, endStr?: string): string {
  if (!startStr) return "";
  const s = new Date(startStr);
  if (Number.isNaN(s.getTime())) return startStr;
  const sLabel = `${MONTH_ABBR[s.getMonth()]} ${s.getDate()}`;
  if (!endStr) return sLabel;
  const e = new Date(endStr);
  if (Number.isNaN(e.getTime()) || endStr === startStr) return sLabel;
  if (e.getMonth() === s.getMonth() && e.getFullYear() === s.getFullYear()) {
    return `${sLabel}-${e.getDate()}`;
  }
  return `${sLabel} - ${MONTH_ABBR[e.getMonth()]} ${e.getDate()}`;
}

const SEO_STRIP_WORDS = [
  "best", "cheap", "top", "rent", "rental", "hire", "for hire",
  "hygglo", "professional", "premium", "uk", "london", "available",
  "high quality", "high-quality", "deal", "sale", "now", "today",
  "online", "the", "a ", " an ",
];

/** Strip marketing/SEO words and bracketed kind tags. */
function stripSeo(s: string): string {
  let out = s;
  // remove bracketed kind tag e.g. "Sony A7S III [camera_body]"
  out = out.replace(/\s*\[[^\]]+\]\s*/g, " ");
  // remove SEO words (case-insensitive, word-boundary-ish)
  for (const w of SEO_STRIP_WORDS) {
    const re = new RegExp(`(^|\\s|[,.\\-|])${w.trim()}(?=$|\\s|[,.\\-|])`, "ig");
    out = out.replace(re, "$1");
  }
  // collapse separators + whitespace
  out = out.replace(/\s*[|,]\s*/g, " · ").replace(/\s+/g, " ").trim();
  // trim trailing punctuation
  out = out.replace(/^[\s·\-,.]+|[\s·\-,.]+$/g, "");
  return out;
}

/** Cap to ~40 chars with ellipsis. */
function cap40(s: string): string {
  if (s.length <= 40) return s;
  return s.slice(0, 37).trimEnd() + "...";
}

/**
 * Build a human-readable description for one rental:
 *   - prefer resolved_items canonical names joined " + " (de-SEO'd)
 *   - fall back to items[0].item_name (de-SEO'd)
 *   - cap at ~40 chars
 */
function buildRentalDescription(r: {
  resolved_items?: Array<{ item_name_canonical?: string }>;
  expanded_items?: Array<{ item_name_canonical?: string }>;
  items?: Array<{ item_name?: string }>;
}): string {
  const resolved = r.resolved_items ?? [];
  const expanded = r.expanded_items ?? [];
  // Prefer resolved_items (cleaner names than expanded_items which can include
  // accessories from bundles).
  const names: string[] = [];
  const source = resolved.length > 0
    ? resolved.map((x) => x.item_name_canonical ?? "")
    : expanded.length > 0
      ? expanded.map((x) => x.item_name_canonical ?? "")
      : [];
  for (const n of source) {
    const clean = stripSeo(n);
    if (clean && !names.includes(clean)) names.push(clean);
  }
  if (names.length > 0) {
    if (names.length === 1) return cap40(names[0]);
    if (names.length === 2) return cap40(`${names[0]} + ${names[1]}`);
    // 3+: top item + count of others
    return cap40(`${names[0]} + ${names.length - 1} other`);
  }
  // Last resort: raw items[0].item_name
  const raw = (r.items ?? [])[0]?.item_name ?? "";
  const clean = stripSeo(raw);
  return cap40(clean || "Unnamed rental");
}

/**
 * Filter predicate for a reservation matching the requested mode/view.
 * Returns true if the reservation should be included.
 */
function rentalMatchesMode(
  r: {
    status?: string;
    is_obsolete?: boolean;
    denial_actor?: string;
    reclassified_outcome?: string;
    gross_paid_gbp?: number;
  },
  mode: "earned" | "missed",
  view?: "denied" | "gap" | "demand",
): boolean {
  if (mode === "earned") {
    if (r.is_obsolete) return false;
    const s = r.status ?? "";
    return s === "confirmed" || s === "completed";
  }
  // missed
  if (!r.is_obsolete) return false;
  const actor = r.reclassified_outcome ?? r.denial_actor;
  if (view === "demand") {
    if (actor === "owner_denied") return false;
    if (actor === "renter_cancelled_explicit") return true;
    if (actor === "renter_ghosted") return true;
    if ((actor == null || actor === "system_or_other") &&
        (r.gross_paid_gbp ?? 0) > 0) return true;
    return false;
  }
  // denied / gap → owner_denied; gap further classified by diagnoseDenialCapacity below.
  return actor === "owner_denied";
}

export const getTopRentalsForItem = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    item_id: v.id("items"),
    mode: v.union(v.literal("earned"), v.literal("missed")),
    view: v.optional(v.union(
      v.literal("denied"),
      v.literal("gap"),
      v.literal("demand"),
    )),
    days: v.number(),
  },
  handler: async (ctx, { accountSlug, item_id, mode, view, days }) => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffMs = cutoff.getTime();
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    // Build attribution context once.
    const itemsAll = await ctx.db.query("items").collect();
    const itemById = new Map<typeof itemsAll[number]["_id"], typeof itemsAll[number]>();
    const itemByCanonical = new Map<string, typeof itemsAll[number]>();
    for (const it of itemsAll) {
      itemById.set(it._id, it);
      const nm = (it as { name_canonical?: string }).name_canonical;
      if (nm) itemByCanonical.set(nm, it);
    }
    const pricingRows = await loadPricingRows(ctx);
    const priceByName = new Map(
      pricingRows.map((p) => [p.item_name_canonical, p.daily_price_min]),
    );

    // Phase 7.9 — gather candidate reservations.
    let candidates: Array<any> = [];
    if (mode === "earned") {
      // Use by_start_date for efficient scan.
      candidates = await ctx.db
        .query("reservations")
        .withIndex("by_start_date", (q) => q.gte("start_date", cutoffStr))
        .collect();
    } else {
      // missed → obsolete reservations.
      // PERF: `.filter()` is a full-table scan in Convex; the by_is_obsolete index
      // reads only the obsolete rows (result-equivalent).
      candidates = await ctx.db
        .query("reservations")
        .withIndex("by_is_obsolete", (q) => q.eq("is_obsolete", true))
        .collect();
      candidates = candidates.filter((r) => {
        const ts = r.obsolete_at ?? r.v1_updated_at ?? r._creationTime;
        return ts >= cutoffMs;
      });
    }
    if (accountSlug) {
      candidates = candidates.filter((r) => r.account_slug === accountSlug);
    }
    candidates = candidates.filter((r) => rentalMatchesMode(r, mode, view));

    // For missed/gap and missed/demand we need diag classification; cache it.
    // For missed/gap we want only capacity_gap | marketing_only diagnoses
    // attributed to this item_id (per Phase 7.5 semantics).
    let commitMap: ReturnType<typeof buildCommitmentMap> | undefined;
    if (mode === "missed" && (view === "gap" || view === "demand")) {
      const completedAll = await ctx.db
        .query("reservations")
        .withIndex("by_start_date", (q) => q.gte("start_date", cutoffStr))
        .collect();
      const completedScoped = accountSlug
        ? completedAll.filter((c) => c.account_slug === accountSlug)
        : completedAll;
      commitMap = buildCommitmentMap(
        completedScoped.filter(isCompletedCommitting),
      );
    }

    // For each candidate, compute the attributed-share for the target item.
    type Row = {
      rental_id: string;
      hygglo_order_id: string | null;
      date_label: string;
      duration_days: number;
      gross_gbp: number;
      attributed_gbp: number;
      description: string;
    };
    const out: Row[] = [];
    const itemIdStr = String(item_id);

    for (const r of candidates) {
      // Estimated value (uses gross_paid_gbp || pricing fallback).
      let gross = r.gross_paid_gbp ?? 0;
      const firstItem = (r.items ?? [])[0];
      const resolved0 = (r.resolved_items ?? [])[0];
      const lookupName =
        resolved0?.item_name_canonical ?? firstItem?.item_name;
      if (gross === 0 && lookupName) {
        const dp = priceByName.get(lookupName);
        if (dp) gross = dp * Math.max(1, r.duration_days ?? 2);
      }
      if (gross <= 0) continue;

      let attributed = 0;

      if (mode === "missed" && view === "gap" && commitMap) {
        // Gap path: use diagnoseDenialCapacity per-item diagnoses.
        const diag = await diagnoseDenialCapacity(ctx, r, commitMap, priceByName);
        const total = diag.per_item_diagnosis.length;
        if (total === 0) continue;
        const sharePer = diag.estimated_loss_gbp / total;
        for (const p of diag.per_item_diagnosis) {
          if (!p.item_id) continue;
          if (String(p.item_id) !== itemIdStr) continue;
          if (p.classification === "capacity_gap" ||
              p.classification === "marketing_only") {
            attributed += sharePer;
          }
        }
      } else if (mode === "missed" && view === "demand") {
        // Demand path: equal split across resolved/items (matches Phase 7.5 demand inner-loop math).
        const resolved = r.resolved_items ?? [];
        const items = r.items ?? [];
        const itemCount = Math.max(resolved.length, items.length, 1);
        const sharePer = gross / itemCount;
        let matches = 0;
        for (let i = 0; i < itemCount; i++) {
          const ri = resolved[i];
          if (ri?.item_id && String(ri.item_id) === itemIdStr) matches += 1;
        }
        attributed = sharePer * matches;
      } else if (mode === "missed" && (view === "denied" || view === undefined)) {
        // Denied path: whole estimated value attributed to first resolved item
        // (matches getMissedKindBreakdown).
        const firstResolved = (r.resolved_items ?? [])[0];
        if (firstResolved?.item_id && String(firstResolved.item_id) === itemIdStr) {
          attributed = gross;
        }
      } else {
        // Earned path: attribution engine.
        const rental: RentalForAttribution = {
          _id: r._id,
          gross_gbp: gross,
          duration_days: r.duration_days,
          expanded_items: r.expanded_items,
          resolved_items: r.resolved_items,
          items: r.items,
        };
        const lines = attributeRevenue(rental, {
          itemById,
          itemByCanonical,
          priceByName,
        });
        for (const ln of lines) {
          if (ln.key.id && String(ln.key.id) === itemIdStr) {
            attributed += ln.share;
          }
        }
      }

      if (attributed <= 0) continue;

      const dateLabel = formatDateLabel(r.start_date, r.end_date);
      const description = buildRentalDescription(r);
      out.push({
        rental_id: String(r._id),
        hygglo_order_id: r.hygglo_order_id ?? null,
        date_label: dateLabel,
        duration_days: Math.max(1, r.duration_days ?? 1),
        gross_gbp: r2(gross),
        attributed_gbp: r2(attributed),
        description,
      });
    }

    out.sort((a, b) => b.attributed_gbp - a.attributed_gbp);
    return out.slice(0, 6);
  },
});

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getInvestmentScorecard = internalQueryOf(getInvestmentScorecard);

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getLifetimeByMonth = internalQueryOf(getLifetimeByMonth);
