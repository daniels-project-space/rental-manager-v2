import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { verifyExistingLabBackend } from "./renter-bot-lab-existing-backend.mjs";
import { ALLOWED_LAB_BRIDGE } from "./renter-bot-lab-rollout.mjs";

const revision = ALLOWED_LAB_BRIDGE.target;
const secret = "fixture-lab-secret";
const config = {
  RENTER_BOT_LAB_DEPLOYMENT: "hosted", RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED: "false",
  RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud",
  NEXT_PUBLIC_RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud",
  RENTER_BOT_LAB_CONVEX_DEPLOY_KEY: "dev:clean-bulldog-494|fixture", RENTER_BOT_LAB_API_SECRET: secret,
  VERCEL_PROJECT_PRODUCTION_URL: "rental-manager-v2-nu.vercel.app",
};
const good = { status: "success", value: { ready: true, chat_action_registered: true, backend_source_revision: revision, api_contract_version: "lab-v1", draft_api_contract_version: "lab-v1", draft_api_source_revision: "current" } };
const options = response => ({ fingerprint: () => revision, request: async () => Response.json(response) });

test("accepts the exact existing backend using the candidate secret's marker", async () => {
  let call;
  await verifyExistingLabBackend(config, { fingerprint: () => revision, request: async (url, init) => { call = { url, init }; return Response.json(good); } });
  assert.equal(String(call.url), "https://clean-bulldog-494.convex.cloud/api/action");
  const body = JSON.parse(call.init.body);
  assert.equal(body.path, "renter_bot_lab_status:checkDraftAuth");
  assert.equal(body.args.expectedMarker, "lab-auth-v1:" + createHash("sha256").update(secret).digest("hex"));
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  await verifyExistingLabBackend({ ...config, RENTER_BOT_LAB_CONVEX_URL: config.RENTER_BOT_LAB_CONVEX_URL + "/" }, options(good));
});

test("verifies the isolated Lab without needing a deploy key", async () => {
  await verifyExistingLabBackend({ ...config, RENTER_BOT_LAB_CONVEX_DEPLOY_KEY: undefined }, options(good));
});

test("rejects stale backend, unready service, and incompatible draft contract", async () => {
  for (const change of [{ backend_source_revision: "b".repeat(64) }, { ready: false }, { chat_action_registered: false }, { draft_api_contract_version: "different" }, { draft_api_source_revision: null }]) {
    await assert.rejects(verifyExistingLabBackend(config, options({ ...good, value: { ...good.value, ...change } })));
  }
});

test("accepts only the predecessor pinned to this exact bridge deployment", async () => {
  const previous = ALLOWED_LAB_BRIDGE.previous, commit = "c".repeat(40);
  const bridge = { ...config, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: commit, RENTER_BOT_LAB_BRIDGE_COMMIT: commit, RENTER_BOT_LAB_BRIDGE_TARGET: revision, RENTER_BOT_LAB_BRIDGE_PREVIOUS: previous };
  const previousResponse = { ...good, value: { ...good.value, backend_source_revision: previous } };
  await verifyExistingLabBackend(bridge, options(previousResponse));
  for (const change of [{ VERCEL_GIT_COMMIT_SHA: "d".repeat(40) }, { RENTER_BOT_LAB_BRIDGE_TARGET: "e".repeat(64) }, { RENTER_BOT_LAB_BRIDGE_PREVIOUS: "f".repeat(64) }, { VERCEL_ENV: "preview" }]) {
    await assert.rejects(verifyExistingLabBackend({ ...bridge, ...change }, options(previousResponse)));
  }
});

test("does not accept an unreviewed backend pair just because the environment pins it", async () => {
  const previous = "f".repeat(64), target = "e".repeat(64), commit = "d".repeat(40);
  const bridge = { ...config, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: commit, RENTER_BOT_LAB_BRIDGE_COMMIT: commit, RENTER_BOT_LAB_BRIDGE_TARGET: target, RENTER_BOT_LAB_BRIDGE_PREVIOUS: previous };
  await assert.rejects(verifyExistingLabBackend(bridge, { fingerprint: () => target, request: async () => Response.json({ ...good, value: { ...good.value, backend_source_revision: previous } }) }));
});

test("fails closed on transport, invalid response, wrong target, and disabled safety rails", async () => {
  await assert.rejects(verifyExistingLabBackend(config, { fingerprint: () => revision, request: async () => { throw Error("fixture"); } }));
  await assert.rejects(verifyExistingLabBackend(config, options({ status: "error" })));
  for (const change of [{ RENTER_BOT_LAB_CONVEX_URL: "https://other.convex.cloud" }, { NEXT_PUBLIC_RENTER_BOT_LAB_CONVEX_URL: "https://other.convex.cloud" }, { RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud/other" }, { RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED: "true" }, { RENTER_BOT_LAB_API_SECRET: "" }]) {
    await assert.rejects(verifyExistingLabBackend({ ...config, ...change }, options(good)));
  }
  await assert.rejects(verifyExistingLabBackend(config, { fingerprint: () => null, request: async () => Response.json(good) }));
});
