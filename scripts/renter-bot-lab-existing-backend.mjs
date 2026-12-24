import { renterBotLabBackendSourceFingerprint } from "../src/lib/renter-bot-lab-backend-revision.mjs";
import { hostedRenterBotLabRuntimeConfig } from "./renter-bot-lab-api-base.mjs";
import { labBackendVersionMatches } from "./renter-bot-lab-rollout.mjs";

/** Verify the existing isolated Lab without deploying functions or changing owner policies. */
export async function verifyExistingLabBackend(env, { fingerprint = renterBotLabBackendSourceFingerprint, request = fetch } = {}) {
  if (env.RENTER_BOT_LAB_DEPLOYMENT !== "hosted" || env.RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED !== "false") throw Error("Production requires the isolated Lab with live messaging disabled");
  const expectedOrigin = "https://clean-bulldog-494.convex.cloud";
  const isExpectedOrigin = value => {
    try { const url = new URL(value?.trim()); return url.origin === expectedOrigin && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash; }
    catch { return false; }
  };
  if (!isExpectedOrigin(env.RENTER_BOT_LAB_CONVEX_URL) || !isExpectedOrigin(env.NEXT_PUBLIC_RENTER_BOT_LAB_CONVEX_URL) ||
      !/^dev:clean-bulldog-494\|\S+$/.test(env.RENTER_BOT_LAB_CONVEX_DEPLOY_KEY?.trim() ?? "")) throw Error("Production Lab target or deployment key scope is invalid");
  const runtime = hostedRenterBotLabRuntimeConfig(env);
  const revision = fingerprint();
  if (!revision || !/^[a-f0-9]{64}$/.test(revision)) throw Error("Cannot fingerprint the candidate Lab backend");
  let response;
  try {
    response = await request(new URL("/api/action", expectedOrigin), {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ path: "renter_bot_lab_status:checkDraftAuth", args: { expectedMarker: runtime.RENTER_BOT_LAB_AUTH_CONFIG_VERSION }, format: "json" }),
    });
    if (!response.ok) throw Error("unavailable");
    response = await response.json();
  } catch { throw Error("Cannot verify the existing isolated Lab backend"); }
  const value = response?.value;
  if (response?.status !== "success" || value?.ready !== true || value.chat_action_registered !== true ||
      !labBackendVersionMatches(value.backend_source_revision, revision, env) || typeof value.api_contract_version !== "string" || !value.api_contract_version ||
      value.draft_api_contract_version !== value.api_contract_version || typeof value.draft_api_source_revision !== "string" || !value.draft_api_source_revision) {
    throw Error("Existing Lab backend does not match the candidate; coordinate a backend rollout before releasing this website");
  }
}
