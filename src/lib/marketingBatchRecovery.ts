export const MARKETING_BATCH_RECOVERY_KEY = "rmv2:marketing-batch:v1";
export type MarketingBatchChange = { productId: number; marketingOnly: boolean | null; expectedUpdatedAt?: number };
export type MarketingBatchRequest = { requestId: string; changes: MarketingBatchChange[] };

/** Treat browser storage as untrusted; never execute an incomplete recovered request. */
export function parseMarketingBatchRecovery(raw: string): MarketingBatchRequest {
  if (raw.length > 128_000) throw Error("Saved marketing request is too large.");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw Error("Saved marketing request is invalid.");
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== "requestId" && key !== "changes") ||
      typeof value.requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.requestId) ||
      !Array.isArray(value.changes) || value.changes.length < 1 || value.changes.length > 500)
    throw Error("Saved marketing request is invalid.");
  const changes = value.changes.map((item): MarketingBatchChange => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("Saved marketing request is invalid.");
    const change = item as Record<string, unknown>;
    if (Object.keys(change).some(key => !["productId", "marketingOnly", "expectedUpdatedAt"].includes(key)) ||
        !Number.isSafeInteger(change.productId) || (change.productId as number) < 1 ||
        !(typeof change.marketingOnly === "boolean" || change.marketingOnly === null) ||
        (change.expectedUpdatedAt !== undefined && (!Number.isSafeInteger(change.expectedUpdatedAt) || (change.expectedUpdatedAt as number) < 0)))
      throw Error("Saved marketing request is invalid.");
    return { productId: change.productId as number, marketingOnly: change.marketingOnly, ...(change.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: change.expectedUpdatedAt as number }) };
  });
  if (new Set(changes.map(change => change.productId)).size !== changes.length) throw Error("Saved marketing request repeats a listing.");
  return { requestId: value.requestId, changes };
}
