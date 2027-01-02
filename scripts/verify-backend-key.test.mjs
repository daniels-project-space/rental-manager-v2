import test from "node:test";
import assert from "node:assert/strict";
import { verifyBackendKey } from "./verify-backend-key.mjs";

test("rejects absent, wrong-deployment, malformed, and empty credentials before any request", async () => {
  for (const key of [undefined, "", "dev:wrong-deployment|synthetic", "dev:hearty-oyster-600|", " dev:hearty-oyster-600|synthetic", "prod:hearty-oyster-600|synthetic", "dev:hearty-oyster-600|synthetic\nheader", "dev:hearty-oyster-600|syntheticé"]) {
    let called = false;
    await assert.rejects(verifyBackendKey(key, async () => { called = true; }), /not scoped/);
    assert.equal(called, false);
  }
});

test("sends an allowlisted credential only to the exact endpoint without following redirects", async () => {
  const key = "dev:hearty-oyster-600|synthetic";
  let calls = 0;
  await verifyBackendKey(key, async (url, options) => {
    calls++;
    assert.equal(url, "https://hearty-oyster-600.convex.cloud/api/query");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, `Convex ${key}`);
    assert.equal(JSON.parse(options.body).path, "stock_input_cache_admin:status");
    return { ok: true, json: async () => ({ status: "success" }) };
  });
  assert.equal(calls, 1);
});

test("fails closed on provider error or unsuccessful query", async () => {
  const key = "dev:hearty-oyster-600|synthetic";
  await assert.rejects(verifyBackendKey(key, async () => ({ ok: false, status: 403 })), /^Error: Production backend credential check failed$/);
  await assert.rejects(verifyBackendKey(key, async () => ({ ok: true, json: async () => ({ status: "error" }) })), /^Error: Production backend credential check failed$/);
  await assert.rejects(verifyBackendKey(key, async () => { throw Error(`bad header ${key}`); }), /^Error: Production backend credential check failed$/);
  await assert.rejects(verifyBackendKey(key, async () => ({ ok: true, json: async () => { throw Error(`bad response ${key}`); } })), /^Error: Production backend credential check failed$/);
});
