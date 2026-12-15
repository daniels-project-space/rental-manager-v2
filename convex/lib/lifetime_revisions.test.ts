import { describe, expect, it } from "vitest";
import { lifetimeRevisions } from "./lifetime_revisions";

const row = (month: string, revenue: number, claims = 0, byAccount: Record<string, number> = { leo: revenue - claims }, count = 1) =>
  ({ month, revenue, damageClaims: claims, byAccount, count });
const report = (currentMonth: string, months: ReturnType<typeof row>[], version = 1) =>
  ({ currentMonth, months, realisedHistoryVersion: version, accountBreakdownVersion: 4, websiteCashVersion: 1 });

describe("lifetime revenue revisions", () => {
  it("records historical rental and claim changes in pence, including equal-total reallocations", () => {
    const before = report("2026-12", [row("2026-11", 5309.56, 1292)]);
    const after = report("2026-12", [row("2026-11", 4740.9, 1292)]);
    expect(lifetimeRevisions(before, after)).toEqual([{
      month: "2026-11", calculationChanged: false,
      before: { revenuePence: 530956, claimsPence: 129200, byAccountPence: { leo: 401756 }, count: 1 },
      after: { revenuePence: 474090, claimsPence: 129200, byAccountPence: { leo: 344890 }, count: 1 },
    }]);
    expect(lifetimeRevisions(before, report("2026-12", [row("2026-11", 5309.56, 1200)]))).toHaveLength(1);
  });
  it("ignores rounding noise, unchanged refreshes and forecasts", () => {
    const previous = report("2026-11", [row("2026-10", 10), row("2026-11", 20), row("2026-12", 30)]);
    const next = report("2026-12", [row("2026-10", 10.00000001), row("2026-11", 20), row("2026-12", 999)]);
    expect(lifetimeRevisions(previous, next)).toEqual([]);
    expect(lifetimeRevisions(null, next)).toEqual([]);
  });
  it("records backfills, removals and calculation changes", () => {
    const previous = report("2026-12", [row("2026-10", 10)]);
    const next = report("2026-12", [row("2026-11", 15)], 2);
    expect(lifetimeRevisions(previous, next)).toMatchObject([
      { month: "2026-10", calculationChanged: true, after: { revenuePence: 0 } },
      { month: "2026-11", calculationChanged: true, before: { revenuePence: 0 } },
    ]);
  });
  it("identifies changed rentals and claims when historical snapshots are available", () => {
    const rental = { id: "reservation", kind: "rental" as const, reference: "4398222", account: "diogo", date: "2026-11-20", amountPence: 3340 };
    const claim = { id: "claim", kind: "claim" as const, reference: "claim", date: "2026-11", amountPence: 129200 };
    const previous = { ...report("2026-12", [row("2026-11", 1325.4, 1292)]), sourceSnapshots: [{ month: "2026-11", sources: [rental, claim] }] };
    const next = { ...report("2026-12", [row("2026-11", 1332, 1292)]), sourceSnapshots: [{ month: "2026-11", sources: [{ ...rental, amountPence: 4000 }, claim] }] };
    expect(lifetimeRevisions(previous, next)[0].sourceChanges).toEqual([{
      kind: "rental", reference: "4398222", account: "diogo", beforePence: 3340, afterPence: 4000,
      beforeDate: "2026-11-20", afterDate: "2026-11-20",
    }]);
    const removed = { ...next, sourceSnapshots: [{ month: "2026-11", sources: [claim] }] };
    expect(lifetimeRevisions(next, removed)[0].sourceChanges?.[0]).toMatchObject({ reference: "4398222", beforePence: 4000, afterPence: null });
  });
  it("retains changes during the open month so a previous confirmed total can be reconstructed", () => {
    const rental = { id: "reservation", kind: "rental" as const, reference: "order", account: "leo", date: "2026-11-20", amountPence: 5000 };
    const previous = { ...report("2026-11", [row("2026-11", 50)]), sourceSnapshots: [{ month: "2026-11", sources: [rental] }] };
    const next = { ...report("2026-11", [row("2026-11", 0, 0, {}, 0)]), sourceSnapshots: [{ month: "2026-11", sources: [] }] };
    expect(lifetimeRevisions(previous, next)).toMatchObject([{ month: "2026-11", sourceChanges: [{ reference: "order", beforePence: 5000, afterPence: null }] }]);
  });
});
