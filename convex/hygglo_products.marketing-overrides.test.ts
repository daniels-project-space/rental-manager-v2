import { describe, expect, it } from "vitest";
import { CATALOGUE_KEY } from "./lib/catalogue_read_cache";
import { projectProduct } from "./lib/product_context";
import { PRODUCT_READ_KEY, decodeProductRead } from "./lib/product_read_model";
import { STOCK_INPUT_KEY } from "./lib/stock_input_cache";
import { __saveMarketingOverrides, __saveStorefrontMarketing, adminMarketingListings, adminSaveMarketingTags } from "./hygglo_products";

const requestId = "78b1f7e0-6e74-4a2c-b463-6ec0110a76df";

function listing(account: string, productId: number, extra: Record<string, unknown> = {}) {
  return {
    _id: `${account}-${productId}`, _creationTime: 1, accountSlug: account, productId,
    name: account === "diogo" && productId === 1173859 ? "Sony 16-35mm f/2.8 GM" : `${account} listing ${productId}`,
    isMarketingOnly: false, isMarketingOnlyOverride: true, marketingOnlyUpdatedAt: 40, lastSyncedAt: 40,
    masterItemId: "lens", images: [{ fullSizeUrl: "/lens" }], ...extra,
  };
}

function withoutEmpty(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));
}

function fixture(products = [listing("diogo", 1173859), listing("leo", 880001, { isMarketingOnly: true })]) {
  const tables: Record<string, any[]> = {
    hygglo_products: structuredClone(products),
    hygglo_product_context: products.map(product => ({ ...withoutEmpty(projectProduct(product as any)), _id: `mirror:${product._id}`, _creationTime: product._creationTime })),
    product_read_gate: [{ _id: "gate", key: PRODUCT_READ_KEY, ready: true, enabled: true, accounts: ["dbcinema", "diogo", "leo"].map(accountSlug => ({ accountSlug, count: 0 })) }],
    product_read_progress: [{ _id: "progress", key: PRODUCT_READ_KEY, revision: 1, stage: "prepared" }],
    product_read_records: [],
    catalogue_cache_state: [],
    stock_input_cache_state: [{ _id: "stock", key: STOCK_INPUT_KEY, revision: 7, ready_revision: 7, enabled: true, queued: false, job_token: 0, attempts: 0, updated_at: 1 }],
    mv_reply_queue: ["all", "all:pending", "dbcinema", "diogo", "leo"].map(account => ({ _id: `cache:${account}`, account })),
    storefront_marketing_requests: [],
  };
  const scheduled: unknown[] = [];
  let serial = 100;
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      const rows = () => (tables[table] ?? []).filter(row => filters.every(test => test(row)));
      const q = {
        withIndex(_name: string, build: (range: any) => void) {
          const range = { eq(key: string, value: unknown) { filters.push(row => row[key] === value); return range; } };
          build(range);
          return q;
        },
        async collect() { return structuredClone(rows()); },
        async take(count: number) { return structuredClone(rows().slice(0, count)); },
        async first() { return structuredClone(rows()[0] ?? null); },
        async unique() { const found = rows(); if (found.length > 1) throw Error("Duplicate fixture key"); return structuredClone(found[0] ?? null); },
      };
      return q;
    },
    async get(id: string) {
      const row = Object.values(tables).flat().find(row => row._id === id);
      return row ? structuredClone(row) : null;
    },
    async insert(table: string, value: Record<string, unknown>) {
      const id = `${table}:${++serial}`;
      (tables[table] ??= []).push({ ...structuredClone(withoutEmpty(value)), _id: id, _creationTime: serial });
      return id;
    },
    async patch(id: string, value: Record<string, unknown>) {
      const row = Object.values(tables).flat().find(row => row._id === id);
      if (!row) throw Error("Missing patch source");
      for (const [key, field] of Object.entries(value)) {
        if (field === undefined) delete row[key];
        else row[key] = structuredClone(field);
      }
    },
    async replace(id: string, value: Record<string, unknown>) {
      const row = Object.values(tables).flat().find(row => row._id === id);
      if (!row) throw Error("Missing replace source");
      for (const key of Object.keys(row)) if (!key.startsWith("_")) delete row[key];
      Object.assign(row, structuredClone(value));
    },
    async delete(id: string) {
      for (const rows of Object.values(tables)) {
        const index = rows.findIndex(row => row._id === id);
        if (index >= 0) rows.splice(index, 1);
      }
    },
  };
  const ctx = { db, scheduler: { async runAfter(...args: unknown[]) { scheduled.push(args); return "job"; } } };
  return {
    tables, scheduled, ctx,
    save: (args: unknown) => (__saveMarketingOverrides as any)._handler(ctx, args),
    saveStorefront: (args: unknown) => (__saveStorefrontMarketing as any)._handler(ctx, args),
  };
}

function exportedArgs(fn: unknown) {
  return JSON.parse((fn as { exportArgs: () => string }).exportArgs());
}

describe("Hygglo marketing-only overrides", () => {
  it("accepts dbcinema, diogo and leo on the internal mutation only", () => {
    const field = (fn: unknown, name: string) => exportedArgs(fn).value[name].fieldType;
    expect(field(__saveMarketingOverrides, "accountSlug")).toEqual({
      type: "union",
      value: ["dbcinema", "diogo", "leo"].map(value => ({ type: "literal", value })),
    });
    expect(field(adminMarketingListings, "accountSlug")).toEqual({ type: "literal", value: "dbcinema" });
    expect(exportedArgs(adminSaveMarketingTags).value).not.toHaveProperty("accountSlug");
  });

  it.each([
    ["diogo", 1173859, false],
    ["leo", 880001, true],
  ] as const)("updates and clears a %s override without touching the other account", async (account, productId, automatic) => {
    const f = fixture();
    const otherAccount = account === "diogo" ? "leo" : "diogo";
    const cleared = await f.save({ accountSlug: account, changes: [{ productId, marketingOnly: null, expectedUpdatedAt: 40 }] });
    const row = () => f.tables.hygglo_products.find(product => product.accountSlug === account && product.productId === productId);
    const mirror = () => f.tables.hygglo_product_context.find(product => product.account_slug === account && product.product_id === productId);
    expect(cleared).toEqual([{ productId, marketingOnly: automatic, mode: "automatic", updatedAt: expect.any(Number) }]);
    expect(row()).not.toHaveProperty("isMarketingOnlyOverride");
    expect(row().marketingOnlyUpdatedAt).toBe(cleared[0].updatedAt);
    expect(row().isMarketingOnly).toBe(automatic);
    expect(mirror()).not.toHaveProperty("is_marketing_only_override");
    expect(mirror().is_marketing_only).toBe(automatic);
    expect(await decodeProductRead(f.tables.product_read_records.find(record => record.source_id === row()._id))).toEqual(row());
    expect(f.tables.product_read_gate[0].accounts.find((entry: any) => entry.accountSlug === account).count).toBe(1);
    expect(f.tables.product_read_progress[0].revision).toBe(2);
    expect(f.tables.mv_reply_queue.map(cache => cache.account).sort()).toEqual(["dbcinema", "diogo", "leo"]);
    expect(f.tables.stock_input_cache_state[0].revision).toBe(7);
    expect(f.tables.catalogue_cache_state).toEqual([]);
    expect(f.scheduled).toEqual([]);
    expect(f.tables.hygglo_products.find(product => product.accountSlug === otherAccount).isMarketingOnlyOverride).toBe(true);

    const manual = await f.save({ accountSlug: account, changes: [{ productId, marketingOnly: !automatic, expectedUpdatedAt: cleared[0].updatedAt }] });
    expect(manual[0]).toMatchObject({ productId, marketingOnly: !automatic, mode: "manual" });
    expect(row().isMarketingOnlyOverride).toBe(!automatic);
    expect(mirror().is_marketing_only_override).toBe(!automatic);
    expect(await decodeProductRead(f.tables.product_read_records.find(record => record.source_id === row()._id))).toEqual(row());
    await expect(f.save({ accountSlug: account, changes: [{ productId, marketingOnly: null, expectedUpdatedAt: 40 }] })).rejects.toThrow("another session");
    expect(row().isMarketingOnlyOverride).toBe(!automatic);
    expect(f.tables.hygglo_products.find(product => product.accountSlug === otherAccount).marketingOnlyUpdatedAt).toBe(40);
  });

  it("still invalidates the DB Cinema catalogue cache and refuses every other account", async () => {
    const dbcinema = fixture([listing("dbcinema", 10), listing("vertus", 10, { accountSlug: "vertus" })]);
    const saved = await dbcinema.save({ accountSlug: "dbcinema", changes: [{ productId: 10, marketingOnly: null, expectedUpdatedAt: 40 }] });
    expect(saved[0]).toMatchObject({ productId: 10, marketingOnly: false, mode: "automatic" });
    expect(dbcinema.tables.catalogue_cache_state[0]).toMatchObject({ key: CATALOGUE_KEY, revision: 1, enabled: false });
    expect(dbcinema.tables.hygglo_products.find(product => product.accountSlug === "vertus").isMarketingOnlyOverride).toBe(true);
    const queues = dbcinema.tables.mv_reply_queue.map(cache => cache.account);
    await expect(dbcinema.save({ accountSlug: "vertus", changes: [{ productId: 10, marketingOnly: null, expectedUpdatedAt: 40 }] })).rejects.toThrow("Hygglo account");
    expect(dbcinema.tables.mv_reply_queue.map(cache => cache.account)).toEqual(queues);
    expect(dbcinema.tables.hygglo_products.find(product => product.accountSlug === "vertus").isMarketingOnlyOverride).toBe(true);
  });

  it("keeps the customer-site writer on dbcinema when the same product id exists for diogo", async () => {
    const f = fixture();
    await expect(f.saveStorefront({ requestId, changes: [{ productId: 1173859, marketingOnly: null, expectedUpdatedAt: 40 }] })).rejects.toThrow("no longer in the imported catalogue");
    expect(f.tables.hygglo_products.find(product => product.productId === 1173859).isMarketingOnlyOverride).toBe(true);
    expect(f.tables.storefront_marketing_requests).toEqual([]);
    expect(f.tables.mv_reply_queue).toHaveLength(5);
  });
});
