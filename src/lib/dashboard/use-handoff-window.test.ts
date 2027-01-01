import { describe, expect, it } from "vitest";
import { elapsedSinceRequest, isMissingHandoffWindow, isReactiveWindowUpdate, isTransientHandoffError, legacyTick, retryDelay, windowIsCurrent } from "./use-handoff-window";
import { filterImminentHandoffs, handoffLondonClock } from "../../../convex/lib/imminent_handoffs_pure";

describe("handoff window freshness", () => {
  it("uses elapsed duration rather than the client's absolute clock, including initial clock skew", () => {
    const server = Date.parse("2026-10-05T13:15:00Z");
    const key = { wall: Date.parse("2035-02-01T00:00:00Z"), monotonic: 100 };
    const elapsed = elapsedSinceRequest(key, key.wall + 30_000, 30_100);
    expect(handoffLondonClock(server + elapsed)).toEqual({ date: "2026-10-05", time: "14:15" });
    expect(windowIsCurrent(server, server + 60_000, elapsed)).toBe(true);
    expect(windowIsCurrent(server, server + 60_000, 60_000)).toBe(false);
  });
  it("handles wall clock rollback and monotonic clock suspension conservatively", () => {
    const key = { wall: 10_000, monotonic: 100 };
    expect(elapsedSinceRequest(key, 0, 3_100)).toBe(Infinity);
    expect(elapsedSinceRequest(key, 9_999, 100)).toBe(Infinity);
    expect(elapsedSinceRequest(key, 70_000, 200)).toBe(60_000);
  });
  it("rejects malformed or already expired windows", () => {
    expect(windowIsCurrent(100, 100, 0)).toBe(false);
    expect(windowIsCurrent(NaN, 300, 0)).toBe(false);
    expect(windowIsCurrent(100, 200, 101)).toBe(false);
  });
  it("uses London time and removes rows that have left the handoff window", () => {
    const row = { thread_id: null, account_slug: null, renter_name: "A", items: [], kind: "return" as const, date: "2026-03-29", time: "00:00" };
    const before = handoffLondonClock(Date.parse("2026-03-29T00:59:00Z"));
    const after = handoffLondonClock(Date.parse("2026-03-29T01:00:00Z"));
    expect(filterImminentHandoffs([row], before.date, before.time)).toHaveLength(1);
    expect(filterImminentHandoffs([row], after.date, after.time)).toHaveLength(0);
  });
  it("requeries a reactive update instead of adding old subscription age to its new server clock", () => {
    const first = { token: 4, serverNow: 1_000_000 };
    expect(isReactiveWindowUpdate(first, 4, 1_600_000)).toBe(true);
    expect(isReactiveWindowUpdate(first, 4, 900_000)).toBe(true);
    expect(isReactiveWindowUpdate(first, 5, 1_600_000)).toBe(false);
    const freshRequest = { wall: 20_000_000, monotonic: 600_000 };
    expect(elapsedSinceRequest(freshRequest, 20_000_100, 600_100)).toBe(100);
  });
  it("keeps legacy ticks safe at maximum token and across minute changes", () => {
    const tick = legacyTick(Number.MAX_SAFE_INTEGER, Date.parse("2027-01-01"));
    expect(Number.isSafeInteger(tick)).toBe(true);
    expect(tick).not.toBe(legacyTick(Number.MAX_SAFE_INTEGER, Date.parse("2027-01-01") + 60_000));
    expect(Number.isSafeInteger(legacyTick(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))).toBe(true);
  });
  it("backs off transient failures while refusing to retry authorization and validation failures", () => {
    expect([0, 1, 2, 20].map(retryDelay)).toEqual([2000, 4000, 8000, 60000]);
    expect(isTransientHandoffError(new Error("network timeout"))).toBe(true);
    expect(isTransientHandoffError(new Error("503 temporarily unavailable"))).toBe(true);
    expect(isTransientHandoffError(new Error("Unauthorized: 503"))).toBe(false);
    expect(isTransientHandoffError(new Error("Invalid argument"))).toBe(false);
  });
  it("falls back only for the missing new endpoint, never for auth or another endpoint", () => {
    expect(isMissingHandoffWindow(new Error("Could not find public function 'handoff_window:getImminentHandoffWindow'"))).toBe(true);
    expect(isMissingHandoffWindow(new Error("Unauthorized handoff_window:getImminentHandoffWindow"))).toBe(false);
    expect(isMissingHandoffWindow(new Error("Could not find function 'other:handler'"))).toBe(false);
  });
});
