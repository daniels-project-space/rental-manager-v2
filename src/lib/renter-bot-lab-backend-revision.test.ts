import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { renterBotLabBackendSourceFingerprint, watchRenterBotLabBackendRevision } from "./renter-bot-lab-backend-revision.mjs";

const roots: string[] = [];

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "renter-bot-revision-"));
  roots.push(root);
  mkdirSync(join(root, "convex", "lib"), { recursive: true });
  writeFileSync(join(root, "convex", "replyInbox_actions.ts"), "export const runtime = true;\n");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Renter Bot Lab backend source fingerprint", () => {
  it("ignores tests and type declarations while detecting runtime source changes", () => {
    const root = fixtureRoot();
    const initial = renterBotLabBackendSourceFingerprint(root);
    writeFileSync(join(root, "convex", "replyInbox_actions.test.ts"), "it('test only', () => {});\n");
    writeFileSync(join(root, "convex", "_generated.d.ts"), "export type GeneratedOnly = string;\n");
    expect(renterBotLabBackendSourceFingerprint(root)).toBe(initial);

    writeFileSync(join(root, "convex", "replyInbox_actions.ts"), "export const runtime = false;\n");
    expect(renterBotLabBackendSourceFingerprint(root)).not.toBe(initial);
  });

  it("includes shared source modules bundled by Convex", () => {
    const root = fixtureRoot();
    const sharedFiles = [
      "src/lib/booking-schedule-evidence.ts",
      "src/hygglo-core/orders.ts",
      "src/mastra/lib/r2-client.ts",
    ];
    for (const file of sharedFiles) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "export const sharedRuntime = true;\n");
    }
    const initial = renterBotLabBackendSourceFingerprint(root);
    writeFileSync(join(root, "src", "lib", "booking-schedule-evidence.test.ts"), "it('test only', () => {});\n");
    writeFileSync(join(root, "src", "lib", "booking-schedule-evidence.d.ts"), "export type TestOnly = string;\n");
    expect(renterBotLabBackendSourceFingerprint(root)).toBe(initial);

    writeFileSync(join(root, "src", "lib", "booking-schedule-evidence.ts"), "export const sharedRuntime = false;\n");
    expect(renterBotLabBackendSourceFingerprint(root)).not.toBe(initial);
  });

  it("refreshes the Convex stamp when a shared nested runtime file changes", async () => {
    const root = fixtureRoot();
    const sharedFile = join(root, "src", "lib", "booking-schedule-evidence.ts");
    mkdirSync(dirname(sharedFile), { recursive: true });
    writeFileSync(sharedFile, "export const sharedRuntime = true;\n");
    const initial = renterBotLabBackendSourceFingerprint(root);
    let stop = () => {};
    try {
      const changed = new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("shared source watcher did not refresh")), 3000);
        stop = watchRenterBotLabBackendRevision(root, (revision) => {
          if (revision && revision !== initial) {
            clearTimeout(timeout);
            resolve(revision);
          }
        });
      });
      writeFileSync(sharedFile, "export const sharedRuntime = false;\n");
      expect(await changed).not.toBe(initial);
    } finally {
      stop();
    }
  });
});
