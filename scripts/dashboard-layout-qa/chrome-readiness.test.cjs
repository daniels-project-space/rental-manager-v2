const assert = require("node:assert/strict"), test = require("node:test"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { waitForChromePort } = require("./chrome-readiness.cjs");
const child = () => ({ exitCode: null, signalCode: null });
test("waits for a slow private browser instead of failing after ten seconds", async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-ready-")); let time = 0;
  try {
    const port = await waitForChromePort({ profile, child: child(), now: () => time, pause: async ms => { time += ms; if (time === 11_000) fs.writeFileSync(path.join(profile,"DevToolsActivePort"), "32123\nfixture\n"); } });
    assert.equal(port, 32123); assert.equal(time, 11_000);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});
test("reports early browser exit, invalid port and timeout without retrying indefinitely", async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-ready-")); let time = 0;
  try {
    await assert.rejects(waitForChromePort({ profile, child: { exitCode: 9, signalCode: null }, now: () => time, pause: async () => { throw Error("must not wait"); } }), /exited.*9/);
    await assert.rejects(waitForChromePort({ profile, child: child(), launchError: () => "ENOENT", now: () => time }), /ENOENT/);
    await assert.rejects(waitForChromePort({ profile, child: { exitCode: 1, signalCode: null }, diagnostics: () => "; diagnostics: sandbox", now: () => time }), /diagnostics: sandbox/);
    fs.writeFileSync(path.join(profile,"DevToolsActivePort"), "99999\n");
    await assert.rejects(waitForChromePort({ profile, child: child(), now: () => time }), /Invalid private Chrome port/);
    fs.unlinkSync(path.join(profile,"DevToolsActivePort"));
    await assert.rejects(waitForChromePort({ profile, child: child(), timeoutMs: 200, now: () => time, pause: async ms => { time += ms; } }), /did not become ready/);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});
