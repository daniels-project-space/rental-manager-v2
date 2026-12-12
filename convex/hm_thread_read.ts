/**
 * Hygglo Manager thread read (v1). PRIVATE, READ-ONLY transport for the
 * test-mode Hygglo Manager drafting bot.
 *
 * POST /hygglo-manager/thread-read
 *   Authorization: Bearer <token>
 *   body: { version: 1, op: "pending" | "thread", account: "leo" | "diogo" | "dbcinema", threadId? }
 *
 * Returns pending inbound renter threads only: the account's conversations
 * whose latest human message is from the renter, inside the operational
 * window, and not dismissed. Other accounts, answered threads, and lab
 * threads are omitted.
 *
 * Read-only by construction:
 *   - the HTTP handler only calls ctx.runQuery on the internalQuery below;
 *   - an internalQuery has a read-only database context, so it cannot change data;
 *   - hm_thread_read.test.ts fails CI if this file references any write capability.
 *
 * Auth and kill switch (fail closed), separate from the stock-read token:
 *   - HM_THREAD_READ_TOKEN_SHA256: comma-separated hex SHA-256 digests of accepted
 *     bearer tokens. Only digests live in the deployment; the token itself never does.
 *   - HM_THREAD_READ_ENABLED must equal "true", otherwise every authenticated call returns 503.
 *   - A call without a valid bearer token returns 401.
 *   - Any method other than POST returns 405.
 *
 * Privacy: the response is an explicit allowlist. Renter identity is the first
 * name token only. Message text is returned with contact details, payment
 * numbers, postcodes, and secret-shaped strings removed. Phone, email, address,
 * payment, identity documents, and secrets are never fields in the response.
 */
import { httpAction, internalQuery } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { chronologicalThreadMessages } from "./lib/thread_messages";

export const HM_ACCOUNTS = ["leo", "diogo", "dbcinema"] as const;
export type HmAccount = (typeof HM_ACCOUNTS)[number];

const MAX_BODY_BYTES = 2048;
const MAX_THREADS = 40;
const MAX_MESSAGES = 40;
const MAX_TEXT = 4000;
/** Unanswered threads older than this are outside the drafting queue. */
export const PENDING_WINDOW_MS = 14 * 86_400_000;
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
const REDACTED = "[redacted]";

/** Keys that must never appear anywhere in a query value. */
export const FORBIDDEN_KEYS = new Set([
  "renter_name", "renterName", "renter", "display_name", "sender_name", "full_name", "fullName", "surname",
  "email", "phone", "hygglo_user_id", "renter_id", "notes", "note", "reason", "address", "raw", "secret", "token",
  "password", "passport", "document", "documents", "image_url", "inquiry_image_url", "photos_urls", "body_text",
  "ai_draft_text", "payment", "payments", "card", "iban", "gross_paid_gbp", "net_to_owner_gbp", "platform_fee_gbp",
  "delivery_fee_gbp", "account_slug", "loc_street", "loc_zip", "loc_label", "loc_area",
]);

/** The only keys a query value may contain. */
export const ALLOWED_KEYS = new Set([
  "op", "account", "threads", "thread", "truncated",
  "threadId", "renterFirstName", "lastInboundAt", "messagesTruncated", "messages",
  "messageId", "sender", "text", "sentAt",
]);

export const RESPONSE_KEYS = new Set([...ALLOWED_KEYS, "version", "status", "value", "error"]);

const isAccount = (value: unknown): value is HmAccount =>
  typeof value === "string" && (HM_ACCOUNTS as readonly string[]).includes(value);

export function validThreadId(value: unknown): value is string {
  return typeof value === "string" && THREAD_ID.test(value) && !value.startsWith("__probe__");
}

export function assertAllowlisted(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => assertAllowlisted(entry, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) || key.startsWith("loc_") || !ALLOWED_KEYS.has(key)) {
        throw Error(`forbidden_key:${path}.${key}`);
      }
      assertAllowlisted(entry, `${path}.${key}`);
    }
  }
}

/** First whitespace-delimited token, and only when it is a name rather than contact data. */
export function renterFirstName(fullName: string | null | undefined): string | null {
  if (typeof fullName !== "string") return null;
  const token = fullName.trim().split(/\s+/)[0] ?? "";
  if (!/^[\p{L}][\p{L}'’-]*$/u.test(token) || !/\p{L}/u.test(token.slice(-1))) return null;
  return token;
}

function substitute(text: string, pattern: RegExp, replacement: string): string {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return text.split(new RegExp(pattern.source, flags)).join(replacement);
}

function substituteSpan(text: string, pattern: RegExp, replacer: (span: string) => string): string {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const expression = new RegExp(pattern.source, flags);
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(expression)) {
    const index = match.index ?? 0;
    out += text.slice(cursor, index) + replacer(match[0]);
    cursor = index + match[0].length;
  }
  return out + text.slice(cursor);
}

function escapeRegExp(value: string): string {
  let out = "";
  for (const char of value) out += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
  return out;
}

/**
 * Drops contact, payment, postcode, and secret-shaped substrings from message
 * text. Extra name tokens (everything after the first name) are removed too.
 */
export function redactMessageText(text: string, fullNames: readonly string[]): string {
  let out = text;
  out = substitute(out, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi, REDACTED);
  out = substitute(out, /\b(?:sk|rk|pk)_[A-Za-z0-9_]{8,}\b/g, REDACTED);
  out = substitute(out, /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, REDACTED);
  out = substitute(out, /\b[A-F0-9]{40,}\b/gi, REDACTED);
  out = substitute(out, /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){11,30}\b/g, REDACTED);
  out = substitute(out, /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/gi, REDACTED);
  out = substituteSpan(out, /(?:\+|00)?\d[\d\s().-]{8,22}\d/g, (span) => {
    const digits = span.split(/\D/).join("");
    const head = span.trim();
    const phone = digits.length >= 10 && digits.length <= 15 &&
      (head.startsWith("+") || head.startsWith("00") || head.startsWith("0") || digits.startsWith("44"));
    const card = digits.length >= 13 && digits.length <= 19;
    return phone || card ? REDACTED : span;
  });
  for (const name of fullNames) {
    if (typeof name !== "string") continue;
    for (const part of name.trim().split(/\s+/).slice(1)) {
      if (part.length < 3 || !/^[\p{L}'’-]+$/u.test(part)) continue;
      out = substitute(out, new RegExp(`\\b${escapeRegExp(part)}\\b`, "giu"), REDACTED);
    }
  }
  return out.slice(0, MAX_TEXT);
}

function eligibleStamp(conv: Doc<"conversations">, now: number): boolean {
  if (conv.last_sender !== "renter") return false;
  if (!validThreadId(conv.thread_id)) return false;
  if (typeof conv.last_msg_at !== "number" || conv.last_msg_at < now - PENDING_WINDOW_MS) return false;
  if (typeof conv.dismissed_at === "number" && (conv.last_renter_msg_at ?? 0) <= conv.dismissed_at) return false;
  return true;
}

async function accountOf(ctx: QueryCtx, conv: Doc<"conversations">): Promise<HmAccount | null> {
  if (isAccount(conv.account_slug)) return conv.account_slug;
  if (conv.account_slug) return null;
  const rows = await ctx.db.query("reservations")
    .withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", conv.thread_id))
    .take(5);
  const slugs = [...new Set(rows.filter(row => !row.is_obsolete).map(row => row.account_slug))];
  return slugs.length === 1 && isAccount(slugs[0]) ? slugs[0] : null;
}

function sentAtOf(message: Doc<"hygglo_messages">): number | null {
  if (typeof message.hygglo_sent_at === "number" && Number.isFinite(message.hygglo_sent_at)) return message.hygglo_sent_at;
  if (typeof message.fetched_at === "number" && Number.isFinite(message.fetched_at)) return message.fetched_at;
  return null;
}

async function projectThread(ctx: QueryCtx, conv: Doc<"conversations">, account: HmAccount) {
  const rows = await chronologicalThreadMessages(ctx, conv.thread_id);
  const human = rows.filter(message =>
    (message.sender === "renter" || message.sender === "owner") &&
    (message.account_slug === undefined || message.account_slug === account) &&
    typeof message.body_text === "string" && message.body_text.trim().length > 0 &&
    MESSAGE_ID.test(message.message_id) &&
    sentAtOf(message) !== null);
  const latest = human[human.length - 1];
  if (!latest || latest.sender !== "renter") return null;
  const names = human.flatMap(message => message.sender === "renter" && message.sender_name ? [message.sender_name] : []);
  const latestRenter = [...human].reverse().find(message => message.sender === "renter")!;
  const visible = human.slice(-MAX_MESSAGES);
  return {
    threadId: conv.thread_id,
    renterFirstName: renterFirstName(latestRenter.sender_name),
    lastInboundAt: sentAtOf(latestRenter)!,
    messagesTruncated: human.length > MAX_MESSAGES,
    messages: visible.map(message => ({
      messageId: message.message_id,
      sender: message.sender === "owner" ? "owner" as const : "renter" as const,
      text: redactMessageText(message.body_text, names),
      sentAt: sentAtOf(message)!,
    })),
  };
}

async function listPending(ctx: QueryCtx, account: HmAccount, now: number) {
  const convs = await ctx.db.query("conversations")
    .withIndex("by_last_msg_at", q => q.gte("last_msg_at", now - PENDING_WINDOW_MS))
    .collect();
  const views = [];
  for (const conv of convs) {
    if (!eligibleStamp(conv, now)) continue;
    if (await accountOf(ctx, conv) !== account) continue;
    const view = await projectThread(ctx, conv, account);
    if (view) views.push(view);
  }
  views.sort((a, b) => b.lastInboundAt - a.lastInboundAt || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0));
  return { threads: views.slice(0, MAX_THREADS), truncated: views.length > MAX_THREADS };
}

/** The only data path. Read-only internal query. */
export const read = internalQuery({
  args: {
    op: v.union(v.literal("pending"), v.literal("thread")),
    account: v.union(v.literal("leo"), v.literal("diogo"), v.literal("dbcinema")),
    threadId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const value = args.op === "pending"
      ? { op: "pending" as const, account: args.account, ...(await listPending(ctx, args.account, now)) }
      : { op: "thread" as const, account: args.account, thread: await (async () => {
        const threadId = args.threadId;
        if (!validThreadId(threadId)) return null;
        const conv = await ctx.db.query("conversations").withIndex("by_thread", q => q.eq("thread_id", threadId)).first();
        if (!conv || !eligibleStamp(conv, now) || await accountOf(ctx, conv) !== args.account) return null;
        return await projectThread(ctx, conv, args.account);
      })() };
    assertAllowlisted(value);
    return value;
  },
});

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function sameHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Validates the request body; returns query args or an error code. */
export function parseRequest(input: unknown): { args: { op: "pending" | "thread"; account: HmAccount; threadId?: string } } | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "invalid_request" };
  const body = input as Record<string, unknown>;
  const allowed: Record<string, string[]> = {
    pending: ["version", "op", "account"],
    thread: ["version", "op", "account", "threadId"],
  };
  if (body.version !== 1 || typeof body.op !== "string" || !Object.prototype.hasOwnProperty.call(allowed, body.op)) return { error: "invalid_request" };
  if (Object.keys(body).some(key => !allowed[body.op as string].includes(key))) return { error: "invalid_request" };
  if (!isAccount(body.account)) return { error: "invalid_account" };
  if (body.op === "pending") return { args: { op: "pending", account: body.account } };
  if (!validThreadId(body.threadId)) return { error: "invalid_thread" };
  return { args: { op: "thread", account: body.account, threadId: body.threadId } };
}

export const hmThreadRead = httpAction(async (ctx, request) => {
  const reply = (status: number, payload: unknown) => new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(status === 405 ? { Allow: "POST" } : {}),
    },
  });
  if (request.method !== "POST") return reply(405, { version: 1, status: "error", error: "method_not_allowed" });
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  const digests = (process.env.HM_THREAD_READ_TOKEN_SHA256 ?? "").split(",").map(s => s.trim().toLowerCase()).filter(s => /^[0-9a-f]{64}$/.test(s));
  if (!digests.length) return reply(503, { version: 1, status: "error", error: "service_not_configured" });
  const presented = await sha256Hex(token);
  if (!digests.some(d => sameHex(d, presented))) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  if (process.env.HM_THREAD_READ_ENABLED !== "true") return reply(503, { version: 1, status: "error", error: "disabled" });
  let input: unknown;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return reply(413, { version: 1, status: "error", error: "request_too_large" });
    input = JSON.parse(text);
  } catch { return reply(400, { version: 1, status: "error", error: "invalid_request" }); }
  const parsed = parseRequest(input);
  if ("error" in parsed) return reply(400, { version: 1, status: "error", error: parsed.error });
  try {
    const value = await ctx.runQuery(internal.hm_thread_read.read, parsed.args);
    assertAllowlisted(value);
    return reply(200, { version: 1, status: "success", value });
  } catch {
    return reply(503, { version: 1, status: "error", error: "source_read_failed" });
  }
});
