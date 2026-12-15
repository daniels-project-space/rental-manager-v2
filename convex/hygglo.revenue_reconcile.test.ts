import { describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
vi.mock("./lib/reservation_revenue", () => ({
  patchRevenueReservation: async (ctx: any, id: string, patch: unknown) => ctx.db.patch(id, patch),
  insertRevenueReservation: vi.fn(),
}));
vi.mock("./lib/rental_timing_notifications", () => ({ syncRentalReminders: vi.fn(), rentalTimeChangedEvent: vi.fn(() => null) }));
vi.mock("./lib/notification_events", () => ({
  bookingBecameConfirmed: vi.fn(() => false), buildConfirmedBookingNotificationCopy: vi.fn(),
  formatNotificationAmounts: vi.fn(), isGenuinelyConfirmedBooking: vi.fn(() => false),
}));
vi.mock("./mv/earnings_by_period", () => ({ getEarningsContribution: vi.fn(() => null), applyReservationEarningsChanges: vi.fn() }));
import { upsertOrdersAsReservationsBatch } from "./hygglo";

function fixture() {
  const row: any = { _id: "reservation", _creationTime: 1, account_slug: "leo", hygglo_order_id: "order",
    status: "cancelled", order_step: "CANCELED", is_obsolete: true, start_date: "2026-11-06", end_date: "2026-11-07",
    net_to_owner_gbp: 65.6, gross_paid_gbp: 102.5, items: [] };
  const ctx: any = { scheduler: { runAfter: vi.fn() }, runMutation: vi.fn(), db: {
    query: (table: string) => ({ withIndex: () => ({
      first: async () => table === "reservations" ? structuredClone(row) : null,
      unique: async () => null,
    }) }),
    patch: async (_id: string, patch: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(patch)) value === undefined ? delete row[key] : row[key] = value;
    },
  } };
  const run = (extra: Record<string, unknown> = {}) => (upsertOrdersAsReservationsBatch as any)._handler(ctx, { orders: [{
    account_slug: "leo", hygglo_order_id: "order", status: "cancelled", sourceFilter: "obsolete",
    start_date: "2026-11-06", end_date: "2026-11-07", net_to_owner_gbp: 65.6, gross_paid_gbp: 102.5,
    items: [], ...extra,
  }] });
  return { row, ctx, run };
}

describe("provider return reconciliation at the shared poll boundary", () => {
  it("restores a returned obsolete order and ignores an older cancellation replay", async () => {
    const f = fixture();
    await f.run({ provider_return_completed: true, provider_observed_at: 200, order_step_extracted: "REVIEWED" });
    expect(f.row).toMatchObject({ status: "completed", order_step: "REVIEWED", is_obsolete: false, provider_state_observed_at: 200 });
    await f.run({ provider_return_completed: false, provider_observed_at: 100, order_step_extracted: "CANCELED" });
    expect(f.row).toMatchObject({ status: "completed", order_step: "REVIEWED", is_obsolete: false, provider_state_observed_at: 200 });
    await f.run({ provider_return_completed: false, provider_observed_at: 300, order_step_extracted: "CANCELED" });
    expect(f.row).toMatchObject({ status: "cancelled", order_step: "CANCELED", is_obsolete: true });
  });
  it("does not infer a returned rental from a stale reviewed step without provider return evidence", async () => {
    const f = fixture();
    await f.run({ order_step_extracted: "REVIEWED", provider_return_completed: false, provider_observed_at: 200 });
    expect(f.row).toMatchObject({ status: "cancelled", is_obsolete: true });
  });
});
