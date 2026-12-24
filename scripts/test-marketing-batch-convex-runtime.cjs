/* Disposable Convex transaction fixture. Run only inside a loopback-only network namespace. */
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), net = require("node:net");
const { spawn, execFileSync } = require("node:child_process");
const { ConvexHttpClient } = require("convex/browser"), { makeFunctionReference } = require("convex/server");
const ts = require("typescript");
const root = path.resolve(__dirname, ".."), workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rm-marketing-convex-"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let child;
async function unusedPort() { return new Promise((resolve, reject) => { const server = net.createServer(); server.on("error", reject); server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)); }); }); }
async function main() {
  const links = execFileSync("ip", ["-o", "link", "show"], { encoding: "utf8" }).trim().split("\n").map(line => line.match(/^\d+:\s+([^:@]+)(?:@[^:]+)?:/)?.[1]);
  assert.deepEqual(links, ["lo"], "Fixture requires a loopback-only network namespace");
  // Copy the actual target module, schema and their local dependencies only.
  // Authentication is stubbed because this fixture invokes the internal
  // mutation; owner authorization is separately exercised by the unit suite.
  const pending = ["convex/hygglo_products.ts", "convex/schema.ts"], visited = new Set();
  while (pending.length) {
    const relative = pending.pop();
    if (visited.has(relative) || relative.startsWith("convex/_generated/")) continue;
    visited.add(relative);
    const sourcePath = path.join(root, relative), targetPath = path.join(workspace, relative);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    if (relative === "convex/auth.ts") {
      fs.writeFileSync(targetPath, "export const authComponent = { safeGetAuthUser: async () => undefined };\n");
      continue;
    }
    let source = fs.readFileSync(sourcePath, "utf8");
    if (relative === "convex/hygglo_products.ts") {
      const target = "(internal as any).hygglo_products.__deliverOwnerMarketingBatch";
      assert(source.split(target).length > 1, "Expected scheduler target in copied module");
      source = source.replaceAll(target, "(internal as any).marketing_batch_qualify.noop");
    }
    fs.writeFileSync(targetPath, source);
    for (const item of ts.preProcessFile(source, true, true).importedFiles) {
      const name = item.fileName;
      let candidate;
      if (name.startsWith(".")) candidate = path.resolve(path.dirname(sourcePath), name);
      else if (name.startsWith("@/")) candidate = path.join(root, "src", name.slice(2));
      else continue;
      const resolved = [candidate, `${candidate}.ts`, `${candidate}.tsx`, `${candidate}.js`, `${candidate}.d.ts`, path.join(candidate, "index.ts")].find(file => fs.existsSync(file) && fs.statSync(file).isFile());
      if (!resolved || !resolved.startsWith(root + path.sep)) throw Error(`Fixture source dependency could not be resolved: ${relative} -> ${name}`);
      pending.push(path.relative(root, resolved));
    }
  }
  fs.cpSync(path.join(root, "convex/_generated"), path.join(workspace, "convex/_generated"), { recursive: true });
  for (const name of ["package.json", "tsconfig.json"]) fs.copyFileSync(path.join(root, name), path.join(workspace, name));
  fs.symlinkSync(path.join(root, "node_modules"), path.join(workspace, "node_modules"), "dir");
  fs.copyFileSync(path.join(__dirname, "fixtures/marketing_batch_qualify.ts.fixture"), path.join(workspace, "convex/marketing_batch_qualify.ts"));
  const cache = path.join(os.homedir(), ".cache", "convex", "binaries");
  const version = fs.existsSync(cache) && fs.readdirSync(cache).sort().reverse().find(name => /^precompiled-[\w.-]+$/.test(name) && fs.existsSync(path.join(cache, name, "convex-local-backend")));
  if (!version) throw Error("A cached local Convex backend is required");
  const guard = path.join(workspace, "loopback-only.cjs");
  fs.writeFileSync(guard, `const original=global.fetch;global.fetch=(input,...args)=>{const u=new URL(input instanceof Request?input.url:String(input));if(u.href==='https://version.convex.dev/v1/local_backend_version')return Promise.resolve(Response.json({version:${JSON.stringify(version)}}));if(u.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(u.hostname))return Promise.reject(Error('External fetch blocked by fixture'));return original(input,...args)};`);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CONVEX_AGENT_MODE: "anonymous", XDG_CONFIG_HOME: path.join(workspace, "config"), NODE_OPTIONS: `--require=${guard}` };
  const cli = process.env.RM_CONVEX_FIXTURE_CLI ?? path.join(root, "node_modules/.bin/convex"), cloudPort = await unusedPort(), sitePort = await unusedPort();
  assert.notEqual(cloudPort, sitePort);
  child = spawn(cli, ["dev", "--typecheck", "disable", "--codegen", "disable", "--tail-logs", "disable", "--local-backend-version", version, "--local-cloud-port", String(cloudPort), "--local-site-port", String(sitePort)], { cwd: workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output += data; });
  for (let attempt = 0; attempt < 180 && !output.includes("Convex functions ready!") && !output.includes("✘ [ERROR]") && child.exitCode === null && child.signalCode === null; attempt++) await sleep(1000);
  const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
  if (!match || !output.includes("[Local]") || !output.includes("Convex functions ready!")) {
    const categories = ["unknown option", "not logged in", "not authenticated", "network", "download", "Could not resolve", "No such file", "Local deployment", "Failed to", "Error:", "External fetch blocked by fixture", "deployment", "terminal", "anonymous", "not found", "not support", "TypeError", "credentials", "syntax", "version", "permission", "is not a function", "Cannot read properties", "undefined", "fetch failed", "already running", "Failed to start", "Failed to configure", "No such process", "EADDRINUSE", "ENOENT", "local backend", "Failed to fetch latest backend version", "Hit an error while running local deployment", "can only be used when developing with a local deployment", "Failed to run backend binary", "Failed to parse local deployment config", "Failed to push", "Could not push", "schema", "JavaScript", "No matching export", "component", "analyz", "out of memory", "Too many", "Failed to bundle", "Syntax error", "has already been declared", "Could not find", "Could not load", "Unexpected", "Top-level await", "not exported", "No loader", "multiple instances"]
      .filter(value => output.toLowerCase().includes(value.toLowerCase()));
    const locations = [...new Set(output.match(/(?:convex|src)\/[A-Za-z0-9_./-]+\.tsx?:\d+(?::\d+)?/g) ?? [])].slice(0, 5);
    throw Error(`Local backend did not start: categories=${categories.join(",") || "none"}; locations=${locations.join(",") || "none"}; exit=${child.exitCode}; local=${output.includes("[Local]")}; ready=${output.includes("Convex functions ready!")}`);
  }
  const client = new ConvexHttpClient(match[0]), ref = name => makeFunctionReference(`marketing_batch_qualify:${name}`);
  const descriptionBytes = Number(process.env.RM_MARKETING_FIXTURE_DESCRIPTION_BYTES ?? 4096);
  assert(Number.isSafeInteger(descriptionBytes) && descriptionBytes >= 0 && descriptionBytes <= 10_000);
  await client.mutation(ref("setup"), {});
  for (let start = 1; start <= 550; start += 50) { await client.mutation(ref("seed"), { start, count: 50, descriptionBytes }); await sleep(250); }
  await sleep(4000);
  const controlRequest = "b247b8e4-476d-4c79-927b-13f15823fd1f";
  const controlBatch = await client.action(ref("start"), { requestId: controlRequest, start: 1, count: 50 });
  await client.action(ref("process"), { batchId: controlBatch });
  console.log("PASS local Convex 50-item control");
  await sleep(4000);
  const requestId = "78b1f7e0-6e74-4a2c-b463-6ec0110a76df";
  const started = Date.now();
  const batchId = await client.action(ref("start"), { requestId, start: 51, count: 500 });
  const pendingBatches = await client.query(ref("outstanding"), {});
  assert(pendingBatches.page.some(batch => batch.requestId === requestId && batch.total === 500), "Production query should find the pending request through its real index");
  for (let group = 0; group < 10; group++) { await client.action(ref("process"), { batchId }); await sleep(1100); }
  console.log("PASS local Convex 500-item batch in 50-item groups");
  await sleep(4000);
  const results = await Promise.all([client.action(ref("start"), { requestId, start: 51, count: 500 }), client.action(ref("start"), { requestId, start: 51, count: 500 })]);
  assert.deepEqual(results, [batchId, batchId]);
  for (let start = 551; start <= 1050; start += 50) { await client.mutation(ref("seed"), { start, count: 50, descriptionBytes }); await sleep(250); }
  await sleep(4000);
  const concurrentRequest = "c7959514-4a2d-4c0f-bcf4-efc235bb06d1";
  const concurrent = await Promise.allSettled([client.action(ref("start"), { requestId: concurrentRequest, start: 551, count: 500 }), client.action(ref("start"), { requestId: concurrentRequest, start: 551, count: 500 })]);
  const initialOutcomes = concurrent.map(result => result.status);
  await sleep(6000);
  const concurrentBatch = await client.action(ref("start"), { requestId: concurrentRequest, start: 551, count: 500 });
  for (let group = 0; group < 10; group++) { await client.action(ref("process"), { batchId: concurrentBatch }); await sleep(1100); }
  const state = await client.query(ref("inspect"), { requestId: concurrentRequest });
  assert.equal(state.count, 1050); assert.equal(state.changed, 1050); assert.equal(state.batch.total, 500);
  console.log(JSON.stringify({ result: "PASS", fixture: "local Convex", concurrentInitialOutcomes: initialOutcomes, rows: state.count, changed: state.changed, batchStatus: state.batch.status, elapsedMs: Date.now() - started, descriptionBytes }));
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Fixture failed"); process.exitCode = 1; }).finally(async () => {
  if (child?.pid) { try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; } for (let attempt = 0; attempt < 50 && child.exitCode === null && child.signalCode === null; attempt++) await sleep(100); if (child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } }
  fs.rmSync(workspace, { recursive: true, force: true });
});
