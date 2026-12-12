/**
 * Go-live default #2 (Daniel, 11 Dec 2026).
 *
 * The pilot account is leo. While Hygglo Manager drafting is switched on,
 * the legacy `/api/renter-bot-draft` path must not also draft for that
 * account. Every other account stays on the legacy drafter. Lab probes stay
 * on the legacy engine so the lab can still exercise it.
 *
 * The switch is the same kill switch as POST /hygglo-manager/draft-write:
 * HM_DRAFT_WRITE_ENABLED must be exactly "true". Convex and the Vercel route
 * are separate runtimes, so go-live sets that variable on both.
 */
export const HM_DRAFT_PILOT_ACCOUNT = "leo";
export const HM_DRAFT_AUTHOR = "hygglo-manager";
export const HM_DRAFT_WRITE_ENABLED_ENV = "HM_DRAFT_WRITE_ENABLED";

type DraftSwitch = { HM_DRAFT_WRITE_ENABLED?: string };

export function hyggloManagerDraftingActive(env?: DraftSwitch) {
  const flag = env ? env.HM_DRAFT_WRITE_ENABLED : process.env.HM_DRAFT_WRITE_ENABLED;
  return flag === "true";
}

export function legacyRenterDraftSuppressed(
  account: string | null | undefined,
  threadId: string,
  env?: DraftSwitch,
) {
  if (threadId.startsWith("__probe__")) return false;
  if (!hyggloManagerDraftingActive(env)) return false;
  return account?.trim().toLowerCase() === HM_DRAFT_PILOT_ACCOUNT;
}
