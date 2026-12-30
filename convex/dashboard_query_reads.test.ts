import { describe, expect, it, vi } from "vitest";
import { getOutOfStockItems } from "./items";
import { computeLiveOutOfStockItems } from "./lib/oos_live";
import { computeLivePriceRecommendations } from "./lib/price_recommendations_live";

function database(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    reservations: [], items: [], listing_info_pool: [], hygglo_products: [], feature_flags: [],
    accounts: [], pricing_catalog: [], recommendation_dismissals: [], hygglo_product_index: [],
    listing_resolution_override: [], mv_widgets: [], inventory_read_gate: [], inventory_read_blob: [],
    pricing_input_cache_state: [], pricing_input_cache_blobs: [], ...seed,
  };
  const reads: string[] = [];
  const indexes: string[] = [];
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      const rows = () => (tables[table] ?? []).filter((row) => filters.every((test) => test(row)));
      const query: any = {
        withIndex(name: string, build?: (range: any) => void) {
          indexes.push(`${table}:${name}`);
          const range = {
            eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; },
            gte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] >= value); return range; },
            lte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] <= value); return range; },
          };
          build?.(range);
          return query;
        },
        async collect() { reads.push(table); return structuredClone(rows()); },
        async take(count: number) { reads.push(table); return structuredClone(rows()).slice(0, count); },
        async first() { const [row] = await query.take(1); return row ?? null; },
        async unique() { const found = await query.take(2); if (found.length > 1) throw Error("Duplicate"); return found[0] ?? null; },
      };
      return query;
    },
    async get(id: string) { return structuredClone(Object.values(tables).flat().find((row) => row._id === id) ?? null); },
  };
  return { tables, reads, indexes, ctx: { db } };
}

const handler = (fn: unknown, ctx: unknown, args: Record<string, unknown>) =>
  (fn as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<any> })._handler(ctx, args);

describe("cheap dashboard query fallbacks", () => {
  it("reads only confirmed reservations that have not yet ended for out-of-stock", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const f = database({
      items: [{ _id: "item", _creationTime: 1, name_canonical: "Camera", status: "active", qty: 1, is_marketing_only: false }],
      reservations: [
        { _id: "old", _creationTime: 2, status: "completed", start_date: "2026-01-01", end_date: "2026-01-03", account_slug: "leo", resolved_items: [{ item_name_canonical: "Camera" }] },
        { _id: "live", _creationTime: 3, status: "confirmed", start_date: "2026-06-14", end_date: "2026-06-16", account_slug: "leo", resolved_items: [{ item_name_canonical: "Camera" }] },
      ],
    });
    const rows = await computeLiveOutOfStockItems(f.ctx as never, "leo", 14);
    expect(rows).toEqual([expect.objectContaining({ name: "Camera", activeReservationCount: 1 })]);
    expect(f.indexes).toContain("reservations:by_status_end_date");
    expect(f.indexes).not.toContain("reservations:by_start_date");
    vi.useRealTimers();
  });

  it("serves the hourly out-of-stock widget row without a reservation scan", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const payload = [{ itemId: "item", name: "Camera", image: null, nextAvailableDate: "2026-06-16", activeReservationCount: 1 }];
    const f = database({
      mv_widgets: [{ _id: "mv", _creationTime: 1, key: "oos:leo", payload, generatedAt: Date.now() }],
    });
    expect(await handler(getOutOfStockItems, f.ctx, { accountSlug: "leo", lookAheadDays: 14 })).toEqual(payload);
    expect(f.reads).not.toContain("reservations");
    expect(f.reads).not.toContain("items");
    vi.useRealTimers();
  });

  it("loads price recommendations from the account pricing index and 30-day reservations", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const f = database({
      accounts: [{ _id: "account", _creationTime: 1, slug: "leo" }],
      pricing_catalog: [{ _id: "price", _creationTime: 2, account_id: "account", item_id: "item", item_name_canonical: "Camera", daily_price_min: 40, daily_price_max: 40, is_bundle: false, marketing_only: false, created_at: 1 }],
      reservations: [1, 2, 3].map((index) => ({
        _id: `booking-${index}`, _creationTime: 2 + index, status: "confirmed", account_slug: "leo",
        start_date: "2026-06-10", end_date: "2026-06-11",
        resolved_items: [{ item_id: "item", item_name_canonical: "Camera", qty: 1 }],
      })),
      hygglo_product_index: [{ _id: "map", _creationTime: 9, account_slug: "leo", item_id: "item", product_id: 7 }],
    });
    const rows = await computeLivePriceRecommendations(f.ctx as never, "leo");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pricingRowId: "price", demandCount: 3, listingTargetStatus: "ready" });
    expect(f.indexes).toContain("reservations:by_account_status_start_date");
    expect(f.reads).toContain("pricing_catalog");
    vi.useRealTimers();
  });
});
