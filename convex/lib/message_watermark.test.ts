import { describe, expect, it } from "vitest";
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
});
