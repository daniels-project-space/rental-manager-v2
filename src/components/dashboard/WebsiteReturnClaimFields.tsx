"use client";

import { useCallback, useEffect, useState } from "react";

type ClaimBasis = "loss" | "severe_cosmetic_damage";
type ClaimDraft = {
  claimBasis: ClaimBasis | "";
  claimItemKey: string;
  claimEvidenceIds: string[];
  lateClaimReason: string;
  sendReviewRequest: boolean;
};
export type SavedReturnClaim = Partial<ClaimDraft> & {
  ownerClaimAuthorizedAt?: number;
  lateClaimPolicyVersion?: string;
};
type ClaimContext = {
  securityPolicyVersion?: string | null;
  depositAmount: number;
  depositHoldAmount?: number;
  replacementValue?: number;
  savedCardLimit?: number;
  lateRateNeedsReview?: boolean;
  lateQuote?: { amount: number } | null;
  returnDecision?: SavedReturnClaim | null;
};
type Evidence = { id: string; name: string; size: number };
type IssueItem = { key: string; title: string };
export type WebsiteReturnClaimOutcome = { kind: "damage" | "late"; amount: number; status: string };
const emptyDraft: ClaimDraft = { claimBasis: "", claimItemKey: "", claimEvidenceIds: [], lateClaimReason: "", sendReviewRequest: true };
const cashPolicies = new Set(["2026-10-refundable-deposit-v1", "2026-10-refundable-assessment-v2"]);
const setupPolicies = new Set(["2026-11-setup-intent-v1", "2026-11-immediate-claim-v2", "2026-11-immediate-claim-v3"]);

export function websiteReturnSecurity(context: ClaimContext | null) {
  const policy = context?.securityPolicyVersion ?? "";
  const cash = cashPolicies.has(policy);
  const setup = setupPolicies.has(policy);
  const savedCard = cash || setup || policy === "2026-10-saved-card-v1";
  return {
    cash, setup, savedCard,
    collectionLimit: savedCard && policy !== "2026-10-refundable-assessment-v2" ? context?.savedCardLimit ?? 0 : null,
    damageLimit: savedCard ? context?.replacementValue ?? 0 : (context?.depositAmount ?? 0) + (context?.depositHoldAmount ?? 0),
  };
}

const claimStatus: Record<string, string> = {
  paid: "Payment confirmed",
  requires_action: "Renter’s bank approval required. Payment is pending.",
  processing: "Payment status is being checked.",
  uncertain: "Payment status is being checked.",
  failed: "Payment did not complete.",
  notice_pending: "Itemised notice prepared.",
  notice_failed: "The notice failed. The card was not charged.",
};
const claimCurrency = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });

export function WebsiteReturnClaimOutcomes({ claims, combined }: { claims?: WebsiteReturnClaimOutcome[]; combined?: boolean }) {
  if (!claims?.length) return null;
  return <ul className="space-y-2 text-sm" aria-label="Website claim outcomes">{claims.map(row => {
    const label = row.kind === "late" ? "Late return claim" : combined ? "Combined damage, loss and late claim" : "Damage or loss claim";
    return <li key={row.kind}>{label} · {claimCurrency.format(row.amount)} · {claimStatus[row.status] ?? "Claim needs attention."}</li>;
  })}</ul>;
}

export function useWebsiteReturnClaim({
  context, damage, depositKept, chargeLate, issueItems, loadEvidence,
}: {
  context: ClaimContext | null;
  damage: number;
  depositKept: number;
  chargeLate: boolean;
  issueItems: IssueItem[];
  loadEvidence: () => Promise<Evidence[]>;
}) {
  const [draft, setDraft] = useState(emptyDraft);
  const [ownerCode, setOwnerCode] = useState("");
  const [evidence, setEvidence] = useState<Evidence[] | null>(null);
  const [evidenceError, setEvidenceError] = useState(false);
  const [evidenceRefresh, setEvidenceRefresh] = useState(0);
  const { cash, setup, savedCard } = websiteReturnSecurity(context);
  const late = chargeLate ? context?.lateQuote?.amount ?? 0 : 0;
  const saved = context?.returnDecision;
  const savedAuthorization = Number.isSafeInteger(saved?.ownerClaimAuthorizedAt) && (saved?.ownerClaimAuthorizedAt ?? 0) > 0;
  const legacyDecision = !!saved && saved.lateClaimPolicyVersion !== "owner-claim-v1";
  const needsItem = damage > 0;
  const needsBasis = setup && needsItem;
  const holdClaim = !savedCard && (context?.depositHoldAmount ?? 0) > 0 && damage > 0;
  const needsEvidence = holdClaim || savedCard && (damage > (cash ? depositKept : 0) || late > 0);
  const hasClaim = needsItem || depositKept > 0 || late > 0;
  const needsOwnerCode = hasClaim && !savedAuthorization;
  const canAttachSavedEvidence = !!saved && savedAuthorization && !saved.claimEvidenceIds?.length &&
    (holdClaim || late > 0 && damage === 0 && depositKept === 0);
  const canPickSavedItem = !!saved && savedAuthorization && holdClaim && !saved.claimItemKey;

  const restore = useCallback((decision: SavedReturnClaim) => {
    setDraft({
      claimBasis: decision.claimBasis ?? "", claimItemKey: decision.claimItemKey ?? "",
      claimEvidenceIds: decision.claimEvidenceIds ?? [], lateClaimReason: decision.lateClaimReason ?? "",
      sendReviewRequest: decision.sendReviewRequest ?? true,
    });
    setOwnerCode("");
  }, []);
  const update = (patch: Partial<ClaimDraft>) => setDraft(previous => ({ ...previous, ...patch }));
  useEffect(() => {
    if (!needsEvidence) return;
    let active = true;
    setEvidenceError(false);
    loadEvidence().then(files => { if (active) setEvidence(files); }).catch(() => { if (active) setEvidenceError(true); });
    return () => { active = false; };
  }, [needsEvidence, loadEvidence, evidenceRefresh]);
  const selectedEvidence = evidence?.filter(file => draft.claimEvidenceIds.includes(file.id)) ?? [];
  const evidenceBytes = selectedEvidence.reduce((sum, file) => sum + file.size, 0);
  const itemKey = issueItems.some(item => item.key === draft.claimItemKey) ? draft.claimItemKey : undefined;
  const valid = (!needsItem || !!itemKey || !!saved && !holdClaim && !saved.claimItemKey) &&
    (!needsBasis || !!draft.claimBasis) &&
    (!late || (!context?.lateRateNeedsReview || !!saved) && (legacyDecision || draft.lateClaimReason.trim().length >= 10)) &&
    (!needsEvidence || !evidenceError && selectedEvidence.length > 0 && selectedEvidence.length === draft.claimEvidenceIds.length &&
      draft.claimEvidenceIds.length <= 5 && evidenceBytes <= 12 * 1024 * 1024);
  const fields = {
    claimBasis: needsBasis && draft.claimBasis ? draft.claimBasis : undefined,
    claimItemKey: needsItem ? itemKey : undefined,
    claimEvidenceIds: needsEvidence && draft.claimEvidenceIds.length ? draft.claimEvidenceIds : undefined,
    lateClaimReason: late > 0 ? draft.lateClaimReason.trim() || undefined : undefined,
    sendReviewRequest: draft.sendReviewRequest,
  };
  return {
    draft, update, restore, ownerCode, setOwnerCode, needsOwnerCode, hasClaim, needsItem, needsBasis, needsEvidence,
    canAttachSavedEvidence, canPickSavedItem, evidence, evidenceBytes, evidenceError,
    refreshEvidence: () => setEvidenceRefresh(count => count + 1), itemKey, late,
    legacyDecision, valid, fields,
  };
}

export function WebsiteReturnClaimFields({
  claim, issueItems, frozen, busy, showOwnerCode, bookingId,
}: {
  claim: ReturnType<typeof useWebsiteReturnClaim>;
  issueItems: IssueItem[];
  frozen: boolean;
  busy: boolean;
  showOwnerCode: boolean;
  bookingId?: string;
}) {
  const { draft, update } = claim;
  const fieldClass = "mt-1 w-full rounded-lg border border-white/15 bg-[#17191f] p-2 text-white";
  return <section className="space-y-3 rounded-xl border border-white/10 p-4 text-sm">
    {claim.needsItem && <label className="block">Affected item
      <select className={fieldClass} value={claim.itemKey ?? ""} disabled={busy || frozen && !claim.canPickSavedItem} onChange={event => update({ claimItemKey: event.target.value })}>
        <option value="">Select inspected item</option>
        {issueItems.map(item => <option key={item.key} value={item.key}>{item.title}</option>)}
      </select>
    </label>}
    {claim.needsBasis && <label className="block">Claim basis
      <select className={fieldClass} value={draft.claimBasis} disabled={busy || frozen} onChange={event => update({ claimBasis: event.target.value as ClaimDraft["claimBasis"] })}>
        <option value="">Choose claim basis</option>
        <option value="loss">Lost or unreturned item</option>
        <option value="severe_cosmetic_damage">Severe permanent cosmetic damage</option>
      </select>
    </label>}
    {claim.late > 0 && !claim.legacyDecision && <label className="block">Reason for claiming the late amount
      <textarea className={fieldClass} value={draft.lateClaimReason} maxLength={2000} disabled={busy || frozen} onChange={event => update({ lateClaimReason: event.target.value })}/>
    </label>}
    {claim.needsEvidence && <fieldset className="space-y-2">
      <legend>Evidence from this rental’s Website chat</legend>
      {claim.evidenceError ? <p role="status">Evidence could not be loaded. Check access to the Website rental chat.</p> :
        claim.evidence === null ? <p role="status">Loading evidence…</p> :
          claim.evidence.length === 0 && <p>Attach supporting files to this rental’s Website chat, then refresh.</p>}
      {claim.evidence?.map(file => <label key={file.id} className="flex items-center gap-2">
        <input type="checkbox" checked={draft.claimEvidenceIds.includes(file.id)} disabled={busy || frozen && !claim.canAttachSavedEvidence}
          onChange={event => update({ claimEvidenceIds: event.target.checked ? [...draft.claimEvidenceIds, file.id] : draft.claimEvidenceIds.filter(id => id !== file.id) })}/>
        {file.name}
      </label>)}
      <p>Choose up to five files, with a combined size of 12 MB or less.</p>
      {(draft.claimEvidenceIds.length > 5 || claim.evidenceBytes > 12 * 1024 * 1024) && <p role="alert">Reduce the number or size of the selected files.</p>}
      {bookingId && <a className="block underline" target="_blank" rel="noreferrer" href={`https://dbcinemarentals.com/admin?rental=${encodeURIComponent(bookingId)}#messages`}>Open this rental’s Website chat</a>}
      <button type="button" className="underline" disabled={busy} onClick={claim.refreshEvidence}>Refresh evidence</button>
    </fieldset>}
    <label className="flex items-center gap-2"><input type="checkbox" checked={draft.sendReviewRequest} disabled={busy || frozen}
      onChange={event => update({ sendReviewRequest: event.target.checked })}/>Send a rental review request</label>
    {showOwnerCode && claim.needsOwnerCode && <label className="block">Website owner claim code
      <input className={fieldClass} type="password" autoComplete="off" disabled={busy} value={claim.ownerCode} onChange={event => claim.setOwnerCode(event.target.value)}/>
    </label>}
    {showOwnerCode && claim.hasClaim && <p>Confirming can retain the reviewed deposit amount or attempt the authorised card claim under this rental’s signed terms.</p>}
  </section>;
}
