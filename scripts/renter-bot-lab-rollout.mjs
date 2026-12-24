/**
 * Accept the exact backend source, or one explicitly pinned predecessor for a
 * single production website commit during a reviewed two-step rollout.
 * Contract, authentication, deployment target and readiness checks are
 * independent and remain mandatory at each caller.
 * @param {unknown} actual
 * @param {string} expected
 * @param {Record<string, string | undefined>} env
 */
export function labBackendVersionMatches(actual, expected, env) {
  if (typeof actual !== "string" || !/^[a-f0-9]{64}$/.test(actual) || !/^[a-f0-9]{64}$/.test(expected)) return false;
  if (actual === expected) return true;
  return env.VERCEL_ENV === "production" && env.RENTER_BOT_LAB_DEPLOYMENT === "hosted" &&
    /^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? "") &&
    env.RENTER_BOT_LAB_BRIDGE_COMMIT === env.VERCEL_GIT_COMMIT_SHA &&
    env.RENTER_BOT_LAB_BRIDGE_TARGET === expected &&
    env.RENTER_BOT_LAB_BRIDGE_PREVIOUS === actual;
}
