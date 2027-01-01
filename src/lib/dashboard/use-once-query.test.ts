import { afterEach, describe, expect, it, vi } from "vitest";
import { anyApi } from "convex/server";
import { dashboardQueryKey, refreshOnceQueries } from "./use-once-query";
import { scheduleVisibleRefresh, startDashboardQuery, startDashboardRefresh } from "./query-lifecycle";
import { dashboardRetryDelay } from "./retry-policy";

describe("one-shot dashboard query cache", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("keys real Convex proxy references by function and canonical arguments", () => {
    const first = dashboardQueryKey(anyApi.denial_records.list, { limit: 10, account: "one" });
    expect(first).toBe(dashboardQueryKey(anyApi.denial_records.list, { account: "one", limit: 10 }));
    expect(first).not.toBe(dashboardQueryKey(anyApi.revenue.earningsNeedingReview, { limit: 10, account: "one" }));
    expect(first).not.toBe(dashboardQueryKey(anyApi.denial_records.list, { limit: 10, account: "two" }));
  });

  it("exposes a refresh that panels can call without a live subscription", () => {
    expect(() => refreshOnceQueries()).not.toThrow();
  });

  it("reports rejected reads and ignores cancelled or late results", async () => {
    vi.useFakeTimers();
    const success = vi.fn(), failure = vi.fn();
    startDashboardQuery(() => Promise.reject(new Error("unavailable")), success, failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledOnce();
    expect(failure.mock.calls[0][0].message).toBe("unavailable");
    let resolve!: (value: string) => void;
    const cancel = startDashboardQuery(() => new Promise<string>(r => { resolve = r; }), success, failure);
    await vi.advanceTimersByTimeAsync(0);
    cancel(); resolve("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(success).not.toHaveBeenCalled();
    expect(failure).toHaveBeenCalledOnce();
  });

  it("times out stalled requests and retries failed home reads without replaying late results", async () => {
    vi.useFakeTimers();
    let resolve!: (value: string) => void;
    const success = vi.fn(), failure = vi.fn(), refresh = vi.fn();
    const cancel = startDashboardRefresh(() => new Promise<string>(r => { resolve = r; }), success, failure, refresh);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(failure).toHaveBeenCalledOnce();
    resolve("too late"); await vi.advanceTimersByTimeAsync(60_000);
    expect(success).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
    cancel();
  });

  it("schedules successful home refreshes at ten minutes and cleans them up", async () => {
    vi.useFakeTimers();
    const success = vi.fn(), failure = vi.fn(), refresh = vi.fn();
    const cancel = startDashboardRefresh(async () => "ready", success, failure, refresh);
    await vi.advanceTimersByTimeAsync(0);
    expect(success).toHaveBeenCalledWith("ready");
    await vi.advanceTimersByTimeAsync(599_999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledOnce();
    cancel(); expect(vi.getTimerCount()).toBe(0);
  });

  it("defers a due refresh in a hidden tab, then runs it once on return", async () => {
    vi.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", page);
    const refresh = vi.fn();
    const cancel = startDashboardRefresh(async () => "ready", vi.fn(), vi.fn(), refresh);
    await vi.advanceTimersByTimeAsync(0);
    page.visibilityState = "hidden";
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(refresh).not.toHaveBeenCalled();
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("visibilitychange"));
    expect(refresh).toHaveBeenCalledOnce();
    cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a hidden deferred one-shot refresh without firing later", async () => {
    vi.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", page);
    const refresh = vi.fn();
    const cancel = scheduleVisibleRefresh(refresh, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    cancel();
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(refresh).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("defers a bounded retry while hidden and resumes it on visibility", async () => {
    vi.useFakeTimers();
    const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    vi.stubGlobal("document", page);
    const retry = vi.fn();
    const cancel = startDashboardRefresh(() => Promise.reject(new Error("unavailable")), vi.fn(), vi.fn(), retry);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retry).not.toHaveBeenCalled();
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    expect(retry).toHaveBeenCalledOnce();
    cancel();
  });

  it("backs off transient failures and stops automatic retries for permission errors or after three retries", async () => {
    vi.useFakeTimers();
    expect([0, 1, 2, 3].map(n => dashboardRetryDelay(new Error("unavailable"), n))).toEqual([60_000, 120_000, 240_000, null]);
    expect(dashboardRetryDelay(new Error("Permission denied"), 0)).toBeNull();
    const success = vi.fn(), failure = vi.fn(), refresh = vi.fn();
    const stopPermission = startDashboardRefresh(() => Promise.reject(new Error("Unauthenticated")), success, failure, refresh);
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    stopPermission();
    const stopExhausted = startDashboardRefresh(() => Promise.reject(new Error("unavailable")), success, failure, refresh, 3);
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
    stopExhausted();
  });
});
