const PAUSED_MESSAGE = "Cannot run functions while this deployment is paused. Resume the deployment in the dashboard settings to allow functions to run.";

/** Only the provider's explicit paused response permits an independent website release. */
export async function isRenterBotLabPaused(labUrl, { request = fetch } = {}) {
  const response = await request(new URL("/api/query", labUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: "deployment_identity:current", args: {}, format: "json" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Cannot determine Lab deployment state (HTTP ${response.status})`);
  const result = await response.json();
  if (!result || !["success", "error"].includes(result.status)) throw new Error("Cannot determine Lab deployment state");
  return result.status === "error" && typeof result.errorMessage === "string" &&
    result.errorMessage.split("\n").includes(PAUSED_MESSAGE);
}

/** Preserve the normal publication path unless the provider explicitly reports pause. */
export async function publishRenterBotLabUnlessPaused(labUrl, publish, options) {
  if (await isRenterBotLabPaused(labUrl, options)) return "paused";
  await publish();
  return "published";
}
