/** Canonical live Rental Manager Convex deployment. Lab and preview copies must not run production crons. */
export const LIVE_RENTAL_CONVEX_URL = "https://hearty-oyster-600.convex.cloud";

/**
 * Convex sets CONVEX_CLOUD_URL on every cloud deployment. Unit tests leave it
 * unset, so they keep exercising the live handlers. A known non-live URL
 * (the isolated Lab, a personal `convex dev` deployment) returns false.
 */
export function isLiveRentalDeployment(url = process.env.CONVEX_CLOUD_URL): boolean {
  if (!url) return true;
  return url.replace(/\/$/, "") === LIVE_RENTAL_CONVEX_URL;
}
