"use client";

import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAction, useConvexAuth, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { StorefrontSubstitutionReview } from "./StorefrontSubstitutionReview";
import { MARKETING_BATCH_RECOVERY_KEY, parseMarketingBatchRecovery, type MarketingBatchRequest } from "@/lib/marketingBatchRecovery";

type Filter = "all" | "marketing" | "other";
type Draft = { marketingOnly: boolean; expectedUpdatedAt: number };
const RECOVERY_EVENT = "rmv2-marketing-recovery-change";
const STORAGE_UNAVAILABLE = "\u0000unavailable";
function subscribeRecovery(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(RECOVERY_EVENT, onChange);
  return () => { window.removeEventListener("storage", onChange); window.removeEventListener(RECOVERY_EVENT, onChange); };
}
function recoverySnapshot(): string {
  try { return sessionStorage.getItem(MARKETING_BATCH_RECOVERY_KEY) ?? ""; }
  catch { return STORAGE_UNAVAILABLE; }
}

export function MarketingListingsPanel() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const owner = useQuery(api.auth.state, isAuthenticated ? {} : "skip");
  if (isLoading || (isAuthenticated && owner === undefined))
    return <p role="status" className="p-4 text-sm text-white/55">Checking your owner session…</p>;
  if (!isAuthenticated || owner?.authenticated !== true || owner.isOwner !== true)
    return <section data-testid="marketing-listings-panel" className="rounded-2xl border border-white/10 bg-[#101114] p-4 text-sm text-white/65">
      <h2 className="font-semibold text-white">Catalogue controls</h2>
      <p className="mt-1">Sign in with the Rental Manager owner account to review listings or approve substitutions.</p>
    </section>;
  return <OwnerMarketingListingsPanel />;
}

function OwnerMarketingListingsPanel() {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const pendingRef = useRef<MarketingBatchRequest | null>(null);
  const savingRef = useRef(false);
  const submittingRef = useRef(false);
  const [storageIssue, setStorageIssue] = useState("");
  const savedRecovery = useSyncExternalStore(subscribeRecovery, recoverySnapshot, () => null);
  const recovery = useMemo(() => {
    if (savedRecovery === null || savedRecovery === "") return { pending: null, error: "" };
    if (savedRecovery === STORAGE_UNAVAILABLE) return { pending: null, error: "Browser session storage is unavailable. Enable it before saving." };
    try { return { pending: parseMarketingBatchRecovery(savedRecovery), error: "" }; }
    catch { return { pending: null, error: "Saved request recovery is unreadable. Review current listings before clearing it." }; }
  }, [savedRecovery]);
  const pending = recovery.pending;
  const recoveryReady = savedRecovery !== null;
  const recoveryError = storageIssue || recovery.error;
  const pendingDrafts = useMemo(() => new Map((pending?.changes ?? []).map(change => [String(change.productId), change])), [pending]);
  const [substitutionProduct, setSubstitutionProduct] = useState<{ productId: number; name: string } | null>(null);
  const { results, status, loadMore } = usePaginatedQuery(
    api.hygglo_products.adminMarketingListings,
    { accountSlug: "dbcinema", search: search.trim() || undefined },
    { initialNumItems: 24 },
  );
  const saveTags = useAction(api.hygglo_products.startOwnerMarketingBatch);
  const retryBatch = useAction(api.hygglo_products.retryOwnerMarketingBatch);
  const acknowledgeReview = useMutation(api.hygglo_products.acknowledgeOwnerMarketingReview);
  const pendingBatches = usePaginatedQuery(api.hygglo_products.outstandingOwnerMarketingBatches, { status: "pending" }, { initialNumItems: 5 });
  const runningBatches = usePaginatedQuery(api.hygglo_products.outstandingOwnerMarketingBatches, { status: "running" }, { initialNumItems: 5 });
  const reviewBatches = usePaginatedQuery(api.hygglo_products.outstandingOwnerMarketingBatches, { status: "needs_review" }, { initialNumItems: 5 });
  const supersededBatches = usePaginatedQuery(api.hygglo_products.outstandingOwnerMarketingBatches, { status: "superseded" }, { initialNumItems: 5 });
  const outstandingGroups = [pendingBatches, runningBatches, reviewBatches, supersededBatches];
  const outstanding = outstandingGroups.flatMap(group => group.results);
  const outstandingLoading = outstandingGroups.some(group => group.status === "LoadingFirstPage");
  const batch = useQuery(api.hygglo_products.ownerMarketingBatchStatus, pending ? { requestId: pending.requestId } : "skip");
  const dirty = Object.keys(drafts).length;
  const visible = results.filter((item) =>
    filter === "all" || (filter === "marketing" ? item.marketingOnly : !item.marketingOnly),
  );

  function clearRecovery(requestId?: string) {
    const raw = sessionStorage.getItem(MARKETING_BATCH_RECOVERY_KEY);
    if (requestId && raw && parseMarketingBatchRecovery(raw).requestId !== requestId)
      throw Error("A different saved request needs review.");
    sessionStorage.removeItem(MARKETING_BATCH_RECOVERY_KEY);
    pendingRef.current = null;
    window.dispatchEvent(new Event(RECOVERY_EVENT));
    setDrafts({});
    setStorageIssue("");
  }

  async function submit(request: MarketingBatchRequest) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      const result = await saveTags(request);
      if (result.requestId !== request.requestId) throw Error("Saved request identity did not match.");
      setMessage("Request queued. Saving and customer-site synchronization are tracked below.");
    } catch {
      setError("The save could not be confirmed. Retry the same saved request or review the current listings before starting another.");
    } finally { submittingRef.current = false; setBusy(false); }
  }

  async function save() {
    const changes = Object.entries(drafts).map(([productId, draft]) => ({
      productId: Number(productId),
      marketingOnly: draft.marketingOnly,
      expectedUpdatedAt: draft.expectedUpdatedAt,
    }));
    if (!changes.length || pending || pendingRef.current || savingRef.current || !recoveryReady || outstandingLoading || recoveryError) return;
    if (changes.length > 500) { setError("Save no more than 500 listings in one request."); return; }
    savingRef.current = true;
    try {
      const request = { requestId: crypto.randomUUID(), changes };
      const serialized = JSON.stringify(request);
      sessionStorage.setItem(MARKETING_BATCH_RECOVERY_KEY, serialized);
      if (sessionStorage.getItem(MARKETING_BATCH_RECOVERY_KEY) !== serialized) throw Error("Could not retain saved request.");
      pendingRef.current = request;
      window.dispatchEvent(new Event(RECOVERY_EVENT));
      await submit(request);
    } catch { setStorageIssue("The request could not be saved for recovery. Enable browser session storage before trying again."); }
    finally { savingRef.current = false; }
  }

  function recoverOutstanding(request: MarketingBatchRequest) {
    if (pending || busy || recoveryError || !recoveryReady) return;
    try {
      const validated = parseMarketingBatchRecovery(JSON.stringify(request));
      const serialized = JSON.stringify(validated);
      sessionStorage.setItem(MARKETING_BATCH_RECOVERY_KEY, serialized);
      if (sessionStorage.getItem(MARKETING_BATCH_RECOVERY_KEY) !== serialized) throw Error("Could not retain saved request.");
      pendingRef.current = validated;
      window.dispatchEvent(new Event(RECOVERY_EVENT));
      setDrafts({});
    } catch { setStorageIssue("The request could not be saved for recovery. Enable browser session storage before trying again."); }
  }

  async function finishReview(requestId: string) {
    setBusy(true);
    try {
      if (!await acknowledgeReview({ requestId })) throw Error("The batch status changed.");
      clearRecovery(requestId);
      setMessage("Review the current listings and customer site before making another change.");
    } catch { setError("The review could not be recorded. Check the current batch status and try again."); }
    finally { setBusy(false); }
  }

  function toggle(productId: number, current: boolean, updatedAt: number) {
    setMessage("");
    setError("");
    setDrafts((previous) => {
      const next = { ...previous };
      const desired = !(next[String(productId)]?.marketingOnly ?? current);
      if (desired === current) delete next[String(productId)];
      else next[String(productId)] = { marketingOnly: desired, expectedUpdatedAt: next[String(productId)]?.expectedUpdatedAt ?? updatedAt };
      return next;
    });
  }

  return (
    <section data-testid="marketing-listings-panel" className="space-y-4 rounded-2xl border border-white/10 bg-[#101114] p-4 sm:p-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-amber-300/80">Catalogue controls</p>
          <h2 className="mt-1 text-xl font-semibold text-white">Marketing-only listings</h2>
          <p className="mt-2 max-w-3xl text-sm leading-6 text-white/55">
            Keep a listing visible for browsing and demand tracking while showing it as unavailable in the basket. Saved tags synchronize to the customer-site basket; progress appears below.
          </p>
          <p className="mt-1 text-xs text-white/40">Every imported DB Cinema listing appears here automatically. Tagging never changes physical stock quantities.</p>
        </div>
        <div className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 text-right">
          <span className="block text-2xl font-semibold text-amber-200">{results.filter((item) => item.marketingOnly).length}</span>
          <span className="text-[11px] text-white/45">tagged on this page</span>
        </div>
      </header>

      <div className="sticky top-16 z-10 flex flex-wrap items-center gap-3 rounded-xl border border-white/10 bg-[#141518]/95 p-3 backdrop-blur">
        <input
          aria-label="Search imported listings"
          placeholder="Search any imported listing…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full min-w-0 rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-white outline-none placeholder:text-white/35 focus:border-amber-300/60 sm:w-auto sm:flex-1"
        />
        <div role="group" aria-label="Filter listings" className="flex flex-wrap gap-2">
          {([["all", "All"], ["marketing", "Marketing only"], ["other", "Not tagged"]] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={`rounded-lg px-3 py-2 text-xs transition ${filter === value ? "bg-amber-200 text-[#161412]" : "border border-white/10 bg-white/[0.03] text-white/60 hover:bg-white/[0.08]"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          data-testid="save-marketing-listing-tags"
          type="button"
          disabled={!dirty || busy || !!pending || !recoveryReady || outstandingLoading || !!recoveryError}
          onClick={save}
          className="rounded-lg bg-amber-200 px-4 py-2 text-sm font-semibold text-[#161412] transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? "Saving and syncing…" : dirty ? `Save ${dirty} ${dirty === 1 ? "change" : "changes"}` : "Save changes"}
        </button>
        {dirty > 0 && !pending && <button type="button" disabled={busy} onClick={() => { setDrafts({}); setError(""); }} className="text-xs text-white/55 underline">Discard</button>}
      </div>

      {message && <p role="status" className="text-sm text-emerald-300">{message}</p>}
      {error && <p role="alert" className="rounded-lg border border-rose-400/20 bg-rose-400/[0.06] p-3 text-sm text-rose-200">{error}</p>}
      {recoveryError && <div role="alert" className="rounded-lg border border-rose-400/20 bg-rose-400/[0.06] p-3 text-sm text-rose-200">
        <p>{recoveryError}</p><button type="button" disabled={busy} className="mt-2 underline" onClick={() => { try { clearRecovery(); } catch { setStorageIssue("Browser session storage is unavailable. Enable it before saving."); } }}>Clear unreadable recovery</button>
      </div>}
      {!pending && outstanding.length > 0 && <div className="rounded-lg border border-amber-300/20 bg-amber-300/[0.06] p-3 text-sm text-amber-100">
        <p>Recent marketing requests still processing or needing review:</p>
        {outstanding.map(item => <button key={item.requestId} type="button" disabled={busy || !recoveryReady || !!recoveryError} className="mt-2 block text-left underline" onClick={() => recoverOutstanding({ requestId: item.requestId, changes: item.changes })}>
          {item.saved} of {item.total} saved · {item.status.replaceAll("_", " ")} · {new Date(item.createdAt).toLocaleString()}
        </button>)}
        {outstandingGroups.map((group, index) => group.status === "CanLoadMore" && <button key={index} type="button" className="mt-2 block underline" onClick={() => group.loadMore(5)}>
          Load more {(["pending", "running", "needs review", "superseded"] as const)[index]} requests
        </button>)}
      </div>}
      {pending && <div data-testid="marketing-batch-recovery" role="status" className="rounded-lg border border-amber-300/20 bg-amber-300/[0.06] p-3 text-sm text-amber-100">
        {batch === undefined ? <p>Checking the saved request…</p> : batch === null ? <>
          <p>The save was not confirmed. Retrying uses the same request; it may already be processing.</p>
          <button type="button" disabled={busy} className="mt-2 underline" onClick={() => void submit(pending)}>Retry saved request</button>
          <button type="button" disabled={busy} className="ml-4 mt-2 underline" onClick={() => { try { clearRecovery(pending.requestId); setMessage("Review the current listings and customer site before making another change."); } catch { setError("Saved recovery information could not be cleared."); } }}>Review current listings</button>
        </> : batch.status === "synced" ? <>
          <p>Saved {batch.total} {batch.total === 1 ? "listing" : "listings"}; the customer basket is updated.</p>
          <button type="button" disabled={busy} className="mt-2 underline" onClick={() => { try { clearRecovery(pending.requestId); setMessage("The customer-site update is confirmed."); } catch { setError("Saved recovery information could not be cleared."); } }}>Done</button>
        </> : batch.status === "needs_review" && batch.errorKind === "conflict" ? <>
          <p>{batch.saved} of {batch.total} listings were saved; {batch.total - batch.saved} remain unsaved because a listing changed or disappeared. Review and reselect the remaining listings.</p>
          <details className="mt-2"><summary>View remaining listing IDs</summary><p className="mt-1 break-words">{pending.changes.slice(batch.saved).map(change => change.productId).join(", ")}</p></details>
          <button type="button" disabled={busy} className="mt-2 underline" onClick={() => { try { clearRecovery(pending.requestId); setMessage("Review the current listings; this request remains available until marked reviewed."); } catch { setError("Saved recovery information could not be cleared."); } }}>Review current listings</button>
          <button type="button" disabled={busy} className="ml-4 mt-2 underline" onClick={() => void finishReview(pending.requestId)}>Mark reviewed and close</button>
        </> : batch.status === "needs_review" ? <>
          <p>{batch.saved} of {batch.total} listings were saved; {batch.processed} were confirmed or reviewed. The batch could not be completed. Review the customer site before retrying.</p>
          <button type="button" disabled={busy} className="mt-2 underline" onClick={async () => { setBusy(true); try { const queued = await retryBatch({ requestId: pending.requestId }); setMessage(queued ? "Customer-site retry queued." : "The batch status changed; review its current status."); } catch { setError("The retry could not be queued. Review the customer site."); } finally { setBusy(false); } }}>Retry customer-site update</button>
        </> : batch.status === "superseded" ? <>
          <p>Some listings changed after this request. Review their current state before relying on the customer site.</p>
          <button type="button" disabled={busy} className="mt-2 underline" onClick={() => { try { clearRecovery(pending.requestId); setMessage("Review the current listings; this request remains available until marked reviewed."); } catch { setError("Saved recovery information could not be cleared."); } }}>Review current listings</button>
          <button type="button" disabled={busy} className="ml-4 mt-2 underline" onClick={() => void finishReview(pending.requestId)}>Mark reviewed and close</button>
        </> : <p>Saving {batch.saved} of {batch.total} listings; {batch.processed} confirmed or reviewed on the customer site.</p>}
      </div>}
      {status === "LoadingFirstPage" && <p className="py-8 text-center text-sm text-white/45">Loading imported listings…</p>}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {visible.map((item) => {
          const draft = pendingDrafts.get(String(item.productId)) ?? drafts[String(item.productId)];
          const selected = draft?.marketingOnly ?? item.marketingOnly;
          return (
            <article key={item.productId} className="min-w-0 overflow-hidden rounded-xl border border-white/10">
            <button
              type="button"
              disabled={busy || !!pending || !recoveryReady || !!recoveryError}
              data-marketing-listing={item.productId}
              aria-pressed={selected}
              aria-label={`${item.name}. ${selected ? "Marketing only" : "Not marketing only"}. Click to ${selected ? "remove tag" : "mark marketing only"}.`}
              onClick={() => toggle(item.productId, item.marketingOnly, item.updatedAt)}
              className={`group flex min-h-40 w-full min-w-0 flex-col border p-4 text-left transition ${selected ? "border-amber-300/55 bg-amber-300/[0.07] hover:bg-amber-300/[0.11]" : "border-transparent bg-white/[0.025] hover:bg-white/[0.05]"}`}
            >
              <div className="flex w-full items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="break-words text-sm font-medium leading-5 text-white/90">{item.name}</h3>
                  <p className="mt-2 text-[11px] text-white/45">Listing {item.productId} · {item.isPublished ? "Published" : "Not published"}</p>
                </div>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide ${selected ? "bg-amber-300/15 text-amber-200" : "bg-white/[0.06] text-white/45"}`}>
                  {selected ? "Marketing only" : "Bookable tag off"}
                </span>
              </div>
              <div className="mt-auto flex w-full items-end justify-between gap-3 pt-6">
                <span className="text-xs text-white/45">
                  {item.source === "manual" ? "Manual tag" : "Automatic catalogue match"}
                  {item.matchScore !== null ? ` · ${Math.round(item.matchScore * 100)}% match` : ""}
                </span>
                <span className={`rounded-full border px-3 py-1.5 text-xs ${selected ? "border-amber-200/60 text-amber-100" : "border-white/15 text-white/60 group-hover:border-white/30"}`}>
                  {selected ? "Click to untag" : "Click to tag"}
                </span>
              </div>
            </button>
            <button type="button" onClick={() => setSubstitutionProduct({ productId: item.productId, name: item.name })}
              aria-label={`Review substitutions for ${item.name}`}
              className="w-full border-t border-white/10 px-4 py-2 text-left text-xs text-amber-200 hover:bg-white/[0.08]">Review substitutions</button>
            </article>
          );
        })}
        {status !== "LoadingFirstPage" && !visible.length && <p className="col-span-full py-8 text-center text-sm text-white/45">No listings match this search and filter.</p>}
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
        <p className="text-xs text-white/40">Showing {results.length} imported listing{results.length === 1 ? "" : "s"} so far. New imports appear automatically.</p>
        {status === "CanLoadMore" && <button type="button" onClick={() => loadMore(24)} className="rounded-lg border border-white/15 px-4 py-2 text-xs text-white/70 hover:border-amber-200/60 hover:text-amber-100">Show more listings</button>}
        {status === "LoadingMore" && <span className="text-xs text-white/45">Loading more…</span>}
      </footer>
      {substitutionProduct && <StorefrontSubstitutionReview
        key={substitutionProduct.productId}
        productId={substitutionProduct.productId}
        listingName={substitutionProduct.name}
        onClose={() => setSubstitutionProduct(null)}
        onSaved={notice => { setMessage(notice); setError(""); setSubstitutionProduct(null); }}
      />}
    </section>
  );
}
