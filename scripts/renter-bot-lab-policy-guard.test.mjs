import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPreviouslyReconciledLabPolicy, LAB_POLICY_SOURCES } from "./renter-bot-lab-policy-guard.mjs";

test("the known policy passes; modified or missing policy sources fail closed", () => {
  assert.doesNotThrow(() => assertPreviouslyReconciledLabPolicy());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-policy-guard-"));
  try {
    for (const file of LAB_POLICY_SOURCES) { const dest = path.join(dir, file); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(file, dest); }
    assert.doesNotThrow(() => assertPreviouslyReconciledLabPolicy(dir));
    fs.appendFileSync(path.join(dir, LAB_POLICY_SOURCES[1]), "\n// changed policy\n");
    assert.throws(() => assertPreviouslyReconciledLabPolicy(dir), /policy source changed/i);
    fs.unlinkSync(path.join(dir, LAB_POLICY_SOURCES[2]));
    assert.throws(() => assertPreviouslyReconciledLabPolicy(dir));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
