import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { LAB_POLICY_SOURCES } from "./renter-bot-lab-policy-guard.mjs";
import { LAB_POLICY_RULES, LAB_POLICY_MEMORIES } from "../src/lib/renter-bot-lab-policy-criteria.mjs";

const files = ["scripts/build-with-convex.mjs", "scripts/backend-publisher.mjs", "scripts/backend-fingerprint.mjs", "scripts/deployment-fingerprint.mjs", "scripts/deployment-impact.mjs", "scripts/convex-temp.mjs", "scripts/installed-tool.mjs", "scripts/renter-bot-lab-api-base.mjs", "scripts/renter-bot-lab-policy-guard.mjs", "scripts/renter-bot-lab-policy-preflight.mjs", "src/lib/renter-bot-lab-backend-revision.mjs", ...LAB_POLICY_SOURCES];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-build-safety-"));
  for (const file of files) { const dest = path.join(dir, file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); }
  fs.mkdirSync(path.join(dir, "convex/lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "scripts/check-shared-stock-implementation.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(dir,"rules.json"), JSON.stringify(LAB_POLICY_RULES.map(row => ({ category: row.category, rule_kind: row.name, enabled: true, rule_body: "owner-customized" }))));
  fs.writeFileSync(path.join(dir,"memories.json"), JSON.stringify(LAB_POLICY_MEMORIES.map(row => ({ ...row, content: "owner-customized" }))));
  const stub = `const fs=require('node:fs');const a=process.argv.slice(2);const name=require('./package.json').name;fs.appendFileSync(process.env.LAB_TEST_LOG,JSON.stringify({name,command:a.slice(0,2)})+'\\n');if(name==='convex'&&a[0]==='data')process.stdout.write(process.env.LAB_TEST_PREFLIGHT_BAD==='1'?'[]':fs.readFileSync(a[1]+'.json','utf8'));if(name==='convex'&&a[0]==='deploy'&&process.env.LAB_TEST_CONCURRENT_CHANGE==='1')fs.writeFileSync('concurrent-policy-change','1');if(name==='convex'&&a[0]==='run'&&(process.env.LAB_TEST_VERIFY_FAIL==='1'||fs.existsSync('concurrent-policy-change')))process.exit(2);`;
  for (const name of ["convex", "next"]) {
    const dirName = path.join(dir, "node_modules", name); fs.mkdirSync(dirName, { recursive: true });
    fs.writeFileSync(path.join(dirName, "package.json"), JSON.stringify({ name, bin: { [name]: "cli.cjs" } }));
    fs.writeFileSync(path.join(dirName, "cli.cjs"), stub);
  }
  const git = (...args) => { const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" }); if (result.status !== 0) throw Error("Synthetic Git setup failed"); };
  git("init", "-q"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  const log = path.join(dir, "calls.jsonl");
  const env = { PATH: process.env.PATH, HOME: dir, VERCEL_ENV: "production", VERCEL_PROJECT_PRODUCTION_URL: "rental-manager-v2-nu.vercel.app", RENTER_BOT_LAB_DEPLOYMENT: "hosted", RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED: "false", RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud", NEXT_PUBLIC_RENTER_BOT_LAB_CONVEX_URL: "https://clean-bulldog-494.convex.cloud", RENTER_BOT_LAB_CONVEX_DEPLOY_KEY: "dev:clean-bulldog-494|fixture", RENTER_BOT_LAB_API_SECRET: "fixture", DBCINEMA_CONVEX_URL: "https://zany-wolf-18.convex.cloud", DBCINEMA_ADMIN_TOKEN: "fixture", LAB_TEST_LOG: log };
  return { dir, log, run: extra => spawnSync(process.execPath, ["scripts/build-with-convex.mjs"], { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" }), calls: () => fs.existsSync(log) ? fs.readFileSync(log,"utf8").trim().split("\n").map(JSON.parse) : [] };
}
function cleanup(f) { fs.rmSync(f.dir, { recursive: true, force: true }); }

test("production build verifies policy without executing the mutating seed", () => {
  const f = fixture(); try {
    const result = f.run({}); assert.equal(result.status, 0, result.stderr);
    const calls = f.calls();
    assert(calls.some(call => call.name === "next" && call.command[0] === "build"));
    assert(calls.findIndex(call => call.command[0] === "data") < calls.findIndex(call => call.command[0] === "env"));
    assert(calls.some(call => call.name === "convex" && call.command[0] === "deploy"));
    assert(calls.some(call => call.name === "convex" && call.command[0] === "run" && call.command[1] === "renter_bot_seed:verifyLabLocationPolicy"));
    assert(!calls.some(call => call.name === "convex" && call.command[1] === "renter_bot_lab_actions:seedLabLocationPolicy"));
  } finally { cleanup(f); }
});
test("missing policy blocks Lab configuration and deployment before any write", () => {
  const f = fixture(); try {
    const result = f.run({ LAB_TEST_PREFLIGHT_BAD: "1" }); assert.notEqual(result.status, 0);
    const calls = f.calls(); assert(calls.some(call => call.command[0] === "data"));
    assert(!calls.some(call => ["env", "deploy", "run"].includes(call.command[0])));
  } finally { cleanup(f); }
});
test("changed policy source blocks the build before any deployment", () => {
  const f = fixture(); try {
    fs.appendFileSync(path.join(f.dir, LAB_POLICY_SOURCES[1]), "\n// changed policy\n");
    const result = f.run({}); assert.notEqual(result.status, 0); assert.match(result.stderr, /policy source changed/i); assert.deepEqual(f.calls(), []);
  } finally { cleanup(f); }
});
test("a failed read-only policy verification prevents release without running the seed", () => {
  const f = fixture(); try {
    const result = f.run({ LAB_TEST_VERIFY_FAIL: "1" }); assert.notEqual(result.status, 0);
    const calls = f.calls(); assert(calls.some(call => call.command[1] === "renter_bot_seed:verifyLabLocationPolicy"));
    assert(!calls.some(call => call.command[1] === "renter_bot_lab_actions:seedLabLocationPolicy"));
  } finally { cleanup(f); }
});
test("a concurrent policy change cannot leave a newer Lab backend behind an older website", { todo: "Rollout ownership and recovery are not implemented" }, () => {
  const f = fixture(); try {
    const result = f.run({ LAB_TEST_CONCURRENT_CHANGE: "1" }); assert.notEqual(result.status, 0);
    const calls = f.calls();
    assert(!calls.some(call => call.command[0] === "deploy") || calls.some(call => call.command[0] === "restore-compatible-lab"),
      "a rejected website release must not strand the old website on an incompatible Lab backend");
  } finally { cleanup(f); }
});
