import assert from "node:assert/strict";
import test from "node:test";
import { assertUnchangedBackendInputs } from "./qualify-renter-bot-lab-bridge.mjs";

const manifest = { version: 1, globals: ["package.json"], backend: { files: ["convex/schema.ts", "src/lib/shared.ts"], uncertain: [] } };
test("accepts website-only changes when the complete backend boundary is unchanged", () => {
  assert.doesNotThrow(() => assertUnchangedBackendInputs(manifest, structuredClone(manifest), ["src/app/page.tsx"]));
});
test("rejects changed, added, removed, or uncertain backend inputs", () => {
  assert.throws(() => assertUnchangedBackendInputs(manifest, manifest, ["src/lib/shared.ts"]), /backend input/i);
  assert.throws(() => assertUnchangedBackendInputs(manifest, manifest, ["package.json"]), /backend input/i);
  for (const files of [["convex/schema.ts"], [...manifest.backend.files, "convex/new.ts"]]) {
    assert.throws(() => assertUnchangedBackendInputs(manifest, { ...manifest, backend: { files, uncertain: [] } }, []), /boundary/i);
  }
  assert.throws(() => assertUnchangedBackendInputs(manifest, { ...manifest, backend: { ...manifest.backend, uncertain: ["unknown import"] } }, []), /uncertain/i);
});
