import { describe, expect, it, vi } from "vitest";
import { getOutOfStockItems } from "./items";
import { computeLiveOutOfStockItems } from "./lib/oos_live";
import { computeLivePriceRecommendations } from "./lib/price_recommendations_live";
import { cacheByteDigest, packCacheValue } from "./lib/lossless_cache_codec";

function database(seed: Record<string, any[]> = {}, options: { legacyPriceRange?: boolean; reservationReadLimit?: number; failStatus?: string } = {}) {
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
      let activeIndex = "";
      const rows = () => (tables[table] ?? []).filter((row) => filters.every((test) => test(row)));
      const query: any = {
        withIndex(name: string, build?: (range: any) => void) {
          indexes.push(`${table}:${name}`);
          activeIndex = name;
          const range = {
            eq(key: string, value: unknown) {
              if (table === "reservations" && activeIndex === "by_status_start_date" && key === "status") {
                if (value === options.failStatus) throw Error("injected status index failure");
                if (options.legacyPriceRange) { if (value !== "confirmed") filters.push(() => false); return range; }
              }
              filters.push((row) => row[key] === value); return range;
            },
            gte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] >= value); return range; },
            lte(key: string, value: any) { filters.push((row) => row[key] !== undefined && row[key] <= value); return range; },
          };
          build?.(range);
          return query;
        },
        async collect() {
          reads.push(table); const selected = rows(); returned.push({ table, count: selected.length });
          if (table === "reservations" && options.reservationReadLimit !== undefined &&
              returned.filter(r => r.table === "reservations").reduce((n, r) => n + r.count, 0) > options.reservationReadLimit)
            throw Error("reservation read budget exceeded");
          return structuredClone(selected);
        },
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
  it("reuses item lookup reads within a query without mixing account or rate decisions", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const price = (id: string, account: string, item: string, rate: number) => ({
      _id: id, _creationTime: 1, account_id: account, item_id: item, item_name_canonical: item,
      daily_price_min: rate, daily_price_max: rate, is_bundle: false, marketing_only: false, created_at: 1,
    });
    const f = database({
      accounts: [{ _id: "account-a", slug: "leo" }, { _id: "account-b", slug: "daniel" }],
      pricing_catalog: [
        price("shared-a", "account-a", "shared", 40), price("shared-b", "account-b", "shared", 40),
        price("shared-b-other-rate", "account-b", "shared", 55), price("missing-a", "account-a", "missing", 40),
        price("missing-b", "account-b", "missing", 40), price("ambiguous-a", "account-a", "ambiguous", 40),
        price("ambiguous-b", "account-b", "ambiguous", 40),
      ],
      hygglo_product_index: [
        { _id: "shared-map", item_id: "shared", account_slug: "leo", product_id: 1 },
        { _id: "a-map-1", item_id: "ambiguous", account_slug: "leo", product_id: 2 },
        { _id: "a-map-2", item_id: "ambiguous", account_slug: "leo", product_id: 3 },
        { _id: "b-map", item_id: "ambiguous", account_slug: "daniel", product_id: 4 },
      ],
      hygglo_products: [{ _id: "b-pinned", masterItemId: "shared", accountSlug: "daniel", isPublished: true, stockIdentityOverride: { itemId: "shared" }, prices: [{ pricePerDay: 40 }] }],
    });
    const rows = await computeLivePriceRecommendations(f.ctx as never, null);
    expect(Object.fromEntries(rows.map(row => [row.pricingRowId, row.listingTargetStatus]))).toEqual({
      "shared-a": "ready", "shared-b": "ready", "shared-b-other-rate": "unmapped",
      "missing-a": "unmapped", "missing-b": "unmapped", "ambiguous-a": "ambiguous", "ambiguous-b": "ready",
    });
    expect(f.reads.filter(table => table === "hygglo_product_index")).toHaveLength(3);
    expect(f.reads.filter(table => table === "listing_resolution_override")).toHaveLength(3);
    expect(f.reads.filter(table => table === "hygglo_products")).toHaveLength(2);
    // A separate invocation must observe newer mapping state, not reuse an old result.
    f.tables.hygglo_product_index.splice(f.tables.hygglo_product_index.findIndex(row => row._id === "b-map"), 1);
    const second = await computeLivePriceRecommendations(f.ctx as never, null);
    expect(second.find(row => row.pricingRowId === "ambiguous-b")?.listingTargetStatus).toBe("unmapped");
    expect(f.reads.filter(table => table === "hygglo_product_index")).toHaveLength(6);
    vi.useRealTimers();
  });
  it("preserves overflow and missing-item semantics with repeated items", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const price = (id: string, account: string, item?: string) => ({
      _id: id, _creationTime: 1, account_id: account, item_id: item, item_name_canonical: id,
      daily_price_min: 40, daily_price_max: 40, is_bundle: false, marketing_only: false, created_at: 1,
    });
    const f = database({
      accounts: [{ _id: "account-a", slug: "leo" }, { _id: "account-b", slug: "daniel" }],
      pricing_catalog: [price("over-a", "account-a", "over"), price("over-b", "account-b", "over"), price("no-item", "account-a")],
      hygglo_product_index: Array.from({ length: 101 }, (_, i) => ({ _id: `mapping-${i}`, item_id: "over", account_slug: "leo", product_id: i })),
    });
    const rows = await computeLivePriceRecommendations(f.ctx as never, null);
    expect(Object.fromEntries(rows.map(row => [row.pricingRowId, row.listingTargetStatus]))).toEqual({
      "over-a": "ambiguous", "over-b": "ambiguous", "no-item": "unmapped",
    });
    expect(f.reads.filter(table => table === "hygglo_product_index")).toHaveLength(1);
    expect(f.reads.filter(table => table === "listing_resolution_override")).toHaveLength(1);
    expect(f.reads.filter(table => table === "hygglo_products")).toHaveLength(0);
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

describe("aggregate price status-index feasibility (test only)", () => {
  it("keeps full reducer results across status-group reorderings and tied creation times", async () => {
    const { computePriceRecommendations } = await import("./lib/price_reco_compute");
    const now = Date.parse("2026-06-15T12:00:00Z");
    const accounts = new Map([["account-a", "a"], ["account-b", "b"]]);
    const pricing = ["a", "b"].flatMap((slug, index) => ["Camera", "Lens"].map((name, n) => ({
      _id: `p-${slug}-${n}`, account_id: `account-${slug}`, item_id: `item-${name}`, item_name_canonical: name,
      daily_price_min: 100 + index * 10, is_bundle: false, marketing_only: false, created_at: 1,
    })));
    const statuses: any[] = ["confirmed", "completed", "active", "cancelled", "declined", null, undefined, "unexpected"];
    const reservations = statuses.flatMap((status, i) => ["a", "b"].map((slug, n) => ({
      _id: `r-${i}-${n}`, _creationTime: 123, account_slug: slug, status,
      start_date: "2026-06-01", resolved_items: [{ item_id: "item-Camera", item_name_canonical: "Camera", qty: 1 }],
    })));
    reservations.push({ _id: "future", _creationTime: 123, account_slug: "a", status: "confirmed", start_date: "2026-06-16", resolved_items: [{ item_id: "item-Camera", item_name_canonical: "Camera", qty: 1 }] });
    reservations.push({ _id: "old", _creationTime: 123, account_slug: "b", status: "active", start_date: "2026-05-01", resolved_items: [{ item_id: "item-Camera", item_name_canonical: "Camera", qty: 1 }] });
    const eligible = reservations.filter(r => ["confirmed", "completed", "active"].includes(r.status));
    for (const scope of [null, "a", "b"]) {
      const baseline = computePriceRecommendations({ reservations, pricing, accountSlugById: accounts } as any, scope, now);
      expect(baseline.length).toBeGreaterThan(0);
      for (let shift = 0; shift < eligible.length; shift++) {
        const shuffled = [...eligible.slice(shift), ...eligible.slice(0, shift)].reverse();
        expect(computePriceRecommendations({ reservations: shuffled, pricing, accountSlugById: accounts } as any, scope, now)).toEqual(baseline);
      }
    }
  });
});

describe("aggregate live price status indexes", () => {
  it("matches the complete legacy result under tied timestamps, duplicates and multiple accounts", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    try {
      const accounts = [{ _id: "account-a", slug: "a" }, { _id: "account-b", slug: "b" }];
      const pricing = accounts.flatMap(a => ["Camera", "Lens"].map((name, n) => ({
        _id: `${a.slug}-p-${n}`, account_id: a._id, item_id: `item-${name}`, item_name_canonical: name,
        daily_price_min: n ? 29.99 : 99.99, daily_price_max: 120, is_bundle: false, marketing_only: false, created_at: 1,
      })));
      const statuses: any[] = ["active", "cancelled", null, "confirmed", undefined, "completed", "declined", "unexpected"];
      const reservations = statuses.flatMap((status, i) => accounts.map(a => ({
        _id: `${a.slug}-r-${i}`, _creationTime: 123, status, account_slug: a.slug, start_date: "2026-06-01",
        resolved_items: [{ item_id: "item-Camera", item_name_canonical: "Camera", qty: 1 }, { item_id: "item-Camera", item_name_canonical: "Camera", qty: 1 }],
      })));
      for (let shift = 0; shift < statuses.length; shift++) {
        const shuffled = [...reservations.slice(shift), ...reservations.slice(0, shift)].reverse();
        const seed = { accounts, pricing_catalog: pricing, reservations: shuffled };
        const legacy = database(seed, { legacyPriceRange: true });
        const next = database(seed);
        expect(await computeLivePriceRecommendations(next.ctx as never, null)).toEqual(await computeLivePriceRecommendations(legacy.ctx as never, null));
        expect(next.returned.filter(r => r.table === "reservations").reduce((n, r) => n + r.count, 0)).toBe(6);
        expect(legacy.returned.filter(r => r.table === "reservations").reduce((n, r) => n + r.count, 0)).toBe(16);
        expect(next.indexes.filter(x => x === "reservations:by_status_start_date")).toHaveLength(3);
      }
    } finally { vi.useRealTimers(); }
  });
  it("respects a read budget when excluded statuses dominate and propagates an index failure", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    try {
      const reservations = Array.from({ length: 300 }, (_, n) => ({ _id: `r${n}`, status: n < 3 ? ["confirmed", "completed", "active"][n] : "cancelled", start_date: "2026-06-01" }));
      const next = database({ reservations }, { reservationReadLimit: 3 });
      const old = database({ reservations }, { legacyPriceRange: true, reservationReadLimit: 3 });
      await expect(computeLivePriceRecommendations(next.ctx as never, null)).resolves.toEqual([]);
      await expect(computeLivePriceRecommendations(old.ctx as never, null)).rejects.toThrow("reservation read budget exceeded");
      const failing = database({ reservations }, { failStatus: "completed" });
      await expect(computeLivePriceRecommendations(failing.ctx as never, null)).rejects.toThrow("injected status index failure");
    } finally { vi.useRealTimers(); }
  });
});
