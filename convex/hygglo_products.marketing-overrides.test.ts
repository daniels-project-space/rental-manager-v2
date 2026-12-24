import { describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CATALOGUE_KEY } from "./lib/catalogue_read_cache";
import { projectProduct } from "./lib/product_context";
import { PRODUCT_READ_KEY, decodeProductRead } from "./lib/product_read_model";
import { STOCK_INPUT_KEY } from "./lib/stock_input_cache";
import { __saveMarketingOverrides, __saveStorefrontMarketing, __startOwnerMarketingBatch, __claimOwnerMarketingBatch, __prepareOwnerMarketingChunk, __finishOwnerMarketingChunk, __failOwnerMarketingChunk, __expireOwnerMarketingBatch, __deliverOwnerMarketingBatch, __pushOwnerMarketingChunk, __ownerMarketingBatch, __retryOwnerMarketingBatch, ownerMarketingBatchStatus, outstandingOwnerMarketingBatches, acknowledgeOwnerMarketingReview, retryOwnerMarketingBatch, startOwnerMarketingBatch, adminMarketingListings, adminSaveMarketingTags } from "./hygglo_products";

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
    owner_marketing_batches: [],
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
        order(_direction: string) { return q; },
        async paginate({ cursor, numItems }: { cursor: string | null; numItems: number }) {
          const offset = cursor ? Number(cursor) : 0;
          const found = rows();
          return { page: structuredClone(found.slice(offset, offset + numItems)), isDone: offset + numItems >= found.length, continueCursor: String(offset + numItems) };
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
    start: (args: unknown) => (__startOwnerMarketingBatch as any)._handler(ctx, args),
    saveStorefront: (args: unknown) => (__saveStorefrontMarketing as any)._handler(ctx, args),
  };
}

function exportedArgs(fn: unknown) {
  return JSON.parse((fn as { exportArgs: () => string }).exportArgs());
}

describe("Hygglo marketing-only overrides", () => {
  it("persists a recoverable 51-listing owner batch and replays it without a second save", async () => {
    const products = Array.from({ length: 51 }, (_, index) => listing("dbcinema", index + 1));
    const f = fixture(products);
    const changes = products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 }));
    const args = { requestId, changes };
    const first = await f.start(args);
    expect(typeof first).toBe("string");
    expect(f.tables.owner_marketing_batches).toHaveLength(1);
    expect(f.scheduled).toHaveLength(1);
    const timestamps = f.tables.hygglo_products.map(product => product.marketingOnlyUpdatedAt);
    const replay = await f.start(args);
    expect(replay).toEqual(first);
    expect(f.tables.hygglo_products.map(product => product.marketingOnlyUpdatedAt)).toEqual(timestamps);
    expect(f.scheduled).toHaveLength(1);
    await expect(f.start({ ...args, changes: [{ ...changes[0], marketingOnly: true }] })).rejects.toThrow(/request identifier/i);
  });
  it("leases 50-item deliveries, fences stale completions and finishes the remaining item", async () => {
    vi.useFakeTimers();
    try {
    const products = Array.from({ length: 51 }, (_, index) => listing("dbcinema", index + 1));
    const f = fixture(products);
    const changes = products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 }));
    await f.start({ requestId, changes });
    const batchId = f.tables.owner_marketing_batches[0]._id;
    const claim = (args: unknown) => (__claimOwnerMarketingBatch as any)._handler(f.ctx, args);
    const prepare = (args: unknown) => (__prepareOwnerMarketingChunk as any)._handler(f.ctx, args);
    const finish = (args: unknown) => (__finishOwnerMarketingChunk as any)._handler(f.ctx, args);
    const first = await claim({ batchId });
    expect((await prepare({ batchId, generation: first.generation })).changes).toHaveLength(50);
    expect(await claim({ batchId })).toBeNull();
    expect(await finish({ batchId, generation: first.generation + 1 })).toBe(false);
    expect(f.tables.owner_marketing_batches[0].cursor).toBe(0);
    expect(await finish({ batchId, generation: first.generation })).toBe(true);
    vi.advanceTimersByTime(1_000);
    const second = await claim({ batchId });
    expect((await prepare({ batchId, generation: second.generation })).changes).toHaveLength(1);
    expect(await finish({ batchId, generation: second.generation })).toBe(true);
    expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "synced", cursor: 51 });
    expect(await claim({ batchId })).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it("retries an uncertain delivery after its lease and ignores a late completion", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([listing("dbcinema", 10)]);
      await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
      const batchId = f.tables.owner_marketing_batches[0]._id;
      const claim = (args: unknown) => (__claimOwnerMarketingBatch as any)._handler(f.ctx, args);
      const finish = (args: unknown) => (__finishOwnerMarketingChunk as any)._handler(f.ctx, args);
      const fail = (args: unknown) => (__failOwnerMarketingChunk as any)._handler(f.ctx, args);
      const first = await claim({ batchId });
      expect(await fail({ batchId, generation: first.generation, retryable: true })).toBe(true);
      expect(await claim({ batchId })).toBeNull();
      vi.advanceTimersByTime(10_000);
      const retry = await claim({ batchId });
      expect(retry.generation).toBeGreaterThan(first.generation);
      expect(await finish({ batchId, generation: first.generation })).toBe(false);
      await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId, generation: retry.generation });
      expect(await finish({ batchId, generation: retry.generation })).toBe(true);
      expect(f.tables.owner_marketing_batches[0].status).toBe("synced");
    } finally { vi.useRealTimers(); }
  });
  it("recovers an abandoned claim and fences its late response", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([listing("dbcinema", 10)]);
      await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
      const batchId = f.tables.owner_marketing_batches[0]._id;
      const claim = (args: unknown) => (__claimOwnerMarketingBatch as any)._handler(f.ctx, args);
      const finish = (args: unknown) => (__finishOwnerMarketingChunk as any)._handler(f.ctx, args);
      const abandoned = await claim({ batchId });
      vi.advanceTimersByTime(60_000);
      const recovered = await claim({ batchId });
      expect(recovered.generation).toBeGreaterThan(abandoned.generation);
      expect(await finish({ batchId, generation: abandoned.generation })).toBe(false);
      await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId, generation: recovered.generation });
      expect(await finish({ batchId, generation: recovered.generation })).toBe(true);
      expect(f.tables.owner_marketing_batches[0].status).toBe("synced");
    } finally { vi.useRealTimers(); }
  });
  it("stops permanent failures immediately and bounds transient retries", async () => {
    vi.useFakeTimers();
    try {
      for (const retryable of [false, true]) {
        const f = fixture([listing("dbcinema", 10)]);
        await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
        const batchId = f.tables.owner_marketing_batches[0]._id;
        const claim = () => (__claimOwnerMarketingBatch as any)._handler(f.ctx, { batchId });
        const fail = (generation: number) => (__failOwnerMarketingChunk as any)._handler(f.ctx, { batchId, generation, retryable });
        for (let attempt = 0; attempt < (retryable ? 5 : 1); attempt++) {
          const current = await claim();
          expect(current).not.toBeNull();
          await fail(current.generation);
          vi.advanceTimersByTime(60_000);
        }
        expect(f.tables.owner_marketing_batches[0].status).toBe("needs_review");
        expect(await claim()).toBeNull();
      }
    } finally { vi.useRealTimers(); }
  });
  it("expires only resolved receipts and keeps batches requiring review", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture([listing("dbcinema", 10)]);
      await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
      const batch = f.tables.owner_marketing_batches[0];
      batch.status = "needs_review";
      vi.advanceTimersByTime(31 * 86_400_000);
      await (__expireOwnerMarketingBatch as any)._handler(f.ctx, { batchId: batch._id });
      expect(f.tables.owner_marketing_batches).toHaveLength(1);
      batch.status = "synced";
      await (__expireOwnerMarketingBatch as any)._handler(f.ctx, { batchId: batch._id });
      expect(f.tables.owner_marketing_batches).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });
  it("reports a later edit as superseded rather than a fully synced batch", async () => {
    const f = fixture([listing("dbcinema", 10), listing("dbcinema", 11)]);
    await f.save({ accountSlug: "dbcinema", requestId, changes: [10, 11].map(productId => ({ productId, marketingOnly: false, expectedUpdatedAt: 40 })) });
    const batchId = f.tables.owner_marketing_batches[0]._id;
    const claim = await (__claimOwnerMarketingBatch as any)._handler(f.ctx, { batchId });
    await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId, generation: claim.generation });
    f.tables.hygglo_products[0].marketingOnlyUpdatedAt++;
    f.tables.hygglo_products[0].isMarketingOnlyOverride = true;
    expect(await (__finishOwnerMarketingChunk as any)._handler(f.ctx, { batchId, generation: claim.generation })).toBe(true);
    expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "superseded", cursor: 2, supersededCount: 1 });
  });
  it("skips a stale queued value while keeping the newer edit in its own batch", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    const first = await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
    const newerRequestId = "b247b8e4-476d-4c79-927b-13f15823fd1f";
    await f.save({ accountSlug: "dbcinema", requestId: newerRequestId, changes: [{ productId: 10, marketingOnly: true, expectedUpdatedAt: first[0].updatedAt }] });
    const olderId = f.tables.owner_marketing_batches[0]._id, newerId = f.tables.owner_marketing_batches[1]._id;
    const older = await (__claimOwnerMarketingBatch as any)._handler(f.ctx, { batchId: olderId });
    expect((await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId: olderId, generation: older.generation })).changes).toEqual([]);
    await (__finishOwnerMarketingChunk as any)._handler(f.ctx, { batchId: olderId, generation: older.generation });
    expect(f.tables.owner_marketing_batches[0].status).toBe("superseded");
    const newer = await (__claimOwnerMarketingBatch as any)._handler(f.ctx, { batchId: newerId });
    expect((await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId: newerId, generation: newer.generation })).changes).toMatchObject([{ productId: 10, marketingOnly: true }]);
  });
  it("does not write any listing when one of the requested versions is stale", async () => {
    const f = fixture([listing("dbcinema", 10), listing("dbcinema", 11)]);
    const before = structuredClone(f.tables.hygglo_products);
    await expect(f.save({ accountSlug: "dbcinema", requestId, changes: [
      { productId: 10, marketingOnly: false, expectedUpdatedAt: 40 },
      { productId: 11, marketingOnly: false, expectedUpdatedAt: 39 },
    ] })).rejects.toThrow(/another session/i);
    expect(f.tables.hygglo_products).toEqual(before);
    expect(f.tables.owner_marketing_batches).toHaveLength(0);
    expect(f.scheduled).toHaveLength(0);
  });
  it("admits 500 distinct changes and rejects 501 before writing", async () => {
    const products = Array.from({ length: 501 }, (_, index) => listing("dbcinema", index + 1));
    const changes = products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 }));
    const f = fixture(products);
    await expect(f.start({ requestId, changes })).rejects.toThrow(/500 distinct/i);
    expect(f.tables.owner_marketing_batches).toHaveLength(0);
    expect(f.tables.hygglo_products.every(product => product.marketingOnlyUpdatedAt === 40)).toBe(true);
    await f.start({ requestId, changes: changes.slice(0, 500) });
    expect(f.tables.owner_marketing_batches[0].changes).toHaveLength(500);
  });
  it("preserves completed groups and stops before overwriting a later concurrent edit", async () => {
    vi.useFakeTimers();
    try {
      const products = Array.from({ length: 51 }, (_, index) => listing("dbcinema", index + 1));
      const f = fixture(products);
      await f.start({ requestId, changes: products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 })) });
      const batch = f.tables.owner_marketing_batches[0];
      const claim = () => (__claimOwnerMarketingBatch as any)._handler(f.ctx, { batchId: batch._id });
      const first = await claim();
      await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId: batch._id, generation: first.generation });
      await (__finishOwnerMarketingChunk as any)._handler(f.ctx, { batchId: batch._id, generation: first.generation });
      f.tables.hygglo_products[50].marketingOnlyUpdatedAt = 41;
      vi.advanceTimersByTime(1_000);
      const second = await claim();
      expect(await (__prepareOwnerMarketingChunk as any)._handler(f.ctx, { batchId: batch._id, generation: second.generation })).toBeNull();
      expect(batch).toMatchObject({ status: "needs_review", errorKind: "conflict", cursor: 50 });
      expect(batch.results).toHaveLength(50);
      expect(f.tables.hygglo_products[50].marketingOnlyUpdatedAt).toBe(41);
      expect(await (__retryOwnerMarketingBatch as any)._handler(f.ctx, { requestId })).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it("replays a lost customer-site response with the same chunk before sending the rest", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DBCINEMA_WEBHOOK_SECRET", "fixture-secret");
    vi.stubEnv("DBCINEMA_MARKETING_SYNC_URL", "https://fixture.convex.site/dbcinema/manager-marketing-tags");
    try {
      const products = Array.from({ length: 51 }, (_, index) => listing("dbcinema", index + 1));
      const f = fixture(products);
      await f.start({ requestId, changes: products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 })) });
      const batchId = f.tables.owner_marketing_batches[0]._id;
      const sent: unknown[][] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
        const changes = JSON.parse(String(init.body)).changes;
        sent.push(structuredClone(changes));
        if (sent.length === 1) throw Error("fixture response lost after remote acceptance");
        return Response.json({ protocolVersion: 1, acknowledged: changes.length, missing: 0, stale: 0 });
      }));
      const handlers: Record<string, unknown> = { __claimOwnerMarketingBatch, __prepareOwnerMarketingChunk, __finishOwnerMarketingChunk, __failOwnerMarketingChunk };
      const ctx = {
        runMutation: async (ref: any, args: unknown) => ((handlers[getFunctionName(ref).split(":").at(-1)!]) as any)._handler(f.ctx, args),
        runAction: async (_ref: unknown, args: unknown) => (__pushOwnerMarketingChunk as any)._handler({}, args),
      };
      const deliver = () => (__deliverOwnerMarketingBatch as any)._handler(ctx, { batchId });
      await deliver();
      expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "pending", cursor: 0 });
      vi.advanceTimersByTime(10_000);
      await deliver();
      vi.advanceTimersByTime(1_000);
      await deliver();
      expect(sent.map(chunk => chunk.length)).toEqual([50, 50, 1]);
      expect(sent[1]).toEqual(sent[0]);
      expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "synced", cursor: 51 });
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it.skipIf(!process.env.RM_DBC_SITE_FIXTURE)("replays the actual DB Cinema HTTP and mutation handlers after a lost response", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DBCINEMA_WEBHOOK_SECRET", "fixture-secret");
    vi.stubEnv("RMV2_WEBHOOK_SECRET", "fixture-secret");
    vi.stubEnv("DBCINEMA_MARKETING_SYNC_URL", "https://fixture.convex.site/dbcinema/manager-marketing-tags");
    try {
      const require = createRequire(import.meta.url);
      const site = require(join(process.env.RM_DBC_SITE_FIXTURE!, "scripts/lib/rentalTestHarness.cjs"));
      const siteHttp = site.load("convex/http.ts").default;
      const siteSync = site.load("convex/sync.ts");
      const receiver = siteHttp.lookup("/dbcinema/manager-marketing-tags", "POST")?.[0];
      expect(receiver).toBeTypeOf("function");
      const siteRows = Array.from({ length: 51 }, (_, index) => site.put("listings", {
        hyggloProductId: index + 1, marketingOnly: true, marketingOnlySource: "rental_manager",
        marketingOnlyMode: "manual", marketingOnlyUpdatedAt: 40,
      }));
      const products = Array.from({ length: 51 }, (_, index) => listing("dbcinema", index + 1));
      const f = fixture(products);
      await f.start({ requestId, changes: products.map(product => ({ productId: product.productId, marketingOnly: false, expectedUpdatedAt: 40 })) });
      const batchId = f.tables.owner_marketing_batches[0]._id;
      const receipts: unknown[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
        const response = await receiver({ runMutation: async (ref: string, args: unknown) => {
          expect(ref).toBe("sync.applyManagerMarketingTags");
          return siteSync.applyManagerMarketingTags.handler({ db: site.db }, args);
        } }, new Request(url, init));
        expect(response.status).toBe(200);
        receipts.push(await response.clone().json());
        if (receipts.length === 1) throw Error("fixture response lost after actual site mutation");
        return response;
      }));
      const handlers: Record<string, unknown> = { __claimOwnerMarketingBatch, __prepareOwnerMarketingChunk, __finishOwnerMarketingChunk, __failOwnerMarketingChunk };
      const ctx = {
        runMutation: async (ref: any, args: unknown) => ((handlers[getFunctionName(ref).split(":").at(-1)!]) as any)._handler(f.ctx, args),
        runAction: async (_ref: unknown, args: unknown) => (__pushOwnerMarketingChunk as any)._handler({}, args),
      };
      const deliver = () => (__deliverOwnerMarketingBatch as any)._handler(ctx, { batchId });
      await deliver();
      expect(siteRows.filter((row: any) => row.marketingOnly === false)).toHaveLength(50);
      expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "pending", cursor: 0 });
      vi.advanceTimersByTime(10_000);
      await deliver();
      vi.advanceTimersByTime(1_000);
      await deliver();
      expect(receipts).toEqual([
        { protocolVersion: 1, acknowledged: 50, missing: 0, stale: 0 },
        { protocolVersion: 1, acknowledged: 50, missing: 0, stale: 0 },
        { protocolVersion: 1, acknowledged: 1, missing: 0, stale: 0 },
      ]);
      expect(siteRows.every((row: any) => row.marketingOnly === false)).toBe(true);
      expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "synced", cursor: 51 });
    } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it("keeps an owner request recoverable when the immediate delivery runner is interrupted", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    const ctx = {
      auth: { getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }) },
      runMutation: async (_ref: unknown, args: unknown) => f.save(args),
      runQuery: async (_ref: unknown, args: unknown) => (__ownerMarketingBatch as any)._handler(f.ctx, args),
      runAction: vi.fn(async () => { throw Error("fixture worker interrupted"); }),
    };
    const args = { requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] };
    const first = await (adminSaveMarketingTags as any)._handler(ctx, args);
    expect(first).toMatchObject({ saved: 1, requestId, storefrontSynced: false });
    expect(f.tables.owner_marketing_batches[0]).toMatchObject({ status: "pending", cursor: 0 });
    const timestamp = f.tables.hygglo_products[0].marketingOnlyUpdatedAt;
    const replay = await (adminSaveMarketingTags as any)._handler(ctx, args);
    expect(replay).toMatchObject({ saved: 1, requestId, storefrontSynced: false });
    expect(f.tables.hygglo_products[0].marketingOnlyUpdatedAt).toBe(timestamp);
    expect(f.tables.owner_marketing_batches).toHaveLength(1);
    expect(f.scheduled).toHaveLength(1);
  });
  it("rejects an anonymous owner save before any mutation or delivery", async () => {
    const runMutation = vi.fn(), runAction = vi.fn();
    const ctx = { auth: { getUserIdentity: async () => null }, runMutation, runAction };
    await expect((adminSaveMarketingTags as any)._handler(ctx, { requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    expect(runMutation).not.toHaveBeenCalled();
    expect(runAction).not.toHaveBeenCalled();
    await expect((startOwnerMarketingBatch as any)._handler(ctx, { requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    expect(runMutation).not.toHaveBeenCalled();
  });
  it("keeps already-open clients compatible when they omit the request identifier", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    const ctx = {
      auth: { getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }) },
      runMutation: async (_ref: unknown, args: unknown) => f.save(args),
      runQuery: async (_ref: unknown, args: unknown) => (__ownerMarketingBatch as any)._handler(f.ctx, args),
      runAction: async () => { throw Error("fixture worker interrupted"); },
    };
    const result = await (adminSaveMarketingTags as any)._handler(ctx, { changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
    expect(result.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(result).toMatchObject({ saved: 1, storefrontSynced: false });
    expect(f.tables.owner_marketing_batches[0].requestId).toBe(result.requestId);
    expect(f.scheduled).toHaveLength(1);
  });
  it("requeues an explicit review retry only once", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
    const batch = f.tables.owner_marketing_batches[0];
    batch.status = "needs_review"; batch.errorKind = "delivery"; batch.attempts = 5;
    expect(await (__retryOwnerMarketingBatch as any)._handler(f.ctx, { requestId })).toBe(true);
    expect(await (__retryOwnerMarketingBatch as any)._handler(f.ctx, { requestId })).toBe(false);
    expect(batch).toMatchObject({ status: "pending", attempts: 0 });
    expect(f.scheduled).toHaveLength(2);
  });
  it("protects batch status and retry behind the owner boundary", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    await f.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
    const unauthorized = { ...f.ctx, auth: { getUserIdentity: async () => null }, runMutation: vi.fn() };
    await expect((ownerMarketingBatchStatus as any)._handler(unauthorized, { requestId })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    await expect((retryOwnerMarketingBatch as any)._handler(unauthorized, { requestId })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    expect(unauthorized.runMutation).not.toHaveBeenCalled();
    await expect((outstandingOwnerMarketingBatches as any)._handler(unauthorized, { status: "pending", paginationOpts: { cursor: null, numItems: 5 } })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    await expect((acknowledgeOwnerMarketingReview as any)._handler(unauthorized, { requestId })).rejects.toThrow(/OWNER_AUTH_REQUIRED/);
    const owner = { ...f.ctx, auth: { getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }) } };
    expect(await (ownerMarketingBatchStatus as any)._handler(owner, { requestId })).toEqual({ requestId, status: "pending", total: 1, saved: 1, processed: 0, superseded: 0, error: null, errorKind: null });
  });
  it("recovers outstanding requests and only acknowledges a terminal review", async () => {
    const f = fixture([listing("dbcinema", 10)]);
    await f.start({ requestId, changes: [{ productId: 10, marketingOnly: false, expectedUpdatedAt: 40 }] });
    const owner = { ...f.ctx, auth: { getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }) } };
    const list = (status: string) => (outstandingOwnerMarketingBatches as any)._handler(owner, { status, paginationOpts: { cursor: null, numItems: 5 } });
    expect(await list("pending")).toMatchObject({ page: [{ requestId, status: "pending", total: 1, saved: 0 }] });
    expect(await (acknowledgeOwnerMarketingReview as any)._handler(owner, { requestId })).toBe(false);
    const batch = f.tables.owner_marketing_batches[0];
    batch.status = "needs_review"; batch.errorKind = "delivery";
    expect(await (acknowledgeOwnerMarketingReview as any)._handler(owner, { requestId })).toBe(false);
    batch.errorKind = "conflict";
    expect(await (acknowledgeOwnerMarketingReview as any)._handler(owner, { requestId })).toBe(true);
    expect((await list("needs_review")).page).toEqual([]);
    expect(batch.changes).toHaveLength(1);
  });
  it("pages through an owner review backlog without hiding older requests", async () => {
    const f = fixture();
    for (let i = 0; i < 13; i++) f.tables.owner_marketing_batches.push({ _id: `batch:${i}`, requestId: `request:${i}`, createdAt: i, status: "needs_review", reviewState: "unreviewed", changes: [], results: [] });
    const owner = { ...f.ctx, auth: { getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }) } };
    const query = (cursor: string | null) => (outstandingOwnerMarketingBatches as any)._handler(owner, { status: "needs_review", paginationOpts: { cursor, numItems: 5 } });
    const first = await query(null), second = await query(first.continueCursor), third = await query(second.continueCursor);
    expect([...first.page, ...second.page, ...third.page]).toHaveLength(13);
    expect(third.isDone).toBe(true);
    await expect((outstandingOwnerMarketingBatches as any)._handler(owner, { status: "needs_review", paginationOpts: { cursor: null, numItems: 21 } })).rejects.toThrow(/20 requests/);
  });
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
    const saved = await dbcinema.save({ accountSlug: "dbcinema", requestId, changes: [{ productId: 10, marketingOnly: null, expectedUpdatedAt: 40 }] });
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
