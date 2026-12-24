// The observed 5e88490 Lab and this candidate have identical backend
// dependency inputs. Updating either fingerprint requires a new compatibility
// review and exact-snapshot rollout qualification.
export const ALLOWED_LAB_BRIDGE = Object.freeze({
  previous: "402cb13a13479e43aa235e4503d697d9cf6b2ec7719f6fbd49c3225c1530f372",
  target: "4414ba18c9f45c0e00ce7b237bc9037490276aa58a1087b749e6f20f2f12ea0e",
});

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
    actual === ALLOWED_LAB_BRIDGE.previous && expected === ALLOWED_LAB_BRIDGE.target &&
    /^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? "") &&
    env.RENTER_BOT_LAB_BRIDGE_COMMIT === env.VERCEL_GIT_COMMIT_SHA &&
    env.RENTER_BOT_LAB_BRIDGE_TARGET === expected &&
    env.RENTER_BOT_LAB_BRIDGE_PREVIOUS === actual;
}
