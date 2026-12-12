import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { legacyRenterDraftSuppressed } from "./hm_draft_pilot";

const on = { HM_DRAFT_WRITE_ENABLED: "true" };

describe("legacy drafter stands down for the leo pilot", () => {
  it("suppresses only leo, and only while Hygglo Manager drafting is exactly on", () => {
    expect(legacyRenterDraftSuppressed("leo", "thread-1", on)).toBe(true);
    expect(legacyRenterDraftSuppressed(" Leo ", "thread-1", on)).toBe(true);
    expect(legacyRenterDraftSuppressed("diogo", "thread-1", on)).toBe(false);
    expect(legacyRenterDraftSuppressed("dbcinema", "thread-1", on)).toBe(false);
    expect(legacyRenterDraftSuppressed("", "thread-1", on)).toBe(false);
    expect(legacyRenterDraftSuppressed(null, "thread-1", on)).toBe(false);
    for (const flag of [undefined, "", "false", "TRUE", "1", "yes"]) {
      expect(legacyRenterDraftSuppressed("leo", "thread-1", { HM_DRAFT_WRITE_ENABLED: flag })).toBe(false);
    }
  });

  it("leaves lab probes on the legacy engine", () => {
    expect(legacyRenterDraftSuppressed("leo", "__probe__thread", on)).toBe(false);
  });

  it("is wired into the legacy route before drafting, and into the inbox pre-generation path", () => {
    const route = readFileSync(new URL("../../src/app/api/renter-bot-draft/route.ts", import.meta.url), "utf8");
    const assigned = route.indexOf("account_slug = rc?.account_slug");
    expect(assigned).toBeGreaterThan(0);
    expect(route.slice(assigned, assigned + 700)).toContain("legacyRenterDraftSuppressed(account_slug, thread_id)");
    expect(route).toContain("hygglo_manager_draft_active");

    const actions = readFileSync(new URL("../replyInbox_actions.ts", import.meta.url), "utf8");
    expect(actions).toContain("legacyRenterDraftSuppressed(c.account_slug, thread_id)");
    expect(actions).toContain('reason: "hygglo_manager_draft_active"');

    const inbox = readFileSync(new URL("../replyInbox.ts", import.meta.url), "utf8");
    expect(inbox).toContain("legacyRenterDraftSuppressed(c.account_slug, c.thread_id)");
  });
});
