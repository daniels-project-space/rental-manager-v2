"use client";

import { useDeferredValue, useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";

type Review = FunctionReturnType<typeof api.hygglo_products.storefrontSubstitutionReview>;
type Rule = FunctionArgs<typeof api.hygglo_products.saveStorefrontSubstitutionReview>["rules"][number];
type StockFact = NonNullable<FunctionReturnType<typeof api.hygglo_products.storefrontSubstitutionStock>["selected"]>;
type Draft = {
  original: "missing" | Id<"items"> | "";
  excerpt: string;
  replacement: Id<"items"> | "";
  quantity: string;
  price: string;
  size: string;
  weights: Record<string, string>;
  extensions: string;
};

const inputClass = "mt-1 w-full rounded-md border border-white/15 bg-[#111217] px-2.5 py-2 text-sm text-white";
const buttonClass = "rounded-lg border border-white/20 px-3 py-2 text-xs text-white/80 hover:bg-white/10 disabled:opacity-40";
const primaryClass = "rounded-lg bg-amber-200 px-3 py-2 text-xs font-semibold text-[#161412] hover:bg-amber-100 disabled:opacity-40";
const labelClass = "block text-xs text-white/65";
const pounds = (pence: number) => (pence / 100).toFixed(2);
const blankDraft = (): Draft => ({ original: "", excerpt: "", replacement: "", quantity: "1", price: "", size: "", weights: {}, extensions: "" });

function penceFromInput(raw: string) {
  const match = /^(-?)([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(raw.trim());
  if (!match) return null;
  const amount = (Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"))) * (match[1] ? -1 : 1);
  return Number.isSafeInteger(amount) && Math.abs(amount) <= 100_000_000 ? amount : null;
}

function draftFromRule(rule: Rule): Draft {
  return {
    original: "masterItemId" in rule.original ? rule.original.masterItemId : "missing",
    excerpt: "sellerExcerpt" in rule.original ? rule.original.sellerExcerpt : "",
    replacement: rule.replacementMasterItemId,
    quantity: String(rule.quantityPerKit),
    price: pounds(rule.priceAdjustmentPence),
    size: String(rule.replacementSizeScore),
    weights: Object.fromEntries(rule.weights.map(weight => [weight.masterItemId, String(weight.weightGrams)])),
    extensions: rule.extensionAdjustmentPence?.map(pounds).join("\n") ?? "",
  };
}

function ruleLabel(rule: Rule, facts: Map<string, StockFact>) {
  const original = "masterItemId" in rule.original
    ? facts.get(rule.original.masterItemId)?.name ?? "Original stock record unavailable"
    : rule.original.sellerExcerpt;
  const replacement = facts.get(rule.replacementMasterItemId)?.name ?? "Replacement stock record unavailable";
  return `${original} → ${replacement}`;
}

function exportableRule(review: Review, productId: number, rule: Rule) {
  const original = "masterItemId" in rule.original ? rule.original.masterItemId : `declared:product-${productId}`;
  return review.exportableOptions.some(option => option.originalMasterItemId === original && option.replacementMasterItemId === rule.replacementMasterItemId);
}

export function StorefrontSubstitutionReview({ productId, listingName, onClose, onSaved }: {
  productId: number;
  listingName: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const review = useQuery(api.hygglo_products.storefrontSubstitutionReview, { productId });
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="substitution-review-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
      className="m-auto max-h-[90vh] w-[min(94vw,640px)] overflow-auto rounded-2xl border border-white/15 bg-[#18191d] p-5 text-white shadow-2xl backdrop:bg-black/70"
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div>
          <h3 id="substitution-review-title" className="text-lg font-semibold">Review substitutions</h3>
          <p className="text-sm text-white/55">{listingName} · Listing {productId}</p>
        </div>
        <button type="button" className={buttonClass} onClick={onClose}>Close</button>
      </div>
      {review ? <ReviewForm key={productId} current={review} productId={productId} onSaved={onSaved} />
        : <p role="status" className="text-sm text-white/55">Checking listing and stock facts…</p>}
    </dialog>
  );
}

function ReviewForm({ productId, current, onSaved }: { productId: number; current: Review; onSaved: (message: string) => void }) {
  const save = useMutation(api.hygglo_products.saveStorefrontSubstitutionReview);
  const revoke = useMutation(api.hygglo_products.revokeStorefrontSubstitutionRule);
  const [basis, setBasis] = useState(current);
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState(blankDraft);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const term = useDeferredValue(search.trim());
  const candidates = useQuery(api.hygglo_products.storefrontSubstitutionStock, editing !== null && term.length >= 2 ? { search: term } : "skip");
  const selected = useQuery(api.hygglo_products.storefrontSubstitutionStock, draft.replacement ? { masterItemId: draft.replacement } : "skip");
  const replacement = selected?.selected;
  const byId = new Map(current.stockFacts.map(fact => [String(fact.masterItemId), fact]));
  const stale = basis.revision !== current.revision || basis.snapshotFingerprint !== current.snapshotFingerprint;
  const gaps = (current.coverage?.missing.length ?? 0) + (current.coverage?.unresolved.length ?? 0);
  const canReviewMissing = current.coverage?.structured === true && gaps === 1 && !!current.publicUrl && !!current.sourceDescription;
  const canReview = current.published && !current.marketingOnly && current.components.length > 0;
  const quantity = Number(draft.quantity);
  const price = penceFromInput(draft.price);
  const size = Number(draft.size);
  const mappedOriginal = current.components.find(component => component.masterItemId === draft.original);
  const retainedReplacement = current.components.find(component => component.masterItemId === draft.replacement)?.qty ?? 0;
  const weightIds = [...new Set([...current.components.map(component => component.masterItemId), ...(replacement ? [String(replacement.masterItemId)] : [])])];
  const weightValue = (id: string) => draft.weights[id] ?? String((replacement?.masterItemId === id ? replacement : byId.get(id))?.weightGrams ?? "");
  const weights = weightIds.map(id => ({ masterItemId: id as Id<"items">, weightGrams: Number(weightValue(id)) }));
  const schedule = draft.extensions.trim() ? draft.extensions.trim().split(/\r?\n/).map(penceFromInput) : undefined;
  const originalValid = draft.original === "missing"
    ? canReviewMissing && draft.excerpt.trim().length >= 10 && current.sourceDescription?.includes(draft.excerpt.trim())
    : current.originalMappingComplete && mappedOriginal && mappedOriginal.qty >= quantity;
  const retainedStockValid = current.components.every(component => {
    const retained = component.qty - (component.masterItemId === draft.original ? quantity : 0);
    return retained <= 0 || (component.active && component.quantityOwned >= retained && component.replacementCost > 0);
  });
  const unreviewedOthers = basis.reviewedRules.some((rule, index) => index !== editing && !exportableRule(current, productId, rule));
  const valid = canReview && !stale && !unreviewedOthers && retainedStockValid && !!originalValid && !!replacement?.active && replacement.masterItemId !== draft.original &&
    typeof replacement.replacementCost === "number" && replacement.replacementCost > 0 &&
    Number.isSafeInteger(replacement.quantityOwned) && replacement.quantityOwned >= retainedReplacement + quantity &&
    Number.isSafeInteger(quantity) && quantity > 0 && price !== null && Number.isSafeInteger(size) && size >= 1 && size <= 5 &&
    weights.every(weight => Number.isSafeInteger(weight.weightGrams) && weight.weightGrams > 0) &&
    (!schedule || schedule.length === 30 && schedule.every(amount => amount !== null));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft(previous => ({ ...previous, [key]: value }));

  function edit(index: number) {
    setEditing(index);
    setDraft(index < 0 ? blankDraft() : draftFromRule(basis.reviewedRules[index]));
    setSearch("");
    setError("");
  }

  async function submit(rules: Rule[]) {
    if (busy || stale) return;
    setBusy(true);
    setError("");
    try {
      await save({ productId, expectedRevision: basis.revision, ...(rules.length ? { expectedSnapshotFingerprint: basis.snapshotFingerprint } : {}), rules });
      onSaved(rules.length
        ? "Substitution review saved in Rental Manager. The customer site still needs to sync and check stock for the dates."
        : "Substitution approval revoked in Rental Manager. The customer site updates on its next catalogue sync.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The substitution review could not be saved.");
    } finally { setBusy(false); }
  }

  async function revokeRule(ruleIndex: number) {
    if (busy || stale) return;
    setBusy(true);
    setError("");
    try {
      await revoke({ productId, ruleIndex, expectedRevision: basis.revision });
      onSaved("Substitution approval revoked in Rental Manager. The customer site updates on its next catalogue sync.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The substitution could not be revoked.");
    } finally { setBusy(false); }
  }

  function approve() {
    if (!valid || !replacement || price === null || editing === null || !draft.original) return;
    const rule: Rule = {
      original: draft.original === "missing" ? { sellerExcerpt: draft.excerpt.trim() } : { masterItemId: draft.original },
      replacementMasterItemId: replacement.masterItemId, quantityPerKit: quantity,
      priceAdjustmentPence: price, replacementSizeScore: size, weights,
      ...(schedule ? { extensionAdjustmentPence: schedule as number[] } : {}),
    };
    void submit(editing < 0 ? [...basis.reviewedRules, rule] : basis.reviewedRules.map((previous, index) => index === editing ? rule : previous));
  }

  function reload() {
    setBasis(current);
    setEditing(null);
    setDraft(blankDraft());
    setError("");
  }

  return (
    <div className="space-y-4">
      {stale && <div role="alert" className="rounded-lg border border-amber-300/30 p-3 text-xs text-amber-100">
        The seller listing or review changed. Reload the evidence before saving.
        <button className={buttonClass + " ml-2"} type="button" onClick={reload}>Reload evidence</button>
      </div>}
      {!canReview && <p role="status" className="text-sm text-amber-200">Approvals require a published DB Cinema listing with mapped stock and the marketing-only tag cleared.</p>}
      <section aria-label="Source and kit coverage" className="space-y-2 rounded-lg border border-white/10 p-3 text-xs text-white/65">
        <strong className="block text-white/90">Seller evidence and current kit</strong>
        {current.publicUrl && <a className="text-amber-200 underline" href={current.publicUrl} target="_blank" rel="noreferrer">Open the seller listing</a>}
        {current.sourceDescription && <details><summary className="cursor-pointer">Read seller equipment text</summary><p className="mt-2 whitespace-pre-wrap break-words">{current.sourceDescription}</p></details>}
        {current.components.map(component => <p key={component.masterItemId}>{component.qty}× {component.name}</p>)}
        {current.coverage?.missing.map(component => <p key={component.item_id} className="text-amber-200">Missing: {component.qty}× {component.name}</p>)}
        {current.coverage?.unresolved.map((line, index) => <p key={index} className="text-amber-200">Unresolved: {line}</p>)}
        {!current.originalMappingComplete && !canReviewMissing && <p role="status">Approve a substitution only after all other required kit parts are identified.</p>}
      </section>
      {basis.reviewedRules.length > 0 && <section aria-label="Approved substitutions" className="space-y-2">
        {basis.reviewedRules.map((rule, index) => {
          const exportable = exportableRule(current, productId, rule);
          return <div key={index} className="rounded-lg border border-white/10 p-3">
            <p className="break-words text-sm">{ruleLabel(rule, byId)}</p>
            <p className="mt-1 text-xs text-white/55">{exportable ? "Eligible for the next catalogue sync" : current.reviewMatchesSource ? "Paused: inventory or delivery facts changed" : "Paused: seller evidence changed"}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={buttonClass} disabled={busy || stale || !canReview} onClick={() => edit(index)}>Edit and review again</button>
              <button type="button" className={buttonClass} disabled={busy || stale} onClick={() => void revokeRule(index)}>Revoke this rule</button>
            </div>
          </div>;
        })}
        {basis.reviewedRules.length > 1 && <button type="button" className={buttonClass} disabled={busy || stale} onClick={() => void submit([])}>Revoke all rules</button>}
      </section>}
      {editing === null && <button type="button" className={buttonClass} disabled={busy || stale || !canReview || (!current.originalMappingComplete && !canReviewMissing)} onClick={() => edit(-1)}>Add substitution</button>}
      {editing !== null && <form className="space-y-3 rounded-lg border border-white/10 p-3" onSubmit={event => { event.preventDefault(); approve(); }}>
        <label className={labelClass}>Original component
          <select className={inputClass} value={draft.original} onChange={event => set("original", event.target.value as Draft["original"])}>
            <option value="">Choose exact original</option>
            {current.originalMappingComplete && current.components.map(component => <option key={component.masterItemId} value={component.masterItemId}>{component.qty}× {component.name}</option>)}
            {canReviewMissing && <option value="missing">Sole missing component from seller text</option>}
          </select>
        </label>
        {draft.original === "missing" && <label className={labelClass}>Exact seller equipment line
          <input className={inputClass} maxLength={200} value={draft.excerpt} onChange={event => set("excerpt", event.target.value)} />
        </label>}
        <label className={labelClass}>Search owned replacement inventory
          <input className={inputClass} maxLength={80} value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        {term.length >= 2 && <div className="flex flex-wrap gap-2" aria-label="Replacement stock results">
          {candidates?.matches.filter(match => match.masterItemId !== draft.original).map(match => <button
            key={match.masterItemId} className={buttonClass} type="button" aria-pressed={draft.replacement === match.masterItemId}
            onClick={() => { set("replacement", match.masterItemId); set("size", String(match.sizeScore ?? "")); setSearch(""); }}
          >{match.name} · {match.quantityOwned} owned</button>)}
          {!candidates && <p className="text-xs text-white/55" role="status">Searching owned inventory…</p>}
          {candidates && !candidates.matches.length && <p className="text-xs text-white/55">No active owned stock matched.</p>}
        </div>}
        {draft.replacement && <p className="text-xs text-white/65">
          {replacement ? `${replacement.name} · ${replacement.quantityOwned} owned · ${replacement.mount ?? replacement.kind} · ${replacement.replacementCost == null ? "replacement value missing" : `£${replacement.replacementCost} replacement value`}`
            : selected ? "The selected stock record is no longer available." : "Checking selected equipment…"}
        </p>}
        <div className="grid gap-2 sm:grid-cols-3">
          <label className={labelClass}>Units per kit<input className={inputClass} inputMode="numeric" value={draft.quantity} onChange={event => set("quantity", event.target.value)} /></label>
          <label className={labelClass}>Price change (£)<input className={inputClass} inputMode="decimal" value={draft.price} onChange={event => set("price", event.target.value)} placeholder="e.g. 5.00 or -5.00" /></label>
          <label className={labelClass}>Delivery size (1–5)<input className={inputClass} inputMode="numeric" value={draft.size} onChange={event => set("size", event.target.value)} /></label>
        </div>
        <fieldset className="grid gap-2 sm:grid-cols-2"><legend className="mt-2 text-xs text-white/65">Checked per-unit weights (grams)</legend>
          {weightIds.map(id => <label className={labelClass} key={id}>{(replacement?.masterItemId === id ? replacement : byId.get(id))?.name ?? id}
            <input className={inputClass} inputMode="numeric" value={weightValue(id)} onChange={event => set("weights", { ...draft.weights, [id]: event.target.value })} />
          </label>)}
        </fieldset>
        <details open={!!draft.extensions || undefined}><summary className="cursor-pointer text-xs text-white/65">Optional extension price schedule</summary>
          <label className={labelClass}>Days 1–30, one GBP adjustment per line<textarea className={inputClass} rows={4} value={draft.extensions} onChange={event => set("extensions", event.target.value)} /></label>
        </details>
        <p className="text-xs text-white/55">Only approve after checking fit, quantity, value and packed weight. Date availability is checked separately.</p>
        {draft.original && !retainedStockValid && <p role="status" className="text-xs text-amber-200">A retained kit component lacks enough owned stock or a replacement value.</p>}
        {unreviewedOthers && <p role="status" className="text-xs text-amber-200">Revoke the other paused rules before approving this change. Their evidence needs a separate review.</p>}
        <div className="sticky bottom-0 flex flex-wrap gap-2 border-t border-white/10 bg-[#18191d] py-2">
          <button type="submit" className={primaryClass} disabled={!valid || busy}>{busy ? "Saving…" : "Approve substitution"}</button>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => setEditing(null)}>Discard draft</button>
        </div>
      </form>}
      {error && <p role="alert" className="rounded-lg border border-rose-400/20 p-3 text-sm text-rose-200">{error}</p>}
    </div>
  );
}
