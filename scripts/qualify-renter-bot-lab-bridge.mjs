import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALLOWED_LAB_BRIDGE } from "./renter-bot-lab-rollout.mjs";
import { renterBotLabBackendSourceFingerprint } from "../src/lib/renter-bot-lab-backend-revision.mjs";

const BASELINE = "5e88490058bc194d0a6c4b712f4824277deb2996";
const roots = ["convex", "src/lib", "src/hygglo-core", "src/mastra/lib", "package.json", "pnpm-lock.yaml", "convex.config.ts"];

export function assertUnchangedBackendInputs(before, after, changed) {
  if (before?.version !== 1 || after?.version !== 1 || !Array.isArray(before.globals) || !Array.isArray(after.globals) ||
      !Array.isArray(before.backend?.files) || !Array.isArray(after.backend?.files) ||
      !Array.isArray(before.backend?.uncertain) || !Array.isArray(after.backend?.uncertain)) throw Error("Invalid backend dependency manifest");
  if (before.backend.uncertain.length || after.backend.uncertain.length) throw Error("Backend dependency boundary is uncertain");
  const normalize = values => JSON.stringify([...new Set(values)].sort());
  if (normalize(before.globals) !== normalize(after.globals) || normalize(before.backend.files) !== normalize(after.backend.files)) throw Error("Backend dependency boundary changed");
  const inputs = new Set([...before.globals, ...after.globals, ...before.backend.files, ...after.backend.files]);
  if (changed.some(file => inputs.has(file))) throw Error("A backend input changed; review and qualify a new bridge pair");
}

/** Prove the one enabled predecessor has the same declared backend inputs. */
export function qualifyBridge(root = process.cwd()) {
  const target = renterBotLabBackendSourceFingerprint(root);
  if (!target) throw Error("Cannot fingerprint the candidate backend");
  if (target !== ALLOWED_LAB_BRIDGE.target) return { bridgeEnabled: false };
  const git = args => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const before = JSON.parse(git(["show", `${BASELINE}:deployment-inputs.json`]));
  const after = JSON.parse(readFileSync(path.join(root, "deployment-inputs.json"), "utf8"));
  const changed = git(["diff", "--no-renames", "--name-only", "-z", BASELINE, "--"]).split("\0").filter(Boolean);
  assertUnchangedBackendInputs(before, after, changed);
  if (changed.includes("src/lib/renter-bot-lab-backend-revision.mjs")) throw Error("Backend fingerprint algorithm changed");
  const temporary = mkdtempSync(path.join(os.tmpdir(), "lab-bridge-baseline-"));
  try {
    const archive = path.join(temporary, "source.tar"), fd = openSync(archive, "w", 0o600);
    const selected = roots.filter(file => spawnSync("git", ["cat-file", "-e", `${BASELINE}:${file}`], { cwd: root, stdio: "ignore" }).status === 0);
    let archived;
    try { archived = spawnSync("git", ["archive", "--format=tar", BASELINE, ...selected], { cwd: root, stdio: ["ignore", fd, "pipe"] }); }
    finally { closeSync(fd); }
    if (archived.error || archived.status !== 0 || !selected.length) throw Error("Cannot archive the Lab baseline");
    const extracted = spawnSync("tar", ["-xf", archive, "-C", temporary], { stdio: "ignore" });
    if (extracted.error || extracted.status !== 0 || renterBotLabBackendSourceFingerprint(temporary) !== ALLOWED_LAB_BRIDGE.previous) throw Error("Lab baseline fingerprint does not match the reviewed predecessor");
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  return { bridgeEnabled: true, baseline: BASELINE, previous: ALLOWED_LAB_BRIDGE.previous, target };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) console.log(JSON.stringify(qualifyBridge()));
