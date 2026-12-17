import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { resolveActive as resolveLocations, scheduleNightCatchUp as catchUpLocations } from "../locations";
import { resolveActive as resolveInquiries, scheduleNightCatchUp as catchUpInquiries } from "../inquiry_context";
import { refresh as refreshCalendar, requestRefresh, scheduleNightCatchUp as catchUpCalendar } from "./calendar";

const run = (fn: unknown, ctx: unknown, args: Record<string, unknown> = {}) =>
  (fn as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown> })._handler(ctx, args);

function watermarkDb() {
  const rows: any[] = [];
  const scheduled: unknown[][] = [];
  const db = {
    query: () => ({ withIndex: () => ({ unique: async () => rows[0] ?? null }) }),
    insert: async (_table: string, value: any) => { rows[0] = { ...value, _id: "night" }; return "night"; },
    patch: async (_id: string, value: any) => { rows[0] = { ...rows[0], ...value }; },
  };
  return { db, rows, scheduled, scheduler: { runAt: async (...args: unknown[]) => { scheduled.push(args); return "job"; } } };
}

afterEach(() => { vi.useRealTimers(); });

describe("owner derived night window", () => {
  it.each([
    ["locations", resolveLocations, "locations:scheduleNightCatchUp"],
    ["inquiries", resolveInquiries, "inquiry_context:scheduleNightCatchUp"],
  ])("skips %s at night and runs it during the day", async (_name, action, catchUp) => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const ctx = {
      runMutation: async (ref: unknown) => { calls.push(getFunctionName(ref as never)); },
      runQuery: async () => { throw Error("night work should not read"); },
      runAction: async () => { throw Error("night work should not resolve"); },
    };
    vi.setSystemTime(new Date("2026-01-15T02:00:00Z"));
    expect(await run(action, ctx)).toEqual({ resolved: 0 });
    expect(calls).toEqual([catchUp]);
    calls.length = 0;
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
    const day = {
      runQuery: async (ref: unknown) => {
        calls.push(getFunctionName(ref as never));
        if (String(getFunctionName(ref as never)).endsWith("messageGate")) return { changed: false, at: 1 };
        throw Error("quiet daytime stops after the gate");
      },
      runMutation: async () => { throw Error("daytime gate miss should not write"); },
      runAction: async () => { throw Error("daytime gate miss should not resolve"); },
    };
    expect(await run(action, day)).toEqual({ resolved: 0 });
    expect(calls.some((name) => name.endsWith("messageGate"))).toBe(true);
    expect(calls.some((name) => name.endsWith("scheduleNightCatchUp"))).toBe(false);
  });

  it("coalesces location and inquiry catch-up onto 07:00 London", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T01:00:00Z"));
    for (const action of [catchUpLocations, catchUpInquiries]) {
      const f = watermarkDb();
      expect(await run(action, f)).toMatchObject({ coalesced: false, at: Date.parse("2026-07-15T06:00:00Z") });
      vi.setSystemTime(new Date("2026-07-15T03:00:00Z"));
      expect(await run(action, f)).toMatchObject({ coalesced: true, at: Date.parse("2026-07-15T06:00:00Z") });
      expect(f.scheduled).toHaveLength(1);
      expect(f.scheduled[0][0]).toBe(Date.parse("2026-07-15T06:00:00Z"));
    }
  });

  it("skips the calendar refresh at night, catches up at 07:00, and keeps the daytime queue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T02:00:00Z"));
    const calls: string[] = [];
    const night = { runMutation: async (ref: unknown) => { calls.push(getFunctionName(ref as never)); }, runQuery: async () => { throw Error("night calendar should not read"); } };
    expect(await run(refreshCalendar, night)).toEqual({ ok: true, written: 0, skipped: 1, durationMs: 0 });
    expect(calls).toEqual(["mv/calendar:scheduleNightCatchUp"]);
    const stored = watermarkDb();
    expect(await run(catchUpCalendar, stored)).toMatchObject({ coalesced: false, at: Date.parse("2026-01-15T07:00:00Z") });
    expect(await run(requestRefresh, stored)).toMatchObject({ coalesced: true, at: Date.parse("2026-01-15T07:00:00Z") });
    expect(stored.scheduled).toHaveLength(1);
    vi.setSystemTime(new Date("2026-01-15T07:00:00Z"));
    const morning: string[] = [];
    await expect(run(refreshCalendar, {
      runMutation: async (ref: unknown) => { morning.push(getFunctionName(ref as never)); },
      runQuery: async () => { throw Error("morning-read"); },
    })).rejects.toThrow("morning-read");
    expect(morning.some((name) => name.endsWith("scheduleNightCatchUp"))).toBe(false);
    vi.setSystemTime(new Date("2026-01-15T15:00:00Z"));
    const queued: unknown[][] = [];
    const day = {
      db: {
        query: () => ({ withIndex: () => ({ first: async () => null }) }),
        insert: async (_table: string, value: any) => value,
        patch: async () => undefined,
      },
      scheduler: { runAfter: async (...args: unknown[]) => { queued.push(args); return "job"; } },
    };
    expect(await run(requestRefresh, day)).toMatchObject({ queued: true, coalesced: false });
    expect(queued[0][0]).toBe(30_000);
  });
});
