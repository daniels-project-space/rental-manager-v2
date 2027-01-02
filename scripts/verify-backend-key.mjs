import { pathToFileURL } from "node:url";

const ALLOWED_PREFIX = "dev:hearty-oyster-600|";
const ALLOWED_URL = "https://hearty-oyster-600.convex.cloud/api/query";

// Verify the binding before attaching the credential to any request.
export async function verifyBackendKey(key, request = fetch) {
  if (typeof key !== "string" || !key.startsWith(ALLOWED_PREFIX) || key.length <= ALLOWED_PREFIX.length || !/^[\x21-\x7e]+$/.test(key))
    throw Error("Backend credential is not scoped to the allowed deployment");
  try {
    const response = await request(ALLOWED_URL, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Convex ${key}` },
      body: JSON.stringify({ path: "stock_input_cache_admin:status", args: [{}], format: "convex_encoded_json" }),
      signal: AbortSignal.timeout(10_000), redirect: "error",
    });
    if (!response.ok || (await response.json()).status !== "success") throw Error("unsuccessful");
  } catch {
    // Transport errors may contain request headers; never forward their text.
    throw Error("Production backend credential check failed");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyBackendKey(process.env.CONVEX_DEPLOY_KEY);
  console.log("Private backend credential verified for hearty-oyster-600; no application records changed.");
}
