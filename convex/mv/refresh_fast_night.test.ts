import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { refreshFast, scheduleFastCatchUp } from "./master";

type TestHandler = { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown> };
const run = (fn: unknown, ctx: unknown, args: Record<string, unknown> = {}) =>
  (fn as TestHandler)._handler(ctx, args);

afterEach(() => { vi.useRealTimers(); });

describe("fast dashboard night catch-up", () => {
  it("coalesces hourly night ticks onto one 07:00 London run", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T02:00:00Z"));
    const rows: Record<string, any>[] = [];
    const scheduled: unknown[][] = [];
    const ctx = {
      db: {
        query: () => ({ withIndex: () => ({ unique: async () => rows[0] ?? null }) }),
        insert: async (_table: string, value: Record<string, unknown>) => {
          rows[0] = { ...value, _id: "catchup" };
          return "catchup";
        },
        patch: async (_id: string, value: Record<string, unknown>) => { rows[0] = { ...rows[0], ...value }; },
      },
      scheduler: { runAt: async (...args: unknown[]) => { scheduled.push(args); return "job"; } },
    };
    expect(await run(scheduleFastCatchUp, ctx)).toMatchObject({ coalesced: false, at: Date.parse("2026-01-15T07:00:00Z") });
    vi.setSystemTime(new Date("2026-01-15T04:00:00Z"));
    expect(await run(scheduleFastCatchUp, ctx)).toMatchObject({ coalesced: true, at: Date.parse("2026-01-15T07:00:00Z") });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0][0]).toBe(Date.parse("2026-01-15T07:00:00Z"));
    expect(getFunctionName(scheduled[0][1] as never)).toBe("mv/master:refreshFast");
  });

  it("returns before the fast collects and asks for that catch-up", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T01:00:00Z"));
    const calls: string[] = [];
    const ctx = {
      runMutation: async (ref: unknown) => { calls.push(getFunctionName(ref as never)); return { coalesced: false }; },
      runQuery: async () => { throw new Error("night refresh should not read"); },
    };
    expect(await run(refreshFast, ctx)).toEqual({ batch: "fast", results: [] });
    expect(calls).toEqual(["mv/master:scheduleFastCatchUp"]);
  });
});
