import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { getMissedRevenue } from "../revenue";
import { getPriceRecommendations } from "../items";
import { noteOwnerAnalyticsWrite, OWNER_ANALYTICS_LAG_MS, OWNER_ANALYTICS_REV_KEY } from "../lib/owner_analytics";
import { beginRefresh, finishRefresh, publish, refreshQueued } from "./owner_analytics";
import { patchRevenueReservation } from "../lib/reservation_revenue";
import { patchPricingInput } from "../lib/pricing_input_cache";

function database(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    reservations: [], denial_records: [], pricing_catalog: [], accounts: [], recommendation_dismissals: [],
    hygglo_product_index: [], listing_resolution_override: [], hygglo_products: [], items: [], mv_widgets: [],
    reservation_revenue_facts: [], reservation_revenue_ready: [], reservation_read_records: [], reservation_read_gate: [],
    stock_input_cache_state: [], invoice_archive: [], renter_bot_lab_bookings: [], ...seed,
  };
  const reads: string[] = [];
  const scheduled: unknown[][] = [];
  let serial = 20;
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      const rows = () => (tables[table] ?? []).filter((row) => filters.every((test) => test(row))).sort((a, b) => a._creationTime - b._creationTime);
      const query: any = {
        withIndex(_name: string, build?: (range: any) => void) {
          const range = {
            eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; },
            gte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] >= value); return range; },
            lte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] <= value); return range; },
          };
          build?.(range);
          return query;
        },
        order() { return query; },
        async collect() { reads.push(table); return structuredClone(rows()); },
        async take(count: number) { return (await query.collect()).slice(0, count); },
        async first() { const [row] = await query.take(1); return row ?? null; },
        async unique() { const found = await query.take(2); if (found.length > 1) throw Error("Duplicate"); return found[0] ?? null; },
      };
      return query;
    },
    normalizeId(table: string, id: string) { return (tables[table] ?? []).some((row) => row._id === id) ? id : null; },
    async get(id: string) { return structuredClone(Object.values(tables).flat().find((row) => row._id === id) ?? null); },
    async insert(table: string, value: any) {
      const id = `${table}:${++serial}`;
      (tables[table] ??= []).push({ ...structuredClone(value), _id: id, _creationTime: serial });
      return id;
    },
    async patch(id: string, value: any) {
      for (const rows of Object.values(tables)) {
        const row = rows.find((item) => item._id === id);
        if (!row) continue;
        for (const [key, item] of Object.entries(value)) if (item === undefined) delete row[key]; else row[key] = structuredClone(item);
      }
    },
    async delete(id: string) { for (const rows of Object.values(tables)) { const index = rows.findIndex((row) => row._id === id); if (index >= 0) rows.splice(index, 1); } },
  };
  const ctx = { db, scheduler: { runAfter: async (...args: unknown[]) => { scheduled.push(args); return "job"; }, runAt: async () => "job" } };
  return { tables, db, reads, scheduled, ctx };
}
const handler = (fn: unknown, ctx: unknown, args: Record<string, unknown> = {}) =>
  (fn as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<any> })._handler(ctx, args);

function seed() {
  const now = Date.parse("2026-06-15T12:00:00Z");
  const day = "2026-06-10";
  return database({
    accounts: [{ _id: "account", _creationTime: 1, slug: "leo" }],
    pricing_catalog: [{ _id: "price", _creationTime: 2, account_id: "account", item_id: "item", item_name_canonical: "Camera", daily_price_min: 40, daily_price_max: 40, is_bundle: false, marketing_only: false, created_at: 1 }],
    hygglo_product_index: [{ _id: "map", _creationTime: 3, account_slug: "leo", item_id: "item", product_id: 7 }],
    denial_records: [{ _id: "denial", _creationTime: 4, account_id: "account", item_name: "Camera", reason: "booked", estimated_value: 100, created_at: now }],
    reservations: [1, 2, 3].map((index) => ({
      _id: `booking-${index}`, _creationTime: 4 + index, status: "confirmed", account_slug: "leo", start_date: day, end_date: day,
      resolved_items: [{ item_id: "item", item_name_canonical: "Camera", qty: 1 }], is_obsolete: false,
    })),
  });
}

afterEach(() => { vi.useRealTimers(); });

describe("owner analytics materialization", () => {
  it("serves missed revenue and price recommendations equal to the live computation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const f = seed();
    const liveMissed = await handler(getMissedRevenue, f.ctx, { accountSlug: "leo", days: 30, _bypassMv: true });
    const livePrices = await handler(getPriceRecommendations, f.ctx, { accountSlug: "leo", _bypassMv: true });
    expect(liveMissed.denialTotal).toBeGreaterThan(0);
    expect(livePrices).toHaveLength(1);
    const ctx = {
      ...f.ctx,
      runMutation: async (ref: unknown, args: any) => {
        const name = getFunctionName(ref as never);
        if (name.endsWith(":beginRefresh")) return handler(beginRefresh, f.ctx, args ?? {});
        if (name.endsWith(":publish")) return handler(publish, f.ctx, args);
        if (name.endsWith(":finishRefresh")) return handler(finishRefresh, f.ctx, args);
        throw Error(name);
      },
      runQuery: async (ref: unknown, args: any) => {
        const name = getFunctionName(ref as never);
        if (name.endsWith(":__service_getMissedRevenue")) return handler(getMissedRevenue, { db: f.db }, args);
        if (name.endsWith(":__service_getPriceRecommendations")) return handler(getPriceRecommendations, { db: f.db }, args);
        throw Error(name);
      },
    };
    await noteOwnerAnalyticsWrite(f.ctx as never);
    expect(f.scheduled[0][0]).toBe(OWNER_ANALYTICS_LAG_MS);
    vi.setSystemTime(new Date("2026-06-15T12:10:00Z"));
    await handler(refreshQueued, ctx);
    f.reads.length = 0;
    expect(await handler(getMissedRevenue, f.ctx, { accountSlug: "leo", days: 30 })).toEqual(liveMissed);
    expect(await handler(getPriceRecommendations, f.ctx, { accountSlug: "leo" })).toEqual(livePrices);
    expect(f.reads).not.toContain("reservations");
    expect(f.reads).not.toContain("denial_records");
    expect(f.reads).not.toContain("pricing_catalog");
    expect(f.reads.filter((table) => table === "mv_widgets").length).toBeGreaterThan(0);
  });

  it("coalesces reservation and pricing writes for ten minutes and recomputes after the trailing refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const f = seed();
    await patchRevenueReservation(f.ctx as never, "booking-1" as never, { status: "completed" });
    await patchPricingInput(f.ctx as never, "price" as never, { daily_price_min: 50 });
    expect(f.scheduled.filter((job) => job[0] === OWNER_ANALYTICS_LAG_MS)).toHaveLength(1);
    expect((f.tables.mv_widgets.find((row) => row.key === OWNER_ANALYTICS_REV_KEY).payload as any).revision).toBe(1);
    const later = database();
    await noteOwnerAnalyticsWrite(later.ctx as never);
    vi.setSystemTime(new Date("2026-06-15T12:05:00Z"));
    await noteOwnerAnalyticsWrite({ ...later.ctx, scheduler: later.ctx.scheduler } as never);
    expect(later.scheduled.filter((job) => job[0] === OWNER_ANALYTICS_LAG_MS)).toHaveLength(1);
  });
});
