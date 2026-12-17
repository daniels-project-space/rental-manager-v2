import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { resolveActive as resolveInquiries } from "../inquiry_context";
import { resolveActive as resolveLocations } from "../locations";
import { messageGateRead, messageGateWrite } from "./message_watermark";

function fixture() {
  const tables: Record<string, any[]> = {
    hygglo_messages: [{ _id: "m1", _creationTime: 50, body_text: "hello" }],
    cron_watermarks: [],
  };
  let docs = 0;
  const selected = (table: string, filters: Array<(row: any) => boolean>) =>
    (tables[table] ?? []).filter((row) => filters.every((test) => test(row)));
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      const q: any = {
        withIndex(_name: string, build?: (range: any) => void) {
          const range = { eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; } };
          build?.(range);
          return q;
        },
        order() { return q; },
        async collect() {
          const rows = selected(table, filters);
          docs += rows.length;
          return rows;
        },
        async unique() {
          const rows = selected(table, filters);
          if (rows[0]) docs += 1;
          return rows[0] ?? null;
        },
        async first() {
          const rows = [...selected(table, filters)].sort((a, b) => b._creationTime - a._creationTime);
          if (rows[0]) docs += 1;
          return rows[0] ?? null;
        },
      };
      return q;
    },
    async insert(table: string, value: any) {
      const row = { ...value, _id: `${table}:${tables[table].length + 1}` };
      tables[table].push(row);
      return row._id;
    },
    async patch(id: string, value: any) {
      for (const rows of Object.values(tables)) {
        const row = rows.find((item) => item._id === id);
        if (row) Object.assign(row, value);
      }
    },
  };
  return { db, docs: () => docs, reset() { docs = 0; } };
}

describe("thread cron watermark", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("reads at most two documents on the second run when no message arrived", async () => {
    const f = fixture();
    const ctx = { db: f.db } as any;
    expect((await messageGateRead(ctx, "locations.resolveActive")).changed).toBe(true);
    await messageGateWrite(ctx, "locations.resolveActive", 50);
    f.reset();
    const second = await messageGateRead(ctx, "locations.resolveActive");
    expect(second).toEqual({ changed: false, at: 50 });
    expect(f.docs()).toBeLessThanOrEqual(2);
  });

  it.each([
    ["locations", resolveLocations],
    ["inquiries", resolveInquiries],
  ])("keeps draining %s after a full 30-thread batch", async (_name, resolveActive) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
    const pending = Array.from({ length: 31 }, (_, index) => `thread-${index}`);
    const seen: string[] = [];
    let watermark: number | null = null;
    const ctx = {
      runQuery: async (ref: unknown, args: { limit?: number }) => {
        if (getFunctionName(ref as never).endsWith("messageGate")) return { changed: watermark === null, at: 500 };
        return pending.slice(0, args.limit ?? 30);
      },
      runAction: async (_ref: unknown, args: { thread_id: string }) => {
        seen.push(args.thread_id);
        const index = pending.indexOf(args.thread_id);
        if (index >= 0) pending.splice(index, 1);
        return { ok: true, count: 1 };
      },
      runMutation: async (_ref: unknown, args: { at: number }) => { watermark = args.at; },
    };
    const run = () => (resolveActive as unknown as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown> })._handler(ctx, {});
    await run();
    expect(seen).toHaveLength(30);
    expect(watermark).toBeNull();
    await run();
    expect(seen).toHaveLength(31);
    expect(new Set(seen).size).toBe(31);
    expect(watermark).toBe(500);
    await run();
    expect(seen).toHaveLength(31);
  });
});
