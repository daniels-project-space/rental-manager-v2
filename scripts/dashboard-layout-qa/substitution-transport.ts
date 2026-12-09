import { useSyncExternalStore } from "react";
import { getFunctionName } from "convex/server";

const original = { masterItemId: "body", name: "Fixture camera", kind: "camera", mount: "E", active: true, quantityOwned: 3, replacementCost: 2000, weightGrams: 650, sizeScore: 2 };
const substitute = { masterItemId: "lens", name: "Fixture GM lens", kind: "lens", mount: "E", active: true, quantityOwned: 2, replacementCost: 700, weightGrams: 600, sizeScore: 2 };
type Role = "visitor" | "other" | "owner";
const reads: string[] = [];
const writes: Array<{ name: string; args: Record<string, unknown> }> = [];
let revision = 0;
let reviewedRules: unknown[] = [];
let role: Role = "visitor";
let signal = 0;
const listeners = new Set<() => void>();
const publish = () => { signal++; listeners.forEach(listener => listener()); };
function useFixture() {
  useSyncExternalStore(callback => { listeners.add(callback); return () => listeners.delete(callback); }, () => signal);
}
const isOwner = () => role === "owner";
export function useConvexAuth() {
  useFixture();
  return { isLoading: false, isAuthenticated: role !== "visitor" };
}
export function useQuery(ref: Parameters<typeof getFunctionName>[0], args?: "skip" | Record<string, unknown>) {
  useFixture();
  if (args === "skip") return undefined;
  const name = getFunctionName(ref);
  reads.push(name);
  if (name === "auth:state") return { authenticated: role !== "visitor", isOwner: isOwner() };
  if (!isOwner()) throw Error("Unexpected private query without an owner session");
  if (name.endsWith(":storefrontSubstitutionStock")) return args?.masterItemId
    ? { selected: substitute, matches: [] } : { selected: null, matches: [substitute] };
  return {
    revision, snapshotFingerprint: "v1:" + "1".repeat(64), sourceDescription: "Contents: • 1x Fixture camera",
    publicUrl: "https://www.hygglo.com/uk/i/fixture", published: true, marketingOnly: false, originalMappingComplete: true,
    components: [{ ...original, qty: 1 }], coverage: { missing: [], unresolved: [], structured: true },
    stockFacts: [original, substitute], reviewedRules, reviewMatchesSource: true, exportableOptions: [{ originalMasterItemId: "body", replacementMasterItemId: "lens" }],
  };
}
export function usePaginatedQuery(ref: Parameters<typeof getFunctionName>[0]) {
  useFixture();
  reads.push(getFunctionName(ref));
  if (!isOwner()) throw Error("Unexpected catalogue query without an owner session");
  return { status: "Exhausted", loadMore() {}, results: [
    { productId: 10, name: "Fixture camera kit", isPublished: true, marketingOnly: false, updatedAt: 0, source: "manual", matchScore: null },
    { productId: 20, name: "Other exact kit", isPublished: true, marketingOnly: false, updatedAt: 0, source: "manual", matchScore: null },
  ] };
}
export function useAction() {
  return () => { throw Error("Unexpected marketing or provider write in the substitution fixture"); };
}
export function useMutation(ref: Parameters<typeof getFunctionName>[0]) {
  return async (args: Record<string, unknown>) => {
    const name = getFunctionName(ref);
    if (!isOwner() || args.expectedRevision !== revision) throw Error("Another review changed this listing.");
    writes.push({ name, args });
    if (name.endsWith(":saveStorefrontSubstitutionReview")) reviewedRules = args.rules as unknown[];
    if (name.endsWith(":revokeStorefrontSubstitutionRule")) reviewedRules = [];
    revision++;
    publish();
    return { revision, active: !!reviewedRules.length };
  };
}

Object.assign(window, {
  __substitutionQa: { reads, writes, setRole: (next: Role) => { role = next; publish(); }, updateReview: () => { revision++; publish(); } },
});
