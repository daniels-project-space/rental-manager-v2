import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
import { upsertProductsBatch } from "./hygglo_products";
import { projectProduct } from "./lib/product_context";
import { unpackCacheValue } from "./lib/lossless_cache_codec";

function fixture() {
  const tables: Record<string, any[]> = {
    hygglo_products: [], hygglo_product_context: [], catalogue_cache_state: [], catalogue_cache_blobs: [],
    product_read_gate: [{ _id: "gate", key: "full:v1", version: 1, enabled: false, ready: false }],
    product_read_records: [], product_read_progress: [], stock_input_cache_state: [],
  };
  let serial = 0;
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      const q: any = {
        withIndex(_name: string, build?: (range: any) => void) {
          const range = { eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; } };
          build?.(range);
          return q;
        },
        async collect() { return tables[table].filter((row) => filters.every((test) => test(row))); },
        async first() { return (await q.collect())[0] ?? null; },
        async unique() {
          const rows = await q.collect();
          if (rows.length > 1) throw Error("duplicate");
          return rows[0] ?? null;
        },
        async take(n: number) { return (await q.collect()).slice(0, n); },
      };
      return q;
    },
    async get(id: string) { return Object.values(tables).flat().find((row) => row._id === id) ?? null; },
    async insert(table: string, value: any) {
      const row = { ...structuredClone(value), _id: `${table}:${++serial}`, _creationTime: serial };
      tables[table].push(row);
      return row._id;
    },
    async patch(id: string, value: any) {
      const row = Object.values(tables).flat().find((item) => item._id === id);
      for (const [key, field] of Object.entries(value)) {
        if (field === undefined) delete row[key];
        else row[key] = structuredClone(field);
      }
    },
    async delete(id: string) {
      for (const rows of Object.values(tables)) {
        const index = rows.findIndex((row) => row._id === id);
        if (index >= 0) rows.splice(index, 1);
      }
    },
  };
  return { ctx: { db, scheduler: { runAfter: vi.fn() } } as any, tables };
}

const product = {
  accountSlug: "dbcinema", productId: 41, name: "FX3 kit", description: "Body and cage",
  isPublished: true, isMarketingOnly: false, valuation: 100, minimumRentalDays: 1,
  prices: [{ days: 1, pricePerDay: 80 }], images: [{ thumbnailUrl: "/t", fullSizeUrl: "/f" }],
  publicUrl: "https://example.invalid/fx3",
};

afterEach(() => { vi.useRealTimers(); });

describe("catalog sync no-op", () => {
  it("advances the sync clock without invalidating the catalogue on an unchanged payload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const f = fixture();
    const run = () => (upsertProductsBatch as any)._handler(f.ctx, { products: [product] });
    expect(await run()).toMatchObject({ inserted: 1, updated: 0 });
    const revision = f.tables.catalogue_cache_state[0].revision;
    const before = structuredClone(f.tables.hygglo_product_context[0]);
    vi.setSystemTime(2_000);
    expect(await run()).toMatchObject({ inserted: 0, updated: 1 });
    expect(f.tables.catalogue_cache_state[0].revision).toBe(revision);
    expect(f.tables.hygglo_products[0].lastSyncedAt).toBe(2_000);
    expect(f.tables.hygglo_products[0].descriptionSyncedAt).toBe(2_000);
    const context = f.tables.hygglo_product_context[0];
    expect(context.source_last_synced_at).toBe(2_000);
    const { source_last_synced_at: _ignored, ...rest } = context;
    const { source_last_synced_at: _beforeStamp, ...beforeRest } = before;
    expect(rest).toEqual(beforeRest);
    expect(context).toEqual({ ...projectProduct(f.tables.hygglo_products[0]), _id: context._id, _creationTime: context._creationTime });
    const decoded = unpackCacheValue(f.tables.product_read_records[0].data) as { lastSyncedAt: number; descriptionSyncedAt: number };
    expect(decoded.lastSyncedAt).toBe(2_000);
    expect(decoded.descriptionSyncedAt).toBe(2_000);
  });
});
