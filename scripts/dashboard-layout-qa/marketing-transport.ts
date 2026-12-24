import { useSyncExternalStore } from "react";
import { getFunctionName } from "convex/server";

const CALLS = "fixture:marketing-calls";
const BATCH = "fixture:marketing-batch";
let signal = 0;
const listeners = new Set<() => void>();
const publish = () => { signal++; listeners.forEach(listener => listener()); };
const read = (key: string) => JSON.parse(sessionStorage.getItem(key) ?? "null");
function useFixture() { useSyncExternalStore(callback => { listeners.add(callback); return () => listeners.delete(callback); }, () => signal); }
export function useConvexAuth() { useFixture(); return { isLoading: false, isAuthenticated: true }; }
export function useQuery(ref: Parameters<typeof getFunctionName>[0], args?: "skip" | Record<string, unknown>) {
  useFixture();
  if (args === "skip") return undefined;
  const name = getFunctionName(ref);
  if (name === "auth:state") return { authenticated: true, isOwner: true };
  if (name.endsWith(":outstandingOwnerMarketingBatches")) {
    const batch = read(BATCH);
    return batch && batch.status !== "synced" && !batch.reviewed ? [batch] : [];
  }
  if (name.endsWith(":ownerMarketingBatchStatus")) {
    const batch = read(BATCH);
    return batch?.requestId === args?.requestId ? batch : null;
  }
  return null;
}
export function usePaginatedQuery(ref: Parameters<typeof getFunctionName>[0], args: Record<string, unknown>) {
  useFixture();
  if (getFunctionName(ref).endsWith(":outstandingOwnerMarketingBatches")) {
    const batch = read(BATCH);
    return { status: "Exhausted", loadMore() {}, results: batch && batch.status === args.status && !batch.reviewed ? [batch] : [] };
  }
  return { status: "Exhausted", loadMore() {}, results: [
    { productId: 10, name: "Fixture camera kit", isPublished: true, marketingOnly: false, updatedAt: 0, source: "manual", matchScore: null },
    { productId: 20, name: "Fixture lens kit", isPublished: true, marketingOnly: false, updatedAt: 0, source: "manual", matchScore: null },
  ] };
}
export function useAction(ref: Parameters<typeof getFunctionName>[0]) {
  const name = getFunctionName(ref);
  return async (args: Record<string, unknown>) => {
    const calls = read(CALLS) ?? [];
    calls.push({ name, args: structuredClone(args) });
    sessionStorage.setItem(CALLS, JSON.stringify(calls));
    if (name.endsWith(":startOwnerMarketingBatch")) {
      if (calls.length === 1 && sessionStorage.getItem("fixture:lose-first") === "yes") throw Error("fixture response lost");
      const changes = args.changes as unknown[];
      sessionStorage.setItem(BATCH, JSON.stringify({ requestId: args.requestId, changes, createdAt: Date.now(), status: "pending", total: changes.length, saved: 0, processed: 0, superseded: 0, error: null, errorKind: null }));
      publish();
      return { requestId: args.requestId, saved: changes.length, storefrontSynced: false, message: "fixture pending" };
    }
    if (name.endsWith(":retryOwnerMarketingBatch")) {
      const batch = read(BATCH);
      if (batch?.requestId !== args.requestId || batch.status !== "needs_review") throw Error("fixture not retryable");
      batch.status = "pending"; sessionStorage.setItem(BATCH, JSON.stringify(batch)); publish(); return true;
    }
    throw Error("Unexpected fixture action");
  };
}
export function useMutation(ref: Parameters<typeof getFunctionName>[0]) {
  return async (args: Record<string, unknown>) => {
    const batch = read(BATCH);
    if (!getFunctionName(ref).endsWith(":acknowledgeOwnerMarketingReview") || batch?.requestId !== args.requestId || !["superseded", "needs_review"].includes(batch.status)) throw Error("Unexpected fixture mutation");
    batch.reviewed = true; sessionStorage.setItem(BATCH, JSON.stringify(batch)); publish(); return true;
  };
}

Object.assign(window, { __marketingQa: {
  calls: () => read(CALLS) ?? [],
  setStatus: (status: string) => { const batch = read(BATCH); if (!batch) throw Error("No fixture batch"); batch.status = status; if (status === "synced") batch.saved = batch.processed = batch.total; if (status === "needs_review") batch.errorKind = "delivery"; sessionStorage.setItem(BATCH, JSON.stringify(batch)); publish(); },
} });
