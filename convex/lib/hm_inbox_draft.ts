/**
 * Project a pending Hygglo Manager draft onto the Reply Inbox preview.
 * The HTTP route writes only `renter_bot_drafts`. The inbox reads that row
 * when it matches the latest inbound message, so the existing preview and
 * human Send click can use it. Legacy conversation drafts are left as they
 * are when no matching Manager draft exists.
 */
import type { QueryCtx } from "../_generated/server";
import { HM_DRAFT_AUTHOR } from "./hm_draft_pilot";

export type HmDraftPreview = {
  thread_id: string;
  account_slug: string;
  last_inbound_message_id: string;
  draft_text: string;
  generated_at: number;
  draft_confidence?: number;
  status: string;
  generated_by?: string;
};

type DraftCarrier = {
  ai_draft_text?: string;
  ai_draft_for_message_id?: string;
  ai_draft_context_key?: string;
  ai_draft_epoch?: number;
  ai_draft_generated_at?: number;
  ai_draft_confidence?: number | null;
  ai_draft_flags?: unknown;
  ai_draft_evidence?: unknown;
  ai_draft_review?: unknown;
};

export type HmDraftScope = {
  thread_id: string;
  account: string | null;
  message_id: string | null | undefined;
  context_key: string;
  epoch: number;
};

export function hmInboxDraftSource<T extends DraftCarrier | null>(
  conv: T,
  draft: HmDraftPreview | null,
  scope: HmDraftScope,
): T & DraftCarrier {
  if (!draft || draft.status !== "pending" || draft.generated_by !== HM_DRAFT_AUTHOR) return conv as T & DraftCarrier;
  if (!scope.message_id || draft.last_inbound_message_id !== scope.message_id) return conv as T & DraftCarrier;
  if (draft.thread_id !== scope.thread_id) return conv as T & DraftCarrier;
  if (scope.account && draft.account_slug !== scope.account) return conv as T & DraftCarrier;
  if (!draft.draft_text.trim()) return conv as T & DraftCarrier;
  if (!Number.isFinite(draft.generated_at) || draft.generated_at <= 0) return conv as T & DraftCarrier;
  return {
    ...(conv ?? {}),
    ai_draft_text: draft.draft_text,
    ai_draft_for_message_id: scope.message_id,
    ai_draft_context_key: scope.context_key,
    ai_draft_epoch: scope.epoch,
    ai_draft_generated_at: draft.generated_at,
    ai_draft_confidence: draft.draft_confidence,
    ai_draft_flags: undefined,
    ai_draft_evidence: undefined,
    ai_draft_review: undefined,
  } as T & DraftCarrier;
}

/** Pending Manager draft for this thread's latest inbound message, if any. */
export async function loadPendingHmDraft(
  ctx: { db: QueryCtx["db"] },
  threadId: string,
  messageId: string | null | undefined,
): Promise<HmDraftPreview | null> {
  if (!messageId) return null;
  const rows = await ctx.db
    .query("renter_bot_drafts")
    .withIndex("by_last_inbound", (q) => q.eq("last_inbound_message_id", messageId))
    .take(8);
  const row = rows.find((candidate) =>
    candidate.thread_id === threadId
    && candidate.status === "pending"
    && candidate.generated_by === HM_DRAFT_AUTHOR
    && candidate.draft_text.trim());
  return row ?? null;
}
