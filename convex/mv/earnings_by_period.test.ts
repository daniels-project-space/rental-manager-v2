import { describe, expect, it } from "vitest";
import { ACCOUNT_ALL, ACCOUNTS } from "./constants";
import {
  applyEarningsContributionChanges,
  computeEarningsByPeriod,
  getEarningsContribution,
  type EarningsContributionChange,
} from "./earnings_by_period";

const GENERATED_AT = Date.UTC(2026, 9, 16, 12);

function row(status: string, fields: Record<string, unknown> = {}) {
  return {
    status,
    account_slug: "leo",
    start_date: "2026-10-10",
    gross_paid_gbp: 100,
    ...fields,
  };
}

describe("incremental earnings buckets", () => {
  it("uses recorded Website payment dates and includes only verified cash across a cancellation", () => {
    const paid = row("pending_review", {
      account_slug: "dbcinema_web", booking_status: "pending_verification",
      start_date: "2026-11-10", end_date: "2026-11-13", pickup_date: "2026-11-10",
      revenue_date: "2026-10-12", net_to_owner_gbp: 100,
      site_rental_revenue: { complete: true, cashPence: 10000, creditPence: 5000 },
    });
    const retained = { ...paid, status: "cancelled", is_obsolete: true, booking_status: "cancelled", net_to_owner_gbp: 10,
      site_rental_revenue: { complete: true, cashPence: 1000, creditPence: 5000 } };
    const review = { ...paid, revenue_date: "2026-10-13", net_to_owner_gbp: 700,
      site_rental_revenue: { complete: false } };
    const undated = { ...paid, revenue_date: undefined };
    expect(getEarningsContribution(paid)).toMatchObject({ date: "2026-10-12", revenue: 100 });
    expect(getEarningsContribution(review)).toBeNull();
    expect(getEarningsContribution(undated)).toBeNull();
    const scope = (periods: ReturnType<typeof computeEarningsByPeriod> | null) =>
      periods?.find(entry => entry.account === "dbcinema_web" && entry.granularity === "monthly")?.buckets;
    const initial = computeEarningsByPeriod({ reservations: [paid, review, undated], generatedAt: GENERATED_AT });
    expect(scope(initial)).toEqual([{ period: "2026-10", revenue: 100, bookings: 1 }]);
    const refreshed = computeEarningsByPeriod({ reservations: [retained, review, undated], generatedAt: GENERATED_AT + 1 });
    const updated = applyEarningsContributionChanges(initial, [{
      before: getEarningsContribution(paid), after: getEarningsContribution(retained),
    }], GENERATED_AT + 1);
    expect(scope(updated)).toEqual([{ period: "2026-10", revenue: 10, bookings: 1 }]);
    expect(scope(updated)).toEqual(scope(refreshed));
  });

  it("matches a full rebuild after inserts, booking edits, account moves and cancellation", () => {
    const before = [
      row("confirmed", { net_to_owner_gbp: 64 }),
      row("confirmed", { account_slug: "dbcinema", start_date: "2026-09-30", gross_paid_gbp: 50 }),
    ];
    const after = [
      row("confirmed", { net_to_owner_gbp: 64 }),
      row("cancelled", { account_slug: "dbcinema", start_date: "2026-09-30", gross_paid_gbp: 50 }),
      row("confirmed", { account_slug: "diogo", start_date: "2026-10-12", net_to_owner_gbp: 120 }),
    ];
    const changes: EarningsContributionChange[] = [
      { before: null, after: getEarningsContribution(after[2]) },
      { before: getEarningsContribution(before[1]), after: getEarningsContribution(after[1]) },
    ];
    const initial = computeEarningsByPeriod({ reservations: before, generatedAt: GENERATED_AT });
    const updated = applyEarningsContributionChanges(initial, changes, GENERATED_AT + 1);

    expect(updated).not.toBeNull();
    const fullRebuild = computeEarningsByPeriod({ reservations: after, generatedAt: GENERATED_AT + 1 });
    const withoutGenerationTime = (rows: typeof fullRebuild) =>
      rows.map(({ account, granularity, buckets }) => ({ account, granularity, buckets }));
    expect(withoutGenerationTime(updated!)).toEqual(withoutGenerationTime(fullRebuild));
    expect(updated!.find((entry) => entry.account === "dbcinema_web")?.generatedAt).toBe(GENERATED_AT);
  });

  it("leaves the snapshot unchanged for contributions outside its date window", () => {
    const initial = computeEarningsByPeriod({ reservations: [], generatedAt: GENERATED_AT });
    const change: EarningsContributionChange = {
      before: null,
      after: getEarningsContribution(row("confirmed", { start_date: "2027-01-01" })),
    };

    expect(applyEarningsContributionChanges(initial, [change], GENERATED_AT + 1)).toEqual(initial);
  });

  it("requests a full rebuild if a removal would make a bucket negative", () => {
    const initial = computeEarningsByPeriod({ reservations: [], generatedAt: GENERATED_AT });
    const change: EarningsContributionChange = {
      before: getEarningsContribution(row("confirmed", { net_to_owner_gbp: 64 })),
      after: null,
    };

    expect(applyEarningsContributionChanges(initial, [change], GENERATED_AT + 1)).toBeNull();
  });

  it("requires the full bounded account/granularity snapshot before applying deltas", () => {
    const complete = computeEarningsByPeriod({ reservations: [], generatedAt: GENERATED_AT });
    const incomplete = complete.filter((entry) =>
      !(entry.account === ACCOUNTS[0] && entry.granularity === "weekly"),
    );
    const change: EarningsContributionChange = {
      before: null,
      after: getEarningsContribution(row("confirmed")),
    };

    expect(incomplete.length).toBe((ACCOUNTS.length + 1) * 2 - 1);
    expect(applyEarningsContributionChanges(incomplete, [change], GENERATED_AT + 1)).toBeNull();
    expect(complete.some((entry) => entry.account === ACCOUNT_ALL)).toBe(true);
  });
});
