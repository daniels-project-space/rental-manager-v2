import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
import { getLifetimeByMonth } from "./revenue";
import { monthRevenueChanged, realisedMonthRevenue } from "./lib/reservations/monthRevenue";
const row = (id: string, account: string, date: string, amount: number, extra = {}) => ({ _id: id, _creationTime: 1, account_slug: account, hygglo_order_id: id, status: "confirmed", order_step: "BOOKED_AFTER_VERIFIED", start_date: date, end_date: date, net_to_owner_gbp: amount, gross_paid_gbp: amount, ...extra });
const reservations = [row("db-old", "dbcinema", "2026-09-01", 100), row("web-old", "dbcinema_web", "2026-09-01", 40), row("leo-old", "leo", "2026-09-01", 70), row("db-now", "dbcinema", "2026-10-01", 250), row("web-now", "dbcinema_web", "2026-10-01", 80), row("web-copy", "dbcinema_web", "2026-10-01", 60, { hygglo_order_id: "web-now" }), row("leo-now", "leo", "2026-10-01", 120), row("web-cancelled", "dbcinema_web", "2026-10-01", 999, { status: "cancelled" }), row("web-pending", "dbcinema_web", "2026-10-01", 999, { status: "pending", order_step: "VERIFIED" }), row("web-future", "dbcinema_web", "2026-11-01", 15)];
function context(cache?: any, history: any[] = [], extraReservations: any[] = [], baseReservations = reservations, facts: any[] = [], claims: any[] = []) {
  const source: Record<string, any[]> = { reservations: [...baseReservations, ...extraReservations], mv_lifetime_revenue: cache ? [{ payload: cache }] : [], historical_revenue: history, website_cash_months: facts, insurance_claims: claims };
  return { db: { query: (table: string) => { let rows = source[table] ?? []; const q: any = { collect: async () => rows, take: async (limit: number) => rows.slice(0, limit), first: async () => rows[0] ?? null, withIndex: (_: any, fn: any) => { fn({eq: () => ({eq: () => {}})}); return q; } }; return q; } } };
}
const compute = (scope: string | null, ctx = context()) => (getLifetimeByMonth as any)._handler(ctx, { accountSlug: scope });
beforeEach(() => { vi.stubEnv("OWNER_AUTH_REQUIRED", "false"); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-07T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
describe("website lifetime revenue", () => {
  it("separates historical and current website revenue while preserving the overall total and deduplication", async () => {
    const result = await compute(null); const current = result.months.find((r: any) => r.month === "2026-10"); const past = result.months.find((r: any) => r.month === "2026-09");
    expect(current.dbcinemaOrganic).toBe(250); expect(current.dbcinemaWebOrganic).toBe(80); expect(current.byAccount.dbcinema_web).toBe(80); expect(current.revenue).toBe(450);
    expect(past.dbcinemaOrganic).toBe(100); expect(past.dbcinemaWebOrganic).toBe(40); expect(past.revenue).toBe(210);
    expect(result.totalRevenue).toBe(660); expect(current.cumulative).toBe(660); expect(result.accountBreakdownVersion).toBe(4);
    expect(result.sourceSnapshots.find((s: any) => s.month === "2026-09").sources.map((s: any) => s.amountPence).sort((a: number, b: number) => a - b)).toEqual([4000, 7000, 10000]);
  });
  it("isolates website and Hygglo DB filters and keeps future payments outside realised totals", async () => {
    const web = await compute("dbcinema_web"); const db = await compute("dbcinema");
    expect(web.totalRevenue).toBe(120); expect(db.totalRevenue).toBe(350);
    expect(web.months.find((r: any) => r.month === "2026-10").dbcinemaOrganic).toBe(0);
    expect(db.months.every((r: any) => r.dbcinemaWebOrganic === 0)).toBe(true);
    expect(web.months.find((r: any) => r.month === "2026-11").bookedNext).toBe(15);
  });
  it("never loads an old combined cache, but reuses a versioned separated snapshot", async () => {
    expect((await compute(null, context({ months: [], totalRevenue: 999 }))).totalRevenue).toBe(660);
    const snapshot = { accountBreakdownVersion: 2, months: [], totalRevenue: 999 };
    expect((await compute(null, context(snapshot))).totalRevenue).toBe(660);
    expect((await compute(null, context({ accountBreakdownVersion: 4, websiteCashVersion: 1, months: [], totalRevenue: 999 }))).totalRevenue).toBe(660);
    const currentSnapshot = { accountBreakdownVersion: 4, websiteCashVersion: 1, realisedHistoryVersion: 1, months: [], totalRevenue: 12 };
    expect(await compute(null, context(currentSnapshot))).toEqual(currentSnapshot);
  });
  it("uses Month Confirmed eligibility and deduplication after a month closes", async () => {
    const fixtures = [
      row("verified", "leo", "2026-09-10", 100, { order_step: "VERIFIED" }),
      row("pending-copy", "leo", "2026-09-10", 900, { hygglo_order_id: "verified", status: "pending", order_step: null }),
      row("unconfirmed", "leo", "2026-09-11", 300, { status: "pending", order_step: null }),
      row("completed", "leo", "2026-09-12", 40, { status: "completed", order_step: "REVIEWED" }),
      row("cancelled", "leo", "2026-09-13", 500, { status: "cancelled" }),
    ];
    const expected = realisedMonthRevenue(fixtures, "2026-09", "leo");
    const result = await compute("leo", context(undefined, [], [], fixtures));
    const month = result.months.find((r: { month: string }) => r.month === "2026-09");
    expect(expected.netGbp).toBe(140);
    expect(month).toMatchObject({ leoOrganic: expected.netGbp, revenue: expected.netGbp, count: 2 });
  });
  it("requires payment in live and historical marketplace totals before deduplication", async () => {
    const fixtures = ["2026-09-10", "2026-10-10"].flatMap((date) => [
      row(`paid-${date}`, "leo", date, 100),
      row(`unpaid-copy-${date}`, "leo", date, 900, { hygglo_order_id: `paid-${date}`, order_step: "APPROVED" }),
      row(`reserved-${date}`, "leo", date, 300, { order_step: "FUNDS_RESERVED" }),
      row(`legacy-${date}`, "leo", date, 20, { status: "completed", order_step: null }),
    ]);
    const result = await compute("leo", context(undefined, [], [], fixtures));
    for (const month of ["2026-09", "2026-10"]) {
      expect(realisedMonthRevenue(fixtures, month, "leo").netGbp).toBe(120);
      expect(result.months.find((r: any) => r.month === month)).toMatchObject({ revenue: 120, count: 2 });
    }
  });
  it("keeps rental proceeds in their hire month and a separately credited claim in its selected month", async () => {
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const fixtures = [row("rental", "diogo", "2026-11-20", 40, { status: "completed", order_step: "REVIEWED" })];
    const claims = [{ _id: "claim", account_slug: "diogo", credited_to_month: "2026-12", payout_amount_gbp: 3300 }];
    const result = await compute(null, context(undefined, [], [], fixtures, [], claims));
    expect(result.months.find((r: any) => r.month === "2026-11")).toMatchObject({ revenue: 40, damageClaims: 0 });
    expect(result.months.find((r: any) => r.month === "2026-12")).toMatchObject({ revenue: 3300, damageClaims: 3300 });
    expect(result.totalRevenue).toBe(3340);
    expect(result.sourceSnapshots.find((s: any) => s.month === "2026-12").sources).toMatchObject([{ kind: "claim", amountPence: 330000 }]);
  });
  it("omits an owner-excluded claim from totals and source details while retaining other compensation", async () => {
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const fixtures = [row("rental", "diogo", "2026-12-02", 40, { status: "completed", order_step: "REVIEWED" })];
    const claims = [
      { _id: "excluded", account_slug: "diogo", credited_to_month: "2026-12", payout_amount_gbp: 3300, revenue_excluded_at: 1 },
      { _id: "retained", account_slug: "diogo", credited_to_month: "2026-12", payout_amount_gbp: 25 },
    ];
    const result = await compute(null, context(undefined, [], [], fixtures, [], claims));
    expect(result.months.find((r: any) => r.month === "2026-12")).toMatchObject({ revenue: 65, damageClaims: 25 });
    expect(result.sourceSnapshots.find((s: any) => s.month === "2026-12").sources).not.toContainEqual(expect.objectContaining({ id: "excluded" }));
    const history = [{ month: "2026-12", total_revenue_gbp: 40, total_overall_made_gbp: 3340,
      damage_costs_gbp: 3300, dbcinema_revenue_gbp: 40 }];
    const withOldAggregate = await compute(null, context(undefined, history, [], fixtures, [], claims));
    expect(withOldAggregate.months.find((r: any) => r.month === "2026-12")).toMatchObject({ revenue: 65, damageClaims: 25 });
  });
  it("includes only invoice-backed cancellation proceeds in the payout month", async () => {
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const fixtures = [
      row("paid-cancellation", "leo", "2026-11-03", 999, { status: "cancelled", is_obsolete: true,
        cancellation_revenue_date: "2026-10-06", hygglo_cancellation_revenue: { invoiceId: "invoice", date: "2026-10-06", amountPence: 1880 } }),
      row("unpaid-cancellation", "leo", "2026-10-05", 500, { status: "cancelled", is_obsolete: true }),
    ];
    const result = await compute(null, context(undefined, [], [], fixtures));
    expect(result.months.find((r: any) => r.month === "2026-10")).toMatchObject({ revenue: 18.8, leoOrganic: 18.8, count: 1 });
    expect(result.totalRevenue).toBe(18.8);
    expect(result.sourceSnapshots.find((s: any) => s.month === "2026-10").sources).toMatchObject([{ kind: "rental", amountPence: 1880 }]);
  });
  it("refreshes the chart for paid rental amount, date and eligibility changes without refreshing for an unpaid quote", () => {
    const paid = row("paid", "leo", "2026-09-10", 33.4);
    expect(monthRevenueChanged(paid, { ...paid, net_to_owner_gbp: 40 })).toBe(true);
    expect(monthRevenueChanged(paid, { ...paid, pickup_date: "2026-10-01" })).toBe(true);
    expect(monthRevenueChanged(paid, { ...paid, status: "cancelled" })).toBe(true);
    const unpaid = { ...paid, order_step: "APPROVED" };
    expect(monthRevenueChanged(unpaid, { ...unpaid, net_to_owner_gbp: 999 })).toBe(false);
    expect(monthRevenueChanged(unpaid, paid)).toBe(true);
  });
  it("attributes verified-pending direct-site rentals to their payment month, independent of hire month", async () => {
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    const paidSiteRow = row("paid-site", "dbcinema_web", "2026-12-12", 925.96, {
      status: "pending_review", order_step: "VERIFIED", booking_status: "confirmed", revenue_date: "2026-11-19",
    });
    const fixture = await compute("dbcinema_web", context(undefined, [], [paidSiteRow], []));
    expect(realisedMonthRevenue([paidSiteRow], "2026-11", "dbcinema_web").netGbp).toBe(925.96);
    expect(realisedMonthRevenue([paidSiteRow], "2026-12", "dbcinema_web").netGbp).toBe(0);
    expect(fixture.months.find((m: any) => m.month === "2026-11").dbcinemaWebOrganic).toBe(925.96);
    expect(fixture.months.find((m: any) => m.month === "2026-12").dbcinemaWebOrganic).toBe(0);
    expect(fixture.totalRevenue).toBe(925.96);
  });
  it("does not attribute Hygglo historical imports to website revenue", async () => {
    const result = await compute("dbcinema_web", context(undefined, [{ month: "2024-01", total_revenue_gbp: 1000, damage_costs_gbp: 0, dbcinema_revenue_gbp: 1000 }]));
    expect(result.months.find((r: any) => r.month === "2024-01").dbcinemaWebOrganic).toBe(0); expect(result.totalRevenue).toBe(120);
  });
  it("counts retained cancellation cash once and keeps unverified or undated receipts off the chart", async () => {
    const fixture = (id: string, date: string | undefined, amount: number, extra: Record<string, unknown> = {}) =>
      row(id, "dbcinema_web", "2026-10-25", amount, {
        booking_status: "confirmed", revenue_date: date,
        site_rental_revenue: { complete: true, cashPence: amount * 100, creditPence: 2000 }, ...extra,
      });
    const cancelled = { status: "cancelled", booking_status: "cancelled", is_obsolete: true };
    const items = [
      fixture("last-month-retained", "2026-09-10", 50, cancelled),
      fixture("this-month-retained", "2026-10-06", 19, cancelled),
      fixture("refunded", "2026-10-06", 0, cancelled),
      fixture("credit-spent", "2026-10-06", 25),
      fixture("unverified", "2026-09-10", 9999, { site_rental_revenue: { complete: false } }),
      fixture("undated", undefined, 321),
      fixture("obsolete-without-cancellation-receipt", "2026-10-01", 100, { ...cancelled, booking_status: "confirmed" }),
      row("hygglo", "dbcinema", "2026-10-03", 90),
    ];
    const result = await compute(null, context(undefined, [], [], items));
    const previous = result.months.find((month: any) => month.month === "2026-09");
    const current = result.months.find((month: any) => month.month === "2026-10");
    expect(previous).toMatchObject({ dbcinemaWebOrganic: 50, revenue: 50, count: 1 });
    expect(current).toMatchObject({ dbcinemaWebOrganic: 44, dbcinemaOrganic: 90, revenue: 134, count: 3 });
    expect(result.totalRevenue).toBe(184);
  });
  it("reports dated receipts and cross-month refunds separately from legacy cash without changing booked income", async () => {
    const complete = { version: 1, currency: "GBP", complete: true, cashPence: 5500, creditPence: 2000 };
    const fixtures = [
      row("anchored", "dbcinema_web", "2026-09-10", 55, { booking_status: "confirmed", revenue_date: "2026-09-09", site_rental_revenue: complete }),
      row("anchored-copy", "dbcinema_web", "2026-09-10", 55, { hygglo_order_id: "anchored", booking_status: "confirmed",
        revenue_date: "2026-09-09", site_rental_revenue: complete }),
      row("legacy", "dbcinema_web", "2026-10-10", 40, { booking_status: "confirmed", revenue_date: "2026-10-09", site_rental_revenue: { ...complete, cashPence: 4000 } }),
      row("old-undated", "dbcinema_web", "2026-10-10", 20, { booking_status: "confirmed", site_rental_revenue: { ...complete, cashPence: 2000 } }),
      row("market", "dbcinema", "2026-09-10", 100),
    ];
    const facts = [
      { reservationId: "anchored", month: "2026-09", receivedPence: 7000, refundedPence: 0, count: 1 },
      { reservationId: "anchored", month: "2026-10", receivedPence: 0, refundedPence: 2000, count: 1 },
      { reservationId: "anchored", receivedPence: 500, refundedPence: 0, count: 1 },
      { reservationId: "orphan", receivedPence: 9999, refundedPence: 0, count: 1 },
    ];
    const result = await compute(null, context(undefined, [], [], fixtures, facts));
    expect(result.websiteCash).toEqual({ months: [
      { month: "2026-09", receivedPence: 7000, refundedPence: 0, count: 1, netPence: 7000, legacyAllocatedCashPence: 0 },
      { month: "2026-10", receivedPence: 0, refundedPence: 2000, count: 1, netPence: -2000, legacyAllocatedCashPence: 4000 },
    ], undated: { receivedPence: 500, refundedPence: 0, count: 1, netPence: 500 }, legacyUndatedCashPence: 2000 });
    expect(result.totalRevenue).toBe(195);
    expect(result.months.find((r: any) => r.month === "2026-09")).toMatchObject({ dbcinemaOrganic: 100, dbcinemaWebOrganic: 55 });
    expect(result.months.find((r: any) => r.month === "2026-10")).toMatchObject({ dbcinemaWebOrganic: 40 });
    const marketplace = await compute("dbcinema", context(undefined, [], [], fixtures, facts));
    expect(marketplace.websiteCash).toBeNull();
    expect(marketplace.totalRevenue).toBe(100);
    expect(fixtures[0]).toMatchObject({ site_rental_revenue: { creditPence: 2000 } });
  });

});
