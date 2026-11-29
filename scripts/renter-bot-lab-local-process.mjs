import { closeSync, chmodSync, mkdirSync, openSync, statSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const MAX_LOG_BYTES = 1024 * 1024;

export function writeRenterBotLabLocalLog(message) {
  const directory = join(process.cwd(), ".next", "dev", "logs");
  const path = join(directory, "renter-bot-lab-local.log");
  let descriptor;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const line = Buffer.from(`[${new Date().toISOString()}] ${String(message).replace(/\s+/g, " ")}\n`);
    const size = (() => {
      try { return statSync(path).size; } catch { return 0; }
    })();
    descriptor = openSync(path, size + line.length > MAX_LOG_BYTES ? "w" : "a", 0o600);
    chmodSync(path, 0o600);
    writeSync(descriptor, line.subarray(0, MAX_LOG_BYTES));
  } catch {
    // Logging must never take down the isolated Lab supervisor.
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* already closed */ }
    }
  }
}

export function sanitizeRenterBotLabLocalOutput(value, environment = process.env) {
  let output = String(value ?? "");
  for (const [name, secret] of Object.entries(environment)) {
    if (/(?:key|token|secret|password)/i.test(name) && secret && secret.length >= 6) {
      output = output.replaceAll(secret, "[redacted]");
    }
  }
  output = output.replace(/((?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*)[^\s,;}"']+/gi, "$1[redacted]");
  return output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-8).join(" | ").slice(0, 1400);
}

/** Long-lived local services must not inherit a PTY or a transient command pipe. */
export function spawnRenterBotLabLocalChild(command, args, options = {}) {
  const { stdio = "ignore", ...spawnOptions } = options;
  return spawn(command, args, { ...spawnOptions, stdio });
}
