import { spawnSync } from "node:child_process";
import { BACKEND_URL, runInstalledTool } from "./backend-publisher.mjs";
import { verifyExistingLabBackend } from "./renter-bot-lab-existing-backend.mjs";
import { checkNoGraphifyTraces } from "./check-no-graphify-traces.mjs";

// Preview builds and the hosted Lab release build the website without
// publishing functions to the live rental backend.
const production = process.env.VERCEL_ENV === "production";
const labDeployment = process.env.RENTER_BOT_LAB_DEPLOYMENT;
const labLiveChatAuthorized = process.env.RENTER_BOT_LAB_LIVE_CHAT_AUTHORIZED;
if (production && (labDeployment !== "hosted" || labLiveChatAuthorized !== "false")) {
  throw new Error("Production release requires the hosted isolated Lab with real renter messaging disabled.");
}
const fingerprint = spawnSync(process.execPath, ["scripts/check-shared-stock-implementation.mjs"], { stdio: "inherit" });
if (fingerprint.error) throw fingerprint.error;
if (fingerprint.status !== 0) process.exit(fingerprint.status ?? 1);
if (production) {
  const expectedDbcUrl = "https://zany-wolf-18.convex.cloud";
  const configuredDbcUrl = process.env.DBCINEMA_CONVEX_URL;
  if (configuredDbcUrl !== expectedDbcUrl) {
    throw new Error("Production requires DBCINEMA_CONVEX_URL to target the DB Cinema production deployment.");
  }
  if (!process.env.DBCINEMA_ADMIN_TOKEN?.trim()) {
    throw new Error("Production requires DBCINEMA_ADMIN_TOKEN for the DB Cinema chat bridge.");
  }
}
if (!production) {
  await runInstalledTool("next", ["build"]);
} else {
  // Website builds never mutate either Convex deployment or owner Lab policy.
  const env = { ...process.env, NEXT_PUBLIC_CONVEX_URL: BACKEND_URL, NEXT_PUBLIC_CONVEX_SITE_URL: BACKEND_URL.replace(".cloud", ".site") };
  await runInstalledTool("next", ["build"], env);
}

if (production) {
  await verifyExistingLabBackend(process.env);
  console.log("Verified the existing isolated Lab backend without changing its code or policies.");
}
checkNoGraphifyTraces();
