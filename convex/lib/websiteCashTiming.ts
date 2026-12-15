import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isRealisedMonthRow } from "./reservations/monthRevenue";
import { dedupByLogicalRental, dedupKey, revenueDate, type ReservationRow } from "./reservations/predicates";

type CashAmounts = { receivedPence: number; refundedPence: number; count: number };
type CashDay = CashAmounts & { date: string };
type CashTiming = { dated: CashDay[]; undated: CashAmounts };

const empty = (): CashAmounts => ({ receivedPence: 0, refundedPence: 0, count: 0 });
const add = (a: CashAmounts, b: CashAmounts): CashAmounts => ({
  receivedPence: a.receivedPence + b.receivedPence,
  refundedPence: a.refundedPence + b.refundedPence,
  count: a.count + b.count,
});
const net = (amounts: CashAmounts) => amounts.receivedPence - amounts.refundedPence;
const total = (timing: CashTiming) => timing.dated.reduce(add, timing.undated);
const safeNonNegative = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const sameAmounts = (a: CashAmounts, b: CashAmounts) => a.receivedPence === b.receivedPence &&
  a.refundedPence === b.refundedPence && a.count === b.count;
const sameTiming = (a: CashTiming, b: CashTiming) => sameAmounts(a.undated, b.undated) &&
  a.dated.length === b.dated.length && a.dated.every((day, index) =>
    day.date === b.dated[index].date && sameAmounts(day, b.dated[index]));

function amounts(input: unknown): CashAmounts | null {
  if (!input || typeof input !== "object") return null;
  const { receivedPence, refundedPence, count } = input as Record<string, unknown>;
  if (!safeNonNegative(receivedPence) || !safeNonNegative(refundedPence) || !safeNonNegative(count) ||
      (!count && (receivedPence || refundedPence))) return null;
  return { receivedPence, refundedPence, count };
}

function isCivilDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const utc = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(utc.getTime()) && utc.toISOString().slice(0, 10) === value;
}

export function parseWebsiteCashTiming(input: unknown, cashPence: number | undefined): CashTiming | null {
  if (!input || typeof input !== "object" || !safeNonNegative(cashPence)) return null;
  const { version, currency, undated, dated } = input as Record<string, unknown>;
  if (version !== 1 || currency !== "GBP" || !Array.isArray(dated) || dated.length > 256) return null;
  const undatedAmounts = amounts(undated);
  if (!undatedAmounts) return null;
  const days = new Map<string, CashDay>();
  for (const row of dated) {
    const evidence = amounts(row);
    const date: unknown = row?.date;
    if (!isCivilDate(date) || !evidence?.count || days.has(date)) return null;
    days.set(date, { date, ...evidence });
  }
  const normalized = { dated: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), undated: undatedAmounts };
  const totals = total(normalized);
  return Object.values(totals).every(safeNonNegative) && net(totals) === cashPence ? normalized : null;
}

function preservesDateProof(prior: CashTiming, next: CashTiming) {
  const covers = (larger: CashAmounts, smaller: CashAmounts) => larger.receivedPence >= smaller.receivedPence
    && larger.refundedPence >= smaller.refundedPence && larger.count >= smaller.count;
  const previousTotal = total(prior);
  const nextTotal = total(next);
  if (!covers(previousTotal, nextTotal) || !covers(nextTotal, previousTotal) || !covers(prior.undated, next.undated)) return false;
  const byDate = new Map(next.dated.map(day => [day.date, day]));
  return prior.dated.every(day => byDate.has(day.date) && covers(byDate.get(day.date)!, day));
}

/** Only call after the authenticated booking revision has applied or proven an exact replay. */
export async function syncWebsiteCashTiming(
  ctx: MutationCtx, reservationId: Id<"reservations">, revision: number, cash: CashTiming | null,
) {
  if (!Number.isSafeInteger(revision) || revision <= 0) return false;
  const previous = await ctx.db.query("website_cash_receipts").withIndex("by_reservation", q =>
    q.eq("reservationId", reservationId)).unique();
  if (previous && revision < previous.revision) return false;
  if (previous && revision === previous.revision &&
      (!cash || sameTiming(previous.timing, cash) || !preservesDateProof(previous.timing, cash))) return false;
  if (!previous && !cash) return false;

  const oldMonths = previous ? await ctx.db.query("website_cash_months").withIndex("by_reservation", q =>
    q.eq("reservationId", reservationId)).take(258) : [];
  const months = new Map<string | undefined, CashAmounts>();
  if (cash) {
    // Every receipt has an undated row, even when empty. It identifies the
    // bookings covered by dated evidence that must leave the legacy-only sum.
    months.set(undefined, cash.undated);
    for (const day of cash.dated) {
      const month = day.date.slice(0, 7);
      months.set(month, add(months.get(month) ?? empty(), day));
    }
  }
  for (const old of oldMonths) {
    const expected = months.get(old.month);
    if (!expected) await ctx.db.delete(old._id);
    else {
      months.delete(old.month);
      if (old.receivedPence !== expected.receivedPence || old.refundedPence !== expected.refundedPence || old.count !== expected.count)
        await ctx.db.patch(old._id, expected);
    }
  }
  for (const [month, evidence] of months)
    await ctx.db.insert("website_cash_months", { reservationId, month, ...evidence });
  if (cash && previous) await ctx.db.patch(previous._id, { revision, timing: cash });
  if (cash && !previous) await ctx.db.insert("website_cash_receipts", { reservationId, revision, timing: cash });
  if (!cash && previous) await ctx.db.delete(previous._id);
  return true;
}

export async function deleteWebsiteCashTiming(ctx: MutationCtx, reservationId: Id<"reservations">) {
  const receipt = await ctx.db.query("website_cash_receipts").withIndex("by_reservation", q =>
    q.eq("reservationId", reservationId)).unique();
  if (!receipt) return;
  const months = await ctx.db.query("website_cash_months").withIndex("by_reservation", q =>
    q.eq("reservationId", reservationId)).take(258);
  for (const month of months) await ctx.db.delete(month._id);
  await ctx.db.delete(receipt._id);
}

export async function websiteCashBreakdown(ctx: QueryCtx, account: string | null, reservations: ReservationRow[]) {
  if (account && account !== "dbcinema_web") return null;
  // Lifetime reads all verified payment months, including refunds after a
  // booking has left the operational window. The independent index stays compact.
  const maxRows = 5_000;
  const facts = await ctx.db.query("website_cash_months").withIndex("by_month", q => q).take(maxRows + 1);
  if (facts.length > maxRows) return null;
  const websiteBookings = reservations.filter(row => row.account_slug === "dbcinema_web");
  const factIds = new Set(facts.map(row => String(row.reservationId)));
  const coveredBookings = dedupByLogicalRental(websiteBookings.filter(row => factIds.has(String(row._id))));
  const coveredIds = new Set(coveredBookings.map(row => String(row._id)));
  const coveredKeys = new Set(coveredBookings.map(dedupKey));
  const projected = facts.filter(row => coveredIds.has(String(row.reservationId)));
  const undated = projected.filter(row => row.month === undefined).reduce(add, empty());
  const byMonth = new Map<string, CashAmounts>();
  for (const row of projected) if (row.month !== undefined)
    byMonth.set(row.month, add(byMonth.get(row.month) ?? empty(), row));
  const legacy = new Map<string, number>();
  let legacyUndatedCashPence = 0;
  const bookingRows = dedupByLogicalRental(websiteBookings.filter(row => !coveredKeys.has(dedupKey(row))
    && (isRealisedMonthRow(row) || (row.site_rental_revenue?.complete && !row.revenue_date &&
      (row.status === "cancelled" ? row.booking_status === "cancelled" : !row.is_obsolete)))));
  for (const row of bookingRows) {
    const value = Math.round((row.net_to_owner_gbp ?? 0) * 100);
    if (!safeNonNegative(value)) continue;
    const date = revenueDate(row);
    const month = isCivilDate(date) ? date.slice(0, 7) : undefined;
    if (month) legacy.set(month, (legacy.get(month) ?? 0) + value);
    else legacyUndatedCashPence += value;
  }
  const months = [...new Set([...byMonth.keys(), ...legacy.keys()])].sort().map(month => {
    const verified = byMonth.get(month) ?? empty();
    return { month, ...verified, netPence: net(verified), legacyAllocatedCashPence: legacy.get(month) ?? 0 };
  });
  if (!Object.values(undated).every(safeNonNegative) || !safeNonNegative(legacyUndatedCashPence) || months.some(row =>
    ![row.receivedPence, row.refundedPence, row.count, row.legacyAllocatedCashPence].every(safeNonNegative))) return null;
  return { months, undated: { ...undated, netPence: net(undated) }, legacyUndatedCashPence };
}
