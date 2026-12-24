import { spawnSync } from "node:child_process";
import { installedToolEntry } from "./installed-tool.mjs";
import { assertLabPolicyRecords } from "../src/lib/renter-bot-lab-policy-criteria.mjs";

/** Read bounded Lab records before any configuration or code deployment. */
export function preflightLabPolicy(env, root = process.cwd()) {
  const entry = installedToolEntry("convex", root);
  function read(table) {
    const result = spawnSync(process.execPath, [entry, "data", table, "--limit", "1001", "--format", "jsonArray"], {
      cwd: root, env, encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) throw Error("Could not read the isolated Lab policy before deployment");
    let rows;
    try { rows = JSON.parse(result.stdout); } catch { throw Error("Invalid isolated Lab policy response"); }
    if (!Array.isArray(rows) || rows.length > 1000) throw Error("Lab policy preflight exceeded its safe read bound");
    return rows;
  }
  assertLabPolicyRecords(read("rules"), read("memories"));
}
