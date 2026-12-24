const fs = require("node:fs");
const path = require("node:path");

/** Wait for the private Chrome instance, failing promptly on process exit. */
async function waitForChromePort({ profile, child, launchError = () => null, diagnostics = () => "", timeoutMs = 30_000, now = Date.now, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const active = path.join(profile, "DevToolsActivePort"), deadline = now() + timeoutMs;
  while (now() < deadline) {
    const error = launchError();
    if (error) throw Error(`Temporary Chrome could not start (${error}).`);
    if (child.exitCode !== null || child.signalCode !== null) throw Error(`Temporary Chrome exited before it was ready (exit ${child.exitCode ?? "none"}, signal ${child.signalCode ?? "none"}${diagnostics()}).`);
    if (fs.existsSync(active)) {
      const port = Number(fs.readFileSync(active, "utf8").split("\n")[0]);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("Invalid private Chrome port");
      return port;
    }
    await pause(100);
  }
  throw Error(`Temporary Chrome did not become ready within 30 seconds${diagnostics()}.`);
}
module.exports = { waitForChromePort };
