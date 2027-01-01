const RETRY_DELAYS_MS = [60_000, 120_000, 240_000] as const;

/** Limit automatic retries and leave permission failures for an explicit retry. */
export function dashboardRetryDelay(error: Error, attempts: number): number | null {
  if (/unauthori[sz]ed|unauthenticated|not authori[sz]ed|forbidden|permission denied/i.test(error.message)) return null;
  return RETRY_DELAYS_MS[attempts] ?? null;
}
