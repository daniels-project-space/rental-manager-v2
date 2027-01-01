import { dashboardRetryDelay } from "./retry-policy";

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = startDashboardQuery(request, value => {
    onSuccess(value);
    timer = setTimeout(refresh, 10 * 60_000);
  }, error => {
    onError(error);
    const delay = dashboardRetryDelay(error, attempts);
    if (delay !== null) timer = setTimeout(refresh, delay);
  });
  return () => { cancel(); if (timer) clearTimeout(timer); };
}
