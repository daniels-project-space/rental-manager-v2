import { describe, expect, it, vi } from "vitest";
import { getOutOfStockItems } from "./items";
import { computeLiveOutOfStockItems } from "./lib/oos_live";
import { computeLivePriceRecommendations } from "./lib/price_recommendations_live";
import { cacheByteDigest, packCacheValue } from "./lib/lossless_cache_codec";

function database(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    reservations: [], items: [], listing_info_pool: [], hygglo_products: [], feature_flags: [],
    accounts: [], pricing_catalog: [], recommendation_dismissals: [], hygglo_product_index: [],
    listing_resolution_override: [], mv_widgets: [], inventory_read_gate: [], inventory_read_blob: [],
    pricing_input_cache_state: [], pricing_input_cache_blobs: [], ...seed,
  };
  const reads: string[] = [];
  const indexes: string[] = [];
  const returned: Array<{ table: string; count: number }> = [];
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
        async collect() { reads.push(table); const selected = rows(); returned.push({ table, count: selected.length }); return structuredClone(selected); },
        async take(count: number) { reads.push(table); return structuredClone(rows()).slice(0, count); },
        async first() { const [row] = await query.take(1); return row ?? null; },
        async unique() { const found = await query.take(2); if (found.length > 1) throw Error("Duplicate"); return found[0] ?? null; },
      };
      return query;
    },
    async get(id: string) { return structuredClone(Object.values(tables).flat().find((row) => row._id === id) ?? null); },
  };
  return { tables, reads, indexes, returned, ctx: { db } };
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

  it("avoids reading other accounts pricing rows when an account cache is unavailable", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const own = { _id: "own", _creationTime: 1, account_id: "account", item_id: "item", item_name_canonical: "Camera", daily_price_min: 40, daily_price_max: 40, is_bundle: false, marketing_only: false, created_at: 1 };
    const other = Array.from({ length: 100 }, (_, i) => ({ ...own, _id: `other-${i}`, _creationTime: i + 2, account_id: "different-account", item_name_canonical: `Other ${i}` }));
    const f = database({ accounts: [{ _id: "account", _creationTime: 1, slug: "leo" }], pricing_catalog: [own, ...other] });
    const result = await computeLivePriceRecommendations(f.ctx as never, "leo");
    expect(result).toHaveLength(1);
    expect(result[0].pricingRowId).toBe("own");
    expect(f.indexes).toContain("pricing_catalog:by_account");
    expect(f.returned.filter(r => r.table === "pricing_catalog")).toEqual([{ table: "pricing_catalog", count: 1 }]);
    vi.useRealTimers();
  });
  it("keeps account recommendations identical with a valid cache and indexed fallback", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const price = (id: string, account: string, name: string) => ({ _id: id, _creationTime: id === "own" ? 1 : 2, account_id: account, item_id: id + "-item", item_name_canonical: name, daily_price_min: 40, daily_price_max: 40, is_bundle: false, marketing_only: false, created_at: 1 });
    const prices = [price("own", "account", "Camera"), price("other", "other-account", "Lens")];
    const base = { accounts: [{ _id: "account", slug: "leo" }, { _id: "other-account", slug: "other" }], pricing_catalog: prices };
    const uncached = database(base);
    const data = packCacheValue(prices);
    const cached = database({ ...base,
      pricing_input_cache_state: [{ _id: "state", key: "all:v1", revision: 1, ready_revision: 1, enabled: true }],
      pricing_input_cache_blobs: [{ _id: "blob", key: "all:v1", revision: 1, version: 1, data, packed_sha256: await cacheByteDigest(data) }],
    });
    const fallbackResult = await computeLivePriceRecommendations(uncached.ctx as never, "leo");
    const cachedResult = await computeLivePriceRecommendations(cached.ctx as never, "leo");
    expect(fallbackResult).toEqual(cachedResult);
    expect(fallbackResult.map(row => row.pricingRowId)).toEqual(["own"]);
    expect((await computeLivePriceRecommendations(database(base).ctx as never, null)).map(row => row.pricingRowId).sort()).toEqual(["other", "own"]);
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
