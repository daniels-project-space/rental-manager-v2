/**
 * ──────────────────────────────────────────────────────────────────────────
 *  Realised month revenue — SINGLE SOURCE OF TRUTH (BACKEND).
 * ──────────────────────────────────────────────────────────────────────────
 *
 * SINGLE SOURCE OF TRUTH for "realised confirmed revenue for month M".
 *
 * INVARIANT: For any month M and account A:
 *   dashboard.getStatsDrawerData.confirmed.month_revenue (minus claims_value_gbp)
 *     === sum over slugs s of realisedMonthRevenue(rows, M, s).netGbp
 *     === realisedMonthRevenue(rows, M, null).netGbp
 *
 * DO NOT inline the filter chain in another file. Both dashboard.ts and
 * revenue.ts MUST call this helper for the current-month bucket. Drift
 * between the Month Confirmed tile and the LifetimeRevenue chart's live
 * bar is a bug HERE and only here.
 *
 * Past divergences fixed by this helper:
 *  - 2026-05-24: isConfirmedWithDates rejected `completed` rows;
 *    dashboard accepted them → £800.80 missing from lifetime (commit cc38126)
 *  - 2026-05-24: lifetime's loose blacklist accepted poller-populated
 *    APPROVED/FUNDS_RESERVED rows; dashboard whitelist did not → drift in
 *    the opposite direction (commit 7939e57)
 *
 * If you find yourself wanting to "tweak the predicate for X", add the
 * tweak HERE so all consumers stay aligned. Do NOT branch the predicate.
 *
 * Filter chain for the Month Confirmed tile and lifetime history (source of
 * truth per Daniel):
 *   1. !is_obsolete
 *   2. account_slug === slug      (when slug is provided)
 *   3. effectiveDate(r) is in month (pickup_date ?? start_date)
 *   4. status ∈ {"confirmed","completed"}  AND start_date+end_date present
 *      ─ Note: this is intentionally LOOSER than `isConfirmedWithDates`
 *        (which rejects "completed"). A finished rental still counts toward
 *        "Month Confirmed" revenue (v1 parity). Returned-and-completed rows
 *        in the live month account for ~£800 that strict-confirmed dropped.
 *   5. paid order step, or confirmed/completed when the legacy step is absent
 *   6. dedupByLogicalRental — collapse duplicate poll rows (Hygglo order id
 *      collisions, v1+Hygglo overlap). Keeps highest net_to_owner_gbp.
 *
 * Paid website receipts follow the separate website cash contract below.
 */

import { previousMonthKeys, trailingBaseline } from "../month_projection";

import {
  type ReservationRow,
  dedupByLogicalRental,
  effectiveDate,
  isPaidWithV1Legacy,
  isPaidWebsiteRevenue,
  isPaidHyggloCancellation,
  netOf,
  revenueDate,
} from "./predicates";

export type AccountScope = string | null | undefined;

/** True if row counts toward the Month Confirmed revenue tile. */
export function isRealisedMonthRow(r: ReservationRow): boolean {
  if (isPaidHyggloCancellation(r)) return true;
  if (r.account_slug === "dbcinema_web" && r.site_rental_revenue) {
    return isPaidWebsiteRevenue(r) && (r.site_stock_review === true || !!r.start_date && !!r.end_date);
  }
  if (r.is_obsolete) return false;
  if (isPaidWebsiteRevenue(r) && r.revenue_date) return !!r.start_date && !!r.end_date;
  if (r.status !== "confirmed" && r.status !== "completed") return false;
  if (!r.start_date || !r.end_date) return false;
  return isPaidWithV1Legacy(r);
}

/** Whether a booking update can change the monthly or booked revenue chart. */
export function monthRevenueChanged(before: ReservationRow, after: ReservationRow): boolean {
  const contribution = (r: ReservationRow) => isRealisedMonthRow(r) ? {
    account: r.account_slug, date: revenueDate(r), net: netOf(r),
  } : null;
  return JSON.stringify(contribution(before)) !== JSON.stringify(contribution(after));
}

export interface RealisedMonthRevenue<T extends ReservationRow> {
  rentals: T[];
  netGbp: number;
}

/**
 * Canonical computation. Returns the deduped rentals + summed
 * net_to_owner_gbp (rounded to 2dp) for the given YYYY-MM month, optionally
 * scoped to one account_slug.
 */
export function realisedMonthRevenue<T extends ReservationRow>(
  allReservations: T[],
  month: string,             // "YYYY-MM"
  accountSlug?: AccountScope,
): RealisedMonthRevenue<T> {
  const filtered = allReservations.filter((r) => {
    if (accountSlug && r.account_slug !== accountSlug) return false;
    const d = revenueDate(r);
    if (d === undefined) return false;
    if (d.slice(0, 7) !== month) return false;
    return isRealisedMonthRow(r);
  });
  const deduped = dedupByLogicalRental(filtered);
  const netGbp = deduped.reduce((s, r) => s + netOf(r), 0);
  return { rentals: deduped, netGbp: Math.round(netGbp * 100) / 100 };
}

/** Shared projection inputs use the same confirmed-rental predicate and net values. */
export function rentalMonthProjectionInputs<T extends ReservationRow>(
  rows: T[], today: string, accountSlug?: AccountScope,
) {
  const month = today.slice(0, 7);
  const [year, monthNumber, day] = today.split("-").map(Number);
  const current = realisedMonthRevenue(rows, month, accountSlug);
  const realisedToDate = current.rentals
    .filter((r) => (revenueDate(r) ?? today) < today)
    .reduce((sum, r) => sum + netOf(r), 0);
  const recent = previousMonthKeys(month).map((key) =>
    realisedMonthRevenue(rows, key, accountSlug).netGbp);
  return {
    realisedToDate,
    bookedRemainder: Math.max(0, current.netGbp - realisedToDate),
    daysElapsed: day - 1,
    daysInMonth: new Date(Date.UTC(year, monthNumber, 0)).getUTCDate(),
    baseline: trailingBaseline(recent),
  };
}
