import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ALLOWED_LAB_BRIDGE } from "./renter-bot-lab-rollout.mjs";

const files = ["scripts/build-with-convex.mjs", "scripts/backend-publisher.mjs", "scripts/backend-fingerprint.mjs", "scripts/deployment-fingerprint.mjs", "scripts/deployment-impact.mjs", "scripts/convex-temp.mjs", "scripts/installed-tool.mjs", "scripts/renter-bot-lab-api-base.mjs", "scripts/renter-bot-lab-existing-backend.mjs", "scripts/renter-bot-lab-rollout.mjs", "scripts/check-no-graphify-traces.mjs", "src/lib/renter-bot-lab-backend-revision.mjs"];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-build-guard-"));
  for (const file of files) { const dest = path.join(dir, file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); }
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "scripts/check-shared-stock-implementation.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(dir, "mock-fetch.mjs"), `import { renterBotLabBackendSourceFingerprint } from './src/lib/renter-bot-lab-backend-revision.mjs';\nimport fs from 'node:fs';\nglobalThis.fetch=async (url,init)=>{fs.appendFileSync(process.env.LAB_TEST_LOG,JSON.stringify({name:'fetch',url:String(url),body:JSON.parse(init.body)})+'\\n');return Response.json({status:'success',value:{ready:true,chat_action_registered:true,backend_source_revision:process.env.LAB_TEST_STALE?'f'.repeat(64):renterBotLabBackendSourceFingerprint(),api_contract_version:'v1',draft_api_contract_version:'v1',draft_api_source_revision:'fixture'}})};\n`);
  for (const name of ["next", "convex"]) {
    const tool = path.join(dir, "node_modules", name); fs.mkdirSync(tool, { recursive: true });
    fs.writeFileSync(path.join(tool, "package.json"), JSON.stringify({ name, bin: { [name]: "cli.cjs" } }));
    fs.writeFileSync(path.join(tool, "cli.cjs"), `const fs=require('node:fs');fs.appendFileSync(process.env.LAB_TEST_LOG,JSON.stringify({name:${JSON.stringify(name)},args:process.argv.slice(2)})+'\\n');if(${JSON.stringify(name)}==='next'){fs.mkdirSync('.next/server/app',{recursive:true});fs.writeFileSync('.next/server/app/route.js.nft.json',JSON.stringify({files:[process.env.LAB_TEST_GRAPH?'../../../graphify-out/graph.json':'../../../convex/schema.ts']}));}\n`);
  }
  const log = path.join(dir, "calls.jsonl");
  const env = { PATH: process.env.PATH, HOME: dir, NODE_OPTIONS: "--import " + path.join(dir, "mock-fetch.mjs"), VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "rental-manager-v2-nu.vercel.app", RENTER_BOT_LAB_DEPLOYMENT: "hosted", RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED: "false", RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud", NEXT_PUBLIC_RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud", RENTER_BOT_LAB_CONVEX_DEPLOY_KEY: "dev:clean-bulldog-494|fixture", RENTER_BOT_LAB_API_SECRET: "fixture", DBCINEMA_CONVEX_URL: "https://zany-wolf-18.convex.cloud", DBCINEMA_ADMIN_TOKEN: "fixture", LAB_TEST_LOG: log };
  delete env.RENTER_BOT_LAB_CONVEX_DEPLOY_KEY;
  return { dir, run: extra => spawnSync(process.execPath, ["scripts/build-with-convex.mjs"], { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" }), calls: () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [], qualifyBridge: () => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", "import { renterBotLabBackendSourceFingerprint as f } from './src/lib/renter-bot-lab-backend-revision.mjs'; console.log(f())"], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr); const target = result.stdout.trim();
    const file = path.join(dir, "scripts/renter-bot-lab-rollout.mjs"), source = fs.readFileSync(file, "utf8");
    assert(source.includes(ALLOWED_LAB_BRIDGE.previous) && source.includes(ALLOWED_LAB_BRIDGE.target));
    fs.writeFileSync(file, source.replace(ALLOWED_LAB_BRIDGE.previous, "f".repeat(64)).replace(ALLOWED_LAB_BRIDGE.target, target));
    return target;
  } };
}
test("production build checks the existing Lab and performs no Convex writes", () => {
  const f = fixture(); try {
    const result = f.run({}); assert.equal(result.status, 0, result.stderr);
    const calls = f.calls(); assert(calls.some(call => call.name === "next" && call.args[0] === "build"));
    assert(calls.some(call => call.name === "fetch" && call.body.path === "renter_bot_lab_status:checkDraftAuth"));
    assert(!calls.some(call => call.name === "convex"));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
test("a mismatched backend blocks production without mutating Convex", () => {
  const f = fixture(); try {
    const result = f.run({ LAB_TEST_STALE: "1" }); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /does not match the candidate/); assert(!f.calls().some(call => call.name === "convex"));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
test("the actual production build accepts a specifically pinned bridge predecessor without writing to Convex", () => {
  const f = fixture(); try {
    const commit = "1".repeat(40);
    const result = f.run({ LAB_TEST_STALE: "1", VERCEL_GIT_COMMIT_SHA: commit, RENTER_BOT_LAB_BRIDGE_COMMIT: commit, RENTER_BOT_LAB_BRIDGE_TARGET: f.qualifyBridge(), RENTER_BOT_LAB_BRIDGE_PREVIOUS: "f".repeat(64) });
    assert.equal(result.status, 0, result.stderr); assert(!f.calls().some(call => call.name === "convex"));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
test("the production entry point fails if the built trace includes Graphify data", () => {
  const f = fixture(); try {
    const result = f.run({ LAB_TEST_GRAPH: "1" }); assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Graphify data/); assert(!f.calls().some(call => call.name === "convex"));
  } finally { fs.rmSync(f.dir, { recursive: true, force: true }); }
});
