import { dashboardRetryDelay } from "./retry-policy";

/** Defer a due background refresh until the dashboard is visible again. */
export function scheduleVisibleRefresh(refresh: () => void, delayMs: number): () => void {
  let cancelled = false;
  let waiting = false;
  const visibility = () => {
    if (!cancelled && waiting && document.visibilityState === "visible") {
      waiting = false;
      document.removeEventListener("visibilitychange", visibility);
      refresh();
    }
  };
  const timer = setTimeout(() => {
    if (cancelled) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      waiting = true;
      document.addEventListener("visibilitychange", visibility);
      // Recheck after subscribing so a visibility transition cannot be missed.
      visibility();
      return;
    }
    refresh();
  }, delayMs);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (waiting && typeof document !== "undefined") document.removeEventListener("visibilitychange", visibility);
  };
}

/** Bound one dashboard read and ignore responses after cancellation or timeout. */
export function startDashboardQuery<T>(
  request: () => Promise<T>,
  onSuccess: (value: T) => void,
  onError: (error: Error) => void,
  timeoutMs = 20_000,
): () => void {
  let settled = false;
  const timer = setTimeout(() => fail(new Error("Dashboard data request timed out")), timeoutMs);
  const fail = (reason: unknown) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onError(reason instanceof Error ? reason : new Error("Dashboard data request failed"));
  };
  void Promise.resolve().then(request).then(value => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    onSuccess(value);
  }, fail);
  return () => { settled = true; clearTimeout(timer); };
}

/** Refresh successful home data every ten minutes; use bounded retries on failure. */
export function startDashboardRefresh<T>(
  request: () => Promise<T>,
  onSuccess: (value: T) => void,
  onError: (error: Error) => void,
  refresh: () => void,
  attempts = 0,
): () => void {
  let cancelRefresh: (() => void) | undefined;
  const cancel = startDashboardQuery(request, value => {
    onSuccess(value);
    cancelRefresh = scheduleVisibleRefresh(refresh, 10 * 60_000);
  }, error => {
    onError(error);
    const delay = dashboardRetryDelay(error, attempts);
    if (delay !== null) cancelRefresh = scheduleVisibleRefresh(refresh, delay);
  });
  return () => { cancel(); cancelRefresh?.(); };
}
