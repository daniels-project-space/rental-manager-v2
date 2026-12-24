import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkNoGraphifyTraces } from "./check-no-graphify-traces.mjs";

test("rejects generated graph data in any server route trace", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "graph-trace-"));
  try {
    const dir = path.join(root, ".next/server/app/api/test"); mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "route.js.nft.json");
    writeFileSync(file, JSON.stringify({ files: ["../../../../../../graphify-out/graph.json", "../../../../../../convex/schema.ts"] }));
    assert.throws(() => checkNoGraphifyTraces(root), /Graphify/);
    writeFileSync(file, JSON.stringify({ files: ["../../../../../../convex/schema.ts"] }));
    assert.doesNotThrow(() => checkNoGraphifyTraces(root));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fails closed if the build has no readable trace files", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "graph-trace-empty-"));
  try { assert.throws(() => checkNoGraphifyTraces(root), /trace/i); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
