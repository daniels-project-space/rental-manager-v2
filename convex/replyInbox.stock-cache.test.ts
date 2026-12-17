import { afterEach, describe, expect, it, vi } from "vitest";
import { __service_getReplyQueue, getPendingReviewAvailability } from "./replyInbox";
import { refreshAll } from "./mv/reply_queue";
import { STOCK_INPUT_KEY, captureStockInputs, stockStaticTables, withSourceStockInputs } from "./lib/stock_input_cache";
import { cacheByteDigest, cacheValueDigest, packCacheValue } from "./lib/lossless_cache_codec";
import { sharedStockImplementation } from "./lib/shared_stock_version";
import { getFunctionName } from "convex/server";

function database() {
  const tables: Record<string, any[]> = Object.fromEntries([...stockStaticTables, "reservations", "conversations", "hygglo_messages", "settings", "accounts", "account_profiles", "account_hub_projection", "mv_reply_queue", "mv_widgets", "stock_input_cache_state", "stock_input_cache_blobs", "storefront_checkout_stock", "dbcinema_shared_stock_claims", "hygglo_products", "hygglo_product_context", "online_listings", "listing_short_names", "renter_bot_lab_bookings", "renter_bot_lab_orders", "reservation_read_gate"].map((key) => [key, []]));
  const now = Date.parse("2026-06-15T12:00:00Z");
  tables.items.push({ _id: "item", _creationTime: 1, name_canonical: "Camera", status: "active", is_marketing_only: false, qty: 2, aliases: [] });
  tables.accounts.push({ _id: "account", _creationTime: 1, slug: "leo" });
  tables.settings.push({ _id: "settings", _creationTime: 1, availability_include_pending: false, draft_epoch: 1 });
  tables.reservations.push({
    _id: "booking", _creationTime: 2, status: "confirmed", account_slug: "leo", hygglo_order_id: "thread-1",
    start_date: "2026-06-20", end_date: "2026-06-21", order_step: "PAID", is_obsolete: false,
    hygglo_items: [{ name: "Camera", qty: 1, product_id: 7 }],
    resolved_items: [{ item_id: "item", item_name_canonical: "Camera", qty: 1 }],
    created_at: now,
  });
  tables.conversations.push({
    _id: "conversation", _creationTime: 3, thread_id: "thread-1", account_slug: "leo", last_sender: "renter",
    last_msg_at: now, last_renter_msg_at: now,
  });
  tables.hygglo_messages.push({ _id: "message", _creationTime: 4, thread_id: "thread-1", message_id: "m1", sender: "renter", body_text: "Is the camera free?", sent_at: now });
  const reads: string[] = [];
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      let direction = "asc";
      const rows = () => (tables[table] ?? []).filter((row) => filters.every((test) => test(row))).sort((a, b) => direction === "desc" ? b._creationTime - a._creationTime : a._creationTime - b._creationTime);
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
        order(next: string) { direction = next; return query; },
        async collect() { reads.push(table); return structuredClone(rows()); },
        async take(count: number) { return (await query.collect()).slice(0, count); },
        async first() { const [row] = await query.take(1); return row ?? null; },
        async unique() { const found = await query.take(2); if (found.length > 1) throw Error("Duplicate"); return found[0] ?? null; },
      };
      return query;
    },
    normalizeId(table: string, id: string) { return (tables[table] ?? []).some((row) => row._id === id) ? id : null; },
    async get(id: string) { return structuredClone(Object.values(tables).flat().find((row) => row._id === id) ?? null); },
  };
  return { tables, db, reads };
}
async function publishStock(tables: Record<string, any[]>, db: any) {
  const inputs = await captureStockInputs({ db } as never);
  const data = packCacheValue(inputs);
  tables.stock_input_cache_state.push({ _id: "state", _creationTime: 1, key: STOCK_INPUT_KEY, implementation: await sharedStockImplementation(), revision: 1, ready_revision: 1, enabled: true, queued: false, job_token: 0, attempts: 0, updated_at: 1 });
  tables.stock_input_cache_blobs.push({ _id: "blob", _creationTime: 1, key: STOCK_INPUT_KEY, version: 1, revision: 1, data, sha256: await cacheValueDigest(inputs), packed_sha256: await cacheByteDigest(data) });
}
const queue = (ctx: { db: unknown }, stockCache: boolean) => (__service_getReplyQueue as any)._handler(ctx, {
  limit: 60, withinDays: 5, messagesWithinDays: 30, includeFinished: false, includeMessages: true, includePending: false, _bypassMv: true, _stockCache: stockCache,
});
const stable = (value: any): any => {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "checked_at").sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
};

afterEach(() => { vi.useRealTimers(); });

describe("reply availability stock snapshot", () => {
  it("builds the same reply tiles from the stock snapshot and skips the source inventory read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const live = database();
    const cached = database();
    await publishStock(cached.tables, cached.db);
    const source = await withSourceStockInputs(live as never, () => queue(live, false));
    cached.reads.length = 0;
    const snapshot = await queue(cached, true);
    expect(stable(snapshot)).toEqual(stable(source));
    expect(snapshot.length).toBeGreaterThan(0);
    expect(snapshot[0].availability.status).toBe((source as any[])[0].availability.status);
    expect(cached.reads).not.toContain("items");
    expect(cached.reads).toContain("stock_input_cache_blobs");
  });

  it("returns the same pending-review availability from the stock snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    const live = database();
    const cached = database();
    await publishStock(cached.tables, cached.db);
    const args = { thread_ids: ["thread-1", "missing"] };
    const source = await withSourceStockInputs(live as never, () => (getPendingReviewAvailability as any)._handler(live, args));
    cached.reads.length = 0;
    const snapshot = await (getPendingReviewAvailability as any)._handler(cached, args);
    expect(stable(snapshot)).toEqual(stable(source));
    expect(snapshot[0].availability).not.toBeNull();
    expect(cached.reads).not.toContain("items");
  });

  it("asks the reply rebuild to use that snapshot", async () => {
    const calls: any[] = [];
    const ctx = {
      runQuery: async (ref: unknown, args: any) => {
        const name = getFunctionName(ref as never);
        if (name.endsWith(":currentIncludePending")) return false;
        if (name.endsWith(":partitionAccounts")) return ["leo"];
        if (name.endsWith(":get")) return null;
        if (name.endsWith(":dirtySince")) return false;
        if (name.endsWith(":__service_getReplyQueue")) { calls.push(args); return []; }
        throw Error(name);
      },
      runMutation: async () => undefined,
    };
    await refreshAll(ctx, true);
    expect(calls[0]._stockCache).toBe(true);
    expect(calls[0]._bypassMv).toBe(true);
  });
});
