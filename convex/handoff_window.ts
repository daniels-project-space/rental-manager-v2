import { v } from "convex/values";
import { query } from "./owner_functions";
import { filterImminentHandoffs, handoffLondonClock, loadHandoffCandidateSnapshot, nextHandoffWindowBoundary } from "./lib/imminent_handoffs";

/** Return only currently visible handoffs and a safe time to refresh them. */
export const getImminentHandoffWindow = query({
  args: { accountSlug: v.optional(v.string()), refreshToken: v.optional(v.number()) },
  handler: async (ctx, { accountSlug, refreshToken }) => {
    if (refreshToken !== undefined && (!Number.isSafeInteger(refreshToken) || refreshToken < 0)) {
      throw new Error("Invalid handoff refresh token");
    }
    const serverNow = Date.now();
    const clock = handoffLondonClock(serverNow);
    const { candidates, cacheExpiresAt } = await loadHandoffCandidateSnapshot(ctx, clock.date, serverNow, accountSlug);
    const rows = filterImminentHandoffs(candidates, clock.date, clock.time, 60, accountSlug);
    const boundary = nextHandoffWindowBoundary(candidates, serverNow, accountSlug);
    const cacheExpiry = cacheExpiresAt ?? serverNow + 15 * 60_000;
    return { rows, serverNow, nextRequeryAt: Math.max(serverNow + 1, Math.min(boundary, cacheExpiry)) };
  },
});
