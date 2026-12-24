import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The current Lab policy was reconciled by production deployment
// dpl_UPaoJWwKGSa63U8QYAcsV7UhMdJo. Do not update this baseline until an
// owner-reviewed policy migration has actually been applied and verified.
const APPROVED_LAB_POLICY_SOURCE = "90c72b75ea968d677a6603cacac8f88d6a0639d34b964ed98f7fd457d5db1276";
export const LAB_POLICY_SOURCES = ["convex/renter_bot_seed.ts", "convex/seed/renter_bot_rules.ts", "convex/seed/renter_bot_memories.ts", "src/lib/renter-bot-lab-policy-criteria.mjs"];
export function labPolicySourceFingerprint(root = process.cwd()) {
  const hash = createHash("sha256");
  for (const file of LAB_POLICY_SOURCES) hash.update(file).update("\0").update(readFileSync(join(root, file))).update("\0");
  return hash.digest("hex");
}
export function assertPreviouslyReconciledLabPolicy(root = process.cwd()) {
  if (labPolicySourceFingerprint(root) !== APPROVED_LAB_POLICY_SOURCE)
    throw Error("Lab policy source changed. Review and apply the policy migration explicitly before updating its release baseline.");
}
