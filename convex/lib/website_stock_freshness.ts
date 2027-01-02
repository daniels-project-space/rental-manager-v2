/** The website refreshes every ten minutes; allow five minutes for delays. */
export const WEBSITE_STOCK_MAX_AGE_MS = 15 * 60_000;

/** Fail closed when the authoritative website feed is missing or stale. */
export class WebsiteStockFreshnessError extends Error {
  constructor() {
    super("Website checkout stock snapshot needs refresh; availability cannot be confirmed.");
    this.name = "WebsiteStockFreshnessError";
  }
}

export function assertWebsiteStockFresh(
  checkout: { receivedAt: number } | null | undefined,
  now = Date.now(),
): void {
  if (process.env.REQUIRE_WEBSITE_STOCK_HOLDS_SYNC !== "true") return;
  if (
    !checkout ||
    !Number.isFinite(checkout.receivedAt) ||
    checkout.receivedAt > now + 60_000 ||
    now - checkout.receivedAt > WEBSITE_STOCK_MAX_AGE_MS
  ) {
    throw new WebsiteStockFreshnessError();
  }
}
