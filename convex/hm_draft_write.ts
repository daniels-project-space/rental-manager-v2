/**
 * Hygglo Manager draft write (v1). PRIVATE, DRAFT-ONLY transport.
 *
 * POST /hygglo-manager/draft-write
 *   Authorization: Bearer <token>
 *   body: { version: 1, account, thread_id, last_inbound_message_id, last_inbound_at, draft_text, ... }
 *
 * Writes ONLY to `renter_bot_drafts`. A pending row whose last inbound message
 * matches the thread shows in the existing Reply Inbox. The human Send click
 * stays on sendManualRenterMessage. This file does not import the automated
 * send module, and AUTOMATED_MESSAGE_SEND_DISABLED is untouched.
 *
 * Idempotent on (thread_id, last_inbound_message_id): replaying the same key
 * keeps the one existing row. A different inbound message on the same thread
 * expires older pending drafts, then inserts one new pending draft.
 *
 * Auth and kill switch (fail closed), same shape as convex/hm_stock_read.ts:
 *   - HM_DRAFT_WRITE_TOKEN_SHA256: comma-separated hex SHA-256 digests. The
 *     bearer token itself is never stored.
 *   - HM_DRAFT_WRITE_ENABLED must equal "true", otherwise every call returns 503.
 *   - Missing or wrong bearer token returns 401.
 *   - Any method other than POST returns 405.
 */
import { httpAction, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { isValidIntent, isValidStage } from "./lib/renter_bot_intents";
import { HM_DRAFT_AUTHOR, HM_DRAFT_WRITE_ENABLED_ENV } from "./lib/hm_draft_pilot";

export const HM_ACCOUNTS = ["leo", "diogo", "dbcinema"] as const;
type HmAccount = (typeof HM_ACCOUNTS)[number];
const TOKEN_ENV = "HM_DRAFT_WRITE_TOKEN_SHA256";
const MAX_BODY_BYTES = 12_000;
const MAX_DRAFT_CHARS = 4_000;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,79}$/;
const EARLIEST_INBOUND_AT = Date.UTC(2020, 0, 1);

const isAccount = (value: unknown): value is HmAccount =>
  typeof value === "string" && (HM_ACCOUNTS as readonly string[]).includes(value);

export type DraftWriteArgs = {
  account_slug: HmAccount;
  thread_id: string;
  last_inbound_message_id: string;
  last_inbound_at: number;
  draft_text: string;
  draft_intent: string;
  draft_stage?: string;
  draft_confidence: number;
  needs_human: boolean;
  needs_human_reason?: string;
  model_id: string;
};

const ALLOWED_KEYS = [
  "version", "account", "thread_id", "last_inbound_message_id", "last_inbound_at",
  "draft_text", "draft_intent", "draft_stage", "draft_confidence", "needs_human",
  "needs_human_reason", "model_id",
];

/** Validates the request body. Unknown keys are rejected. */
export function parseRequest(input: unknown, now = Date.now()): { args: DraftWriteArgs } | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "invalid_request" };
  const body = input as Record<string, unknown>;
  if (body.version !== 1) return { error: "invalid_request" };
  if (Object.keys(body).some((key) => !ALLOWED_KEYS.includes(key))) return { error: "invalid_request" };
  if (!isAccount(body.account)) return { error: "invalid_account" };
  if (typeof body.thread_id !== "string" || !ID.test(body.thread_id)) return { error: "invalid_thread" };
  if (typeof body.last_inbound_message_id !== "string" || !ID.test(body.last_inbound_message_id)) return { error: "invalid_message" };
  if (typeof body.last_inbound_at !== "number" || !Number.isSafeInteger(body.last_inbound_at)
    || body.last_inbound_at < EARLIEST_INBOUND_AT || body.last_inbound_at > now + 86_400_000) return { error: "invalid_message" };
  const needsHuman = body.needs_human === undefined ? false : body.needs_human;
  if (typeof needsHuman !== "boolean") return { error: "invalid_request" };
  if (typeof body.draft_text !== "string" || body.draft_text.length > MAX_DRAFT_CHARS) return { error: "invalid_draft" };
  if (!needsHuman && !body.draft_text.trim()) return { error: "invalid_draft" };
  if (body.draft_intent !== undefined && (typeof body.draft_intent !== "string" || !isValidIntent(body.draft_intent))) return { error: "invalid_intent" };
  if (body.draft_stage !== undefined && (typeof body.draft_stage !== "string" || !isValidStage(body.draft_stage))) return { error: "invalid_stage" };
  const confidence = body.draft_confidence === undefined ? (needsHuman ? 0 : 1) : body.draft_confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return { error: "invalid_request" };
  if (body.needs_human_reason !== undefined && (typeof body.needs_human_reason !== "string" || body.needs_human_reason.length > 200)) return { error: "invalid_request" };
  if (!needsHuman && body.needs_human_reason !== undefined) return { error: "invalid_request" };
  const modelId = body.model_id === undefined ? HM_DRAFT_AUTHOR : body.model_id;
  if (typeof modelId !== "string" || !MODEL_ID.test(modelId)) return { error: "invalid_request" };
  return {
    args: {
      account_slug: body.account,
      thread_id: body.thread_id,
      last_inbound_message_id: body.last_inbound_message_id,
      last_inbound_at: body.last_inbound_at,
      draft_text: body.draft_text,
      draft_intent: typeof body.draft_intent === "string" ? body.draft_intent : "GENERAL",
      ...(typeof body.draft_stage === "string" ? { draft_stage: body.draft_stage } : {}),
      draft_confidence: confidence,
      needs_human: needsHuman,
      ...(needsHuman && typeof body.needs_human_reason === "string" ? { needs_human_reason: body.needs_human_reason } : {}),
      model_id: modelId,
    },
  };
}

/**
 * The only write. Inserts or keeps one `renter_bot_drafts` row and, when the
 * inbound message is new, expires older pending drafts on that same thread.
 */
export const write = internalMutation({
  args: {
    account_slug: v.union(v.literal("leo"), v.literal("diogo"), v.literal("dbcinema")),
    thread_id: v.string(),
    last_inbound_message_id: v.string(),
    last_inbound_at: v.number(),
    draft_text: v.string(),
    draft_intent: v.string(),
    draft_stage: v.optional(v.string()),
    draft_confidence: v.number(),
    needs_human: v.boolean(),
    needs_human_reason: v.optional(v.string()),
    model_id: v.string(),
  },
  handler: async (ctx, args): Promise<{ action: "inserted" | "kept"; id: string; superseded: number }> => {
    const keyed = await ctx.db
      .query("renter_bot_drafts")
      .withIndex("by_last_inbound", (q) => q.eq("last_inbound_message_id", args.last_inbound_message_id))
      .take(8);
    const existing = keyed.find((row) => row.thread_id === args.thread_id);
    if (existing) {
      if (existing.account_slug !== args.account_slug) throw new Error("thread_account_mismatch");
      return { action: "kept", id: existing._id, superseded: 0 };
    }
    const pending = await ctx.db
      .query("renter_bot_drafts")
      .withIndex("by_thread_status", (q) => q.eq("thread_id", args.thread_id).eq("status", "pending"))
      .take(20);
    let superseded = 0;
    for (const row of pending) {
      if (row.last_inbound_message_id === args.last_inbound_message_id) continue;
      await ctx.db.patch(row._id, { status: "expired" });
      superseded += 1;
    }
    const id = await ctx.db.insert("renter_bot_drafts", {
      thread_id: args.thread_id,
      account_slug: args.account_slug,
      last_inbound_message_id: args.last_inbound_message_id,
      last_inbound_at: args.last_inbound_at,
      draft_text: args.draft_text,
      original_draft: args.draft_text,
      draft_intent: args.draft_intent,
      draft_stage: args.draft_stage,
      draft_confidence: args.draft_confidence,
      draft_red_flags: [],
      needs_human: args.needs_human,
      needs_human_reason: args.needs_human_reason,
      status: "pending",
      generated_by: HM_DRAFT_AUTHOR,
      model_id: args.model_id,
      generated_at: Date.now(),
      regeneration_count: 0,
    });
    return { action: "inserted", id, superseded };
  },
});

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function sameHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function reply(status: number, payload: unknown, extra?: Record<string, string>) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

export const hmDraftWriteMethodNotAllowed = httpAction(async () =>
  reply(405, { version: 1, status: "error", error: "method_not_allowed" }, { Allow: "POST" }));

export const hmDraftWrite = httpAction(async (ctx, request) => {
  if (request.method !== "POST") return reply(405, { version: 1, status: "error", error: "method_not_allowed" }, { Allow: "POST" });
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  const digests = (process.env[TOKEN_ENV] ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[0-9a-f]{64}$/.test(s));
  if (!digests.length) return reply(503, { version: 1, status: "error", error: "service_not_configured" });
  const presented = await sha256Hex(token);
  if (!digests.some((d) => sameHex(d, presented))) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  if (process.env[HM_DRAFT_WRITE_ENABLED_ENV] !== "true") return reply(503, { version: 1, status: "error", error: "disabled" });
  let input: unknown;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return reply(413, { version: 1, status: "error", error: "request_too_large" });
    input = JSON.parse(text);
  } catch {
    return reply(400, { version: 1, status: "error", error: "invalid_request" });
  }
  const parsed = parseRequest(input);
  if ("error" in parsed) return reply(400, { version: 1, status: "error", error: parsed.error });
  try {
    const value = await ctx.runMutation(internal.hm_draft_write.write, parsed.args);
    return reply(200, { version: 1, status: "success", value });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("thread_account_mismatch")) return reply(400, { version: 1, status: "error", error: "thread_account_mismatch" });
    return reply(503, { version: 1, status: "error", error: "draft_not_saved" });
  }
});
