import assert from "node:assert/strict";
import { test } from "node:test";
import { isRenterBotLabPaused, publishRenterBotLabUnlessPaused } from "./renter-bot-lab-paused.mjs";

const url = "https://clean-bulldog-494.convex.cloud";
const response = body => ({ ok: true, json: async () => body });

test("recognizes the provider's explicit paused deployment response", async () => {
  const request = async (target, options) => {
    assert.equal(target.href, `${url}/api/query`);
    assert.equal(options.headers.Authorization, undefined);
    return response({ status: "error", errorMessage: "[Request ID: x] Server Error\nCannot run functions while this deployment is paused. Resume the deployment in the dashboard settings to allow functions to run.\n" });
  };
  assert.equal(await isRenterBotLabPaused(url, { request }), true);
});

test("an active deployment or another provider error does not skip the Lab release", async () => {
  assert.equal(await isRenterBotLabPaused(url, { request: async () => response({ status: "success", value: {} }) }), false);
  assert.equal(await isRenterBotLabPaused(url, { request: async () => response({ status: "error", errorMessage: "Not authorized" }) }), false);
  assert.equal(await isRenterBotLabPaused(url, { request: async () => response({ status: "error", errorMessage: "The deployment is paused-ish" }) }), false);
});

test("transport errors and unrecognized replies fail closed", async () => {
  await assert.rejects(() => isRenterBotLabPaused(url, { request: async () => { throw new Error("network down"); } }));
  await assert.rejects(() => isRenterBotLabPaused(url, { request: async () => ({ ok: false, status: 503 }) }));
  await assert.rejects(() => isRenterBotLabPaused(url, { request: async () => response({ status: "unknown" }) }));
});

test("only an explicitly paused Lab skips its publisher; active and failing paths retain their behavior", async () => {
  let calls = 0;
  const publish = async () => { calls++; };
  const paused = { request: async () => response({ status: "error", errorMessage: "Server Error\nCannot run functions while this deployment is paused. Resume the deployment in the dashboard settings to allow functions to run.\n" }) };
  assert.equal(await publishRenterBotLabUnlessPaused(url, publish, paused), "paused");
  assert.equal(calls, 0);
  assert.equal(await publishRenterBotLabUnlessPaused(url, publish, { request: async () => response({ status: "success" }) }), "published");
  assert.equal(calls, 1);
  await assert.rejects(() => publishRenterBotLabUnlessPaused(url, async () => { throw new Error("publish failed"); }, { request: async () => response({ status: "success" }) }), /publish failed/);
  await assert.rejects(() => publishRenterBotLabUnlessPaused(url, publish, { request: async () => { throw new Error("network down"); } }));
  assert.equal(calls, 1);
});
