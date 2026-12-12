import { describe, expect, it } from "vitest";
import { currentDraftApproval } from "./draft_review";
import { hmInboxDraftSource, type HmDraftPreview } from "./hm_inbox_draft";

const scope = { thread_id: "thread-1", account: "leo", message_id: "msg-2", context_key: "ctx", epoch: 4 };
const draft: HmDraftPreview = {
  thread_id: "thread-1", account_slug: "leo", last_inbound_message_id: "msg-2",
  draft_text: "The kit is free that weekend.", generated_at: 1_700_000_000_000,
  draft_confidence: 0.8, status: "pending", generated_by: "hygglo-manager",
};

describe("Reply Inbox projection of a Hygglo Manager draft", () => {
  it("replaces a legacy preview when the pending draft matches the latest inbound", () => {
    const legacy = {
      ai_draft_text: "old legacy draft", ai_draft_for_message_id: "msg-1", ai_draft_evidence: { secret: true },
      ai_draft_review: { reason: "needs_human:old" },
    };
    const source = hmInboxDraftSource(legacy, draft, scope);
    expect(source.ai_draft_text).toBe(draft.draft_text);
    expect(source.ai_draft_evidence).toBeUndefined();
    expect(source.ai_draft_review).toBeUndefined();
    expect(currentDraftApproval({
      ai_draft_text: source.ai_draft_text,
      ai_draft_for_message_id: source.ai_draft_for_message_id,
      ai_draft_context_key: source.ai_draft_context_key,
      ai_draft_epoch: source.ai_draft_epoch,
      ai_draft_generated_at: source.ai_draft_generated_at,
    }, scope)).toEqual({
      message_id: "msg-2", context_key: "ctx", epoch: 4, generated_at: draft.generated_at,
    });
  });

  it("leaves other accounts and non-matching rows on the legacy preview", () => {
    const legacy = { ai_draft_text: "diogo legacy", ai_draft_evidence: { kept: true } };
    expect(hmInboxDraftSource(legacy, { ...draft, account_slug: "diogo" }, scope)).toBe(legacy);
    expect(hmInboxDraftSource(legacy, { ...draft, last_inbound_message_id: "msg-1" }, scope)).toBe(legacy);
    expect(hmInboxDraftSource(legacy, { ...draft, status: "sent" }, scope)).toBe(legacy);
    expect(hmInboxDraftSource(legacy, { ...draft, generated_by: "renter-bot-v1" }, scope)).toBe(legacy);
    expect(hmInboxDraftSource(legacy, null, scope)).toBe(legacy);
  });
});
