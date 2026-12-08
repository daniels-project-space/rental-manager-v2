import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { claimHoldsStock } from "./lib/availability";
import { londonStockInstant, londonStockLabel, TURNAROUND_BUFFER_MS } from "./lib/confirmed_schedule";
import { loadStockSources, stockOccupancyForItem } from "./lib/renter_stock";
import { invalidateStockWhen, withSourceStockInputs } from "./lib/stock_input_cache";

const MAX_LINES = 256;
const MAX_ACTIVE_CLAIMS = 2000;
const MAX_WINDOW_MS = 366 * 86400000;
const itemValidator = v.object({ itemId: v.string(), start: v.number(), returnAt: v.number(), quantity: v.number() });
const paymentEvidenceValidator = v.union(
  v.object({ status: v.literal("succeeded"), paymentIntentId: v.string(), paidAt: v.number() }),
  v.object({ status: v.literal("no_payment_required"), checkoutSessionId: v.string(), paidAt: v.number() }),
);
const requestValidator = v.union(
  v.object({ operation: v.literal("acquire"), args: v.object({ requestId: v.string(), bookingId: v.optional(v.string()), items: v.array(itemValidator) }) }),
  v.object({ operation: v.literal("acquirePaidBooking"), args: v.object({ requestId: v.string(), bookingId: v.string(), bookingRevision: v.number(), verificationState: v.literal("pending"), paymentEvidence: paymentEvidenceValidator, items: v.array(itemValidator) }) }),
  v.object({ operation: v.literal("beginExecution"), args: v.object({ id: v.string(), fingerprint: v.string(), executionKey: v.string() }) }),
  v.object({ operation: v.literal("checkExecution"), args: v.object({ id: v.string(), fingerprint: v.string(), executionKey: v.string() }) }),
  v.object({ operation: v.literal("releasePrepared"), args: v.object({ id: v.string(), fingerprint: v.string(), reason: v.union(v.literal("withdrawn_before_execution"), v.literal("renter_declined_before_execution"), v.literal("abandoned_before_execution")) }) }),
  v.object({ operation: v.literal("releaseBooking"), args: v.object({ bookingId: v.string(), bookingRevision: v.number(), eventId: v.string(), reason: v.union(v.literal("booking_cancelled"), v.literal("booking_returned")) }) }),
);

type ItemInput = { itemId: string; start: number; returnAt: number; quantity: number };
type ClaimItem = { item_id: Id<"items">; start: number; end: number; qty: number };
type ClaimDoc = Doc<"dbcinema_shared_stock_claims">;
type BookingReleaseReason = "booking_cancelled" | "booking_returned";

const canonical = (value: unknown): unknown => Array.isArray(value)
  ? value.map(canonical)
  : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
    : value;
const canonicalJson = (value: unknown) => JSON.stringify(canonical(value));
const validIdentity = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 255 && /^[\w:.-]+$/.test(value);
const validFingerprint = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 16384;
const itemKey = (row: { item_id: string; start: number; end: number }) => JSON.stringify([row.item_id, row.start, row.end]);

function validateItems(items: ItemInput[]): void {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINES) throw Error("invalid_request");
  for (const item of items) {
    if (!validIdentity(item.itemId) || !Number.isSafeInteger(item.start) || item.start < 1 ||
        !Number.isSafeInteger(item.returnAt) || item.returnAt <= item.start || item.returnAt - item.start > MAX_WINDOW_MS ||
        item.returnAt > Number.MAX_SAFE_INTEGER - TURNAROUND_BUFFER_MS || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20)
      throw Error("invalid_request");
  }
}

function inputFingerprint(items: ItemInput[]): string {
  const rows = items.map(line => ({ ...line, end: line.returnAt + TURNAROUND_BUFFER_MS }))
    .sort((left, right) => left.itemId.localeCompare(right.itemId) || left.start - right.start || left.end - right.end || left.quantity - right.quantity);
  return JSON.stringify(rows.map(line => [line.itemId, line.start, line.end, line.quantity]));
}

function normalizeItems(ctx: MutationCtx, items: ItemInput[]): ClaimItem[] {
  const normalized = new Map<string, ClaimItem>();
  for (const row of items) {
    const item_id = ctx.db.normalizeId("items", row.itemId);
    if (!item_id) throw Error("invalid_item");
    const end = row.returnAt + TURNAROUND_BUFFER_MS;
    const key = itemKey({ item_id: String(item_id), start: row.start, end });
    const existing = normalized.get(key);
    const qty = (existing?.qty ?? 0) + row.quantity;
    if (!Number.isSafeInteger(qty) || qty < 1) throw Error("invalid_request");
    normalized.set(key, { item_id, start: row.start, end, qty });
  }
  return [...normalized.values()].sort((a, b) => String(a.item_id).localeCompare(String(b.item_id)) || a.start - b.start || a.end - b.end || a.qty - b.qty);
}

async function serializeWriters(ctx: MutationCtx): Promise<void> {
  const current = await ctx.db.query("dbcinema_shared_stock_authority_state")
    .withIndex("by_key", q => q.eq("key", "shared-stock:v1"))
    .unique();
  if (current) await ctx.db.patch(current._id, { revision: current.revision + 1 });
  else await ctx.db.insert("dbcinema_shared_stock_authority_state", { key: "shared-stock:v1", revision: 1 });
}

async function currentClaims(ctx: MutationCtx): Promise<ClaimDoc[]> {
  const rows = await ctx.db.query("dbcinema_shared_stock_claims")
    .withIndex("by_holds_stock", q => q.eq("holds_stock", true))
    .take(MAX_ACTIVE_CLAIMS + 1);
  if (rows.length > MAX_ACTIVE_CLAIMS) throw Error("shared_stock_claim_limit");
  return rows;
}

function peakFits(existing: Array<{ start: number; end: number; quantity: number }>, proposed: ClaimItem[], owned: number): boolean {
  const events = new Map<number, number>();
  const add = (at: number, quantity: number) => events.set(at, (events.get(at) ?? 0) + quantity);
  for (const row of existing) {
    if (!Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end) || row.end <= row.start || !Number.isSafeInteger(row.quantity) || row.quantity < 1) throw Error("invalid_occupancy");
    add(row.start, row.quantity);
    add(row.end, -row.quantity);
  }
  for (const row of proposed) {
    if (row.end <= row.start) return false;
    add(row.start, row.qty);
    add(row.end, -row.qty);
  }
  let occupied = 0;
  for (const at of [...events.keys()].sort((left, right) => left - right)) {
    occupied += events.get(at)!;
    if (occupied > owned) return false;
  }
  return true;
}

async function capacityFor(ctx: MutationCtx, proposed: ClaimItem[], options: { claims?: ClaimDoc[]; excludeRequestId?: string } = {}) {
  if (!proposed.length) return false;
  const requestWindow = {
    start_date: new Date(Date.parse(londonStockLabel(Math.min(...proposed.map(row => row.start))).slice(0, 10) + "T00:00:00Z") - 86400000).toISOString().slice(0, 10),
    end_date: londonStockLabel(Math.max(...proposed.map(row => row.end))).slice(0, 10),
  };
  const queryCtx = ctx as unknown as QueryCtx;
  const loaded = await withSourceStockInputs(queryCtx, () => loadStockSources(queryCtx, requestWindow));
  const sources = { ...loaded, checkoutHolds: [] };
  const claims = options.claims ?? await currentClaims(ctx);
  const grouped = new Map<string, ClaimItem[]>();
  for (const line of proposed) {
    const key = String(line.item_id);
    const rows = grouped.get(key) ?? [];
    rows.push(line);
    grouped.set(key, rows);
  }
  const items = new Map(sources.items.map(item => [String(item._id), item]));
  for (const [itemId, lines] of grouped) {
    const item = items.get(itemId);
    if (!item || item.status !== "active" || item.is_marketing_only || !Number.isSafeInteger(item.qty) || item.qty < 1) return false;
    const first = lines.reduce((min, row) => Math.min(min, row.start), Number.MAX_SAFE_INTEGER);
    const request = { item_name: item.name_canonical, start_date: londonStockLabel(first).slice(0, 10), end_date: londonStockLabel(Math.max(...lines.map(row => row.end))).slice(0, 10), quantity: 1, thread_id: options.excludeRequestId };
    const occupancy = stockOccupancyForItem(sources, item, request)
      .filter(row => row.order_id !== `shared_claim:${options.excludeRequestId}`)
      .map(row => ({
        start: row.startInstant ?? londonStockInstant(row.start, "start"),
        end: row.endInstant ?? londonStockInstant(row.end, "end"),
        quantity: row.qty,
      }));
    const repairUnits = sources.claims.filter(claimHoldsStock).reduce((sum, claim) => sum + (claim.repair_item_ids ?? []).filter(id => String(id) === itemId).length, 0);
    if (!peakFits(occupancy, lines, item.qty - repairUnits)) return false;
    const relevantBlocks = [
      ...sources.blackouts.filter(block => String(block.item_id) === itemId),
      ...sources.vacations,
    ];
    if (lines.some(line => {
      const start = londonStockLabel(line.start).slice(0, 10);
      const end = londonStockLabel(line.end).slice(0, 10);
      return relevantBlocks.some(block => block.start_date <= end && block.end_date >= start);
    })) return false;
  }
  for (const claim of claims) {
    if (claim.holds_stock !== true) throw Error("invalid_active_claim");
  }
  return true;
}

async function findClaim(ctx: MutationCtx, requestId: string): Promise<ClaimDoc | null> {
  return await ctx.db.query("dbcinema_shared_stock_claims").withIndex("by_request_id", q => q.eq("request_id", requestId)).unique();
}

async function bookingWasReleased(ctx: MutationCtx, bookingId: string): Promise<boolean> {
  const release = await ctx.db.query("dbcinema_shared_stock_booking_releases")
    .withIndex("by_booking_id", q => q.eq("booking_id", bookingId))
    .first();
  return release !== null;
}

function sameRequest(claim: ClaimDoc, fingerprint: string, canonicalRequest: string): boolean {
  return claim.fingerprint === fingerprint && claim.canonical_request === canonicalRequest;
}

function result(state: string, replayed: boolean, extra: Record<string, unknown> = {}) {
  return { state, replayed, ...extra };
}

function paidBookingResult(bookingId: string, requestId: string, fingerprint: string, outcome: "execution_started" | "converted", replayed: boolean) {
  return {
    operation: "acquirePaidBooking", bookingId, requestId, fingerprint, outcome,
    holdsStock: outcome === "execution_started", executionKey: `booking_execution_${bookingId}`, replayed,
  };
}

export async function acquireStockClaim(ctx: MutationCtx, args: { requestId: string; bookingId?: string; items: ItemInput[] }) {
  if (!validIdentity(args.requestId) || args.bookingId !== undefined && !validIdentity(args.bookingId)) return { status: "invalid_request" as const };
  try { validateItems(args.items); } catch { return { status: "invalid_request" as const }; }
  const fingerprint = inputFingerprint(args.items);
  const request = { operation: "acquire" as const, args };
  const canonicalRequest = canonicalJson(request);
  if (canonicalRequest.length > 16384) return { status: "invalid_request" as const };
  await serializeWriters(ctx);
  if (args.bookingId && await bookingWasReleased(ctx, args.bookingId)) return { status: "request_conflict" as const };
  const previous = await findClaim(ctx, args.requestId);
  if (previous) {
    if (previous.operation === "acquirePaidBooking" && args.requestId === `booking_${previous.booking_id}` &&
        (args.bookingId === undefined || args.bookingId === previous.booking_id) &&
        previous.fingerprint === fingerprint && previous.holds_stock && previous.status === "execution_started") {
      return { status: "confirmed" as const, result: result("execution_started", true, { requestId: args.requestId, fingerprint }) };
    }
    if (previous.operation !== "acquire" || !sameRequest(previous, fingerprint, canonicalRequest)) return { status: "request_conflict" as const };
    if (previous.status === "released" || !previous.holds_stock) return { status: "request_conflict" as const };
    return { status: "confirmed" as const, result: result(previous.status, true, { requestId: previous.request_id, fingerprint }) };
  }
  let items: ClaimItem[];
  try { items = normalizeItems(ctx, args.items); } catch { return { status: "invalid_item" as const }; }
  const active = await currentClaims(ctx);
  if (!await capacityFor(ctx, items, { claims: active })) return { status: "capacity_conflict" as const };
  const now = Date.now();
  await invalidateStockWhen(ctx, () => true);
  await ctx.db.insert("dbcinema_shared_stock_claims", {
    request_id: args.requestId, source: "website", operation: "acquire", fingerprint, canonical_request: canonicalRequest,
    status: "prepared", holds_stock: true, items, ...(args.bookingId ? { booking_id: args.bookingId } : {}), created_at: now, updated_at: now,
  });
  return { status: "confirmed" as const, result: result("prepared", false, { requestId: args.requestId, fingerprint }) };
}

async function acquirePaidBooking(ctx: MutationCtx, args: {
  requestId: string; bookingId: string; bookingRevision: number; verificationState: "pending";
  paymentEvidence: { status: "succeeded"; paymentIntentId: string; paidAt: number } | { status: "no_payment_required"; checkoutSessionId: string; paidAt: number };
  items: ItemInput[];
}) {
  if (!validIdentity(args.bookingId) || args.requestId !== `booking_${args.bookingId}` || !Number.isSafeInteger(args.bookingRevision) || args.bookingRevision < 1 ||
      args.verificationState !== "pending" || !Number.isSafeInteger(args.paymentEvidence?.paidAt) || args.paymentEvidence.paidAt < 1 ||
      (args.paymentEvidence.status === "succeeded" ? !validIdentity(args.paymentEvidence.paymentIntentId) : !validIdentity(args.paymentEvidence.checkoutSessionId))) return { status: "invalid_request" as const };
  try { validateItems(args.items); } catch { return { status: "invalid_request" as const }; }
  const fingerprint = inputFingerprint(args.items);
  const request = { operation: "acquirePaidBooking" as const, args };
  const canonicalRequest = canonicalJson(request);
  if (canonicalRequest.length > 16384) return { status: "invalid_request" as const };
  await serializeWriters(ctx);
  if (await bookingWasReleased(ctx, args.bookingId)) return { status: "request_conflict" as const };
  const previous = await findClaim(ctx, args.requestId);
  if (previous) {
    const previousRevision = previous.booking_revision;
    if (previous.operation !== "acquirePaidBooking" || previous.booking_id !== args.bookingId ||
        previous.status !== "execution_started" || !previous.holds_stock ||
        previous.execution_key !== `booking_execution_${args.bookingId}` ||
        previousRevision === undefined || !Number.isSafeInteger(previousRevision) ||
        previousRevision < 1 || args.bookingRevision < previousRevision) return { status: "request_conflict" as const };

    // The website mirror may advance while the same payment and allocation
    // still back this claim. Retain the single hold and fence older releases.
    const previousRequest = canonicalJson({ ...request, args: { ...args, bookingRevision: previousRevision } });
    if (!sameRequest(previous, fingerprint, previousRequest)) return { status: "request_conflict" as const };
    if (args.bookingRevision > previousRevision) {
      await ctx.db.patch(previous._id, {
        booking_revision: args.bookingRevision,
        canonical_request: canonicalRequest,
        updated_at: Date.now(),
      });
    }
    return { status: "confirmed" as const, result: paidBookingResult(args.bookingId, args.requestId, fingerprint, "execution_started", true) };
  }
  let items: ClaimItem[];
  try { items = normalizeItems(ctx, args.items); } catch { return { status: "invalid_item" as const }; }
  const active = await currentClaims(ctx);
  if (!await capacityFor(ctx, items, { claims: active })) return { status: "capacity_conflict" as const };
  const now = Date.now();
  await invalidateStockWhen(ctx, () => true);
  await ctx.db.insert("dbcinema_shared_stock_claims", {
    request_id: args.requestId, source: "website", operation: "acquirePaidBooking", fingerprint, canonical_request: canonicalRequest,
    status: "execution_started", holds_stock: true, items, booking_id: args.bookingId, booking_revision: args.bookingRevision,
    execution_key: `booking_execution_${args.bookingId}`, created_at: now, updated_at: now,
  });
  return { status: "confirmed" as const, result: paidBookingResult(args.bookingId, args.requestId, fingerprint, "execution_started", false) };
}

async function beginOrCheckExecution(ctx: MutationCtx, args: { id: string; fingerprint: string; executionKey: string }, checkOnly: boolean) {
  if (!validIdentity(args.id) || !validFingerprint(args.fingerprint) || !validIdentity(args.executionKey)) return { status: "invalid_request" as const };
  await serializeWriters(ctx);
  const claim = await findClaim(ctx, args.id);
  if (!claim || claim.fingerprint !== args.fingerprint || !claim.holds_stock) return { status: "not_found" as const };
  if (claim.status === "execution_started") {
    if (claim.execution_key !== args.executionKey) return { status: "request_conflict" as const };
    if (checkOnly && !await capacityFor(ctx, claim.items, { excludeRequestId: claim.request_id })) return { status: "capacity_conflict" as const };
    return { status: "confirmed" as const, result: result("execution_started", true, { requestId: claim.request_id, fingerprint: claim.fingerprint }) };
  }
  if (checkOnly || claim.status !== "prepared") return { status: "not_found" as const };
  if (!await capacityFor(ctx, claim.items, { excludeRequestId: claim.request_id })) return { status: "capacity_conflict" as const };
  await ctx.db.patch(claim._id, { status: "execution_started", execution_key: args.executionKey, updated_at: Date.now() });
  return { status: "confirmed" as const, result: result("execution_started", false, { requestId: claim.request_id, fingerprint: claim.fingerprint }) };
}

export async function releasePreparedStockClaim(ctx: MutationCtx, args: { id: string; fingerprint: string; reason: "withdrawn_before_execution" | "renter_declined_before_execution" | "abandoned_before_execution" }) {
  if (!validIdentity(args.id) || !validFingerprint(args.fingerprint) || !["withdrawn_before_execution", "renter_declined_before_execution", "abandoned_before_execution"].includes(args.reason)) return { status: "invalid_request" as const };
  await serializeWriters(ctx);
  const claim = await findClaim(ctx, args.id);
  if (!claim || claim.fingerprint !== args.fingerprint) return { status: "not_found" as const };
  if (claim.status === "released" && !claim.holds_stock) return claim.release_reason === args.reason
    ? { status: "confirmed" as const, result: result("released", true) }
    : { status: "request_conflict" as const };
  if (claim.status !== "prepared" || !claim.holds_stock) return { status: "not_found" as const };
  await invalidateStockWhen(ctx, () => true);
  await ctx.db.patch(claim._id, { status: "released", holds_stock: false, release_reason: args.reason, updated_at: Date.now() });
  return { status: "confirmed" as const, result: result("released", false) };
}

async function releaseBooking(ctx: MutationCtx, args: { bookingId: string; bookingRevision: number; eventId: string; reason: BookingReleaseReason }) {
  if (!validIdentity(args.bookingId) || !validIdentity(args.eventId) || !Number.isSafeInteger(args.bookingRevision) || args.bookingRevision < 1 ||
      args.reason !== "booking_cancelled" && args.reason !== "booking_returned") return { status: "invalid_request" as const };
  await serializeWriters(ctx);
  const requestFingerprint = canonicalJson(args);
  const prior = await ctx.db.query("dbcinema_shared_stock_booking_releases").withIndex("by_event_id", q => q.eq("event_id", args.eventId)).unique();
  if (prior) return prior.booking_id === args.bookingId && prior.booking_revision === args.bookingRevision && prior.reason === args.reason && prior.request_fingerprint === requestFingerprint
    ? { status: "confirmed" as const, result: { operation: "releaseBooking", bookingId: args.bookingId, outcome: "released", releasedClaims: prior.released_claims, idempotent: true } }
    : { status: "request_conflict" as const };
  const claims = await ctx.db.query("dbcinema_shared_stock_claims").withIndex("by_booking_id", q => q.eq("booking_id", args.bookingId)).take(MAX_ACTIVE_CLAIMS + 1);
  if (claims.length > MAX_ACTIVE_CLAIMS) throw Error("shared_stock_booking_claim_limit");
  if (claims.some(claim => claim.holds_stock && claim.booking_revision !== undefined && claim.booking_revision > args.bookingRevision)) return { status: "request_conflict" as const };
  const active = claims.filter(claim => claim.holds_stock);
  if (active.length) await invalidateStockWhen(ctx, () => true);
  for (const claim of active) {
    await ctx.db.patch(claim._id, { status: "released", holds_stock: false, release_reason: args.reason, updated_at: Date.now() });
  }
  const released = active.length;
  await ctx.db.insert("dbcinema_shared_stock_booking_releases", {
    booking_id: args.bookingId, event_id: args.eventId, booking_revision: args.bookingRevision, reason: args.reason,
    request_fingerprint: requestFingerprint, released_claims: released, created_at: Date.now(),
  });
  return { status: "confirmed" as const, result: { operation: "releaseBooking", bookingId: args.bookingId, outcome: "released", releasedClaims: released, idempotent: false } };
}

export async function dispatchSharedStockRequest(ctx: MutationCtx, request: any): Promise<any> {
  if (!request || typeof request !== "object" || Array.isArray(request)) return { status: "invalid_request" };
  switch (request.operation) {
    case "acquire": return acquireStockClaim(ctx, request.args ?? {});
    case "acquirePaidBooking": return acquirePaidBooking(ctx, request.args ?? {});
    case "beginExecution": return beginOrCheckExecution(ctx, request.args ?? {}, false);
    case "checkExecution": return beginOrCheckExecution(ctx, request.args ?? {}, true);
    case "releasePrepared": return releasePreparedStockClaim(ctx, request.args ?? {});
    case "releaseBooking": return await releaseBooking(ctx, request.args ?? {});
    default: return { status: "invalid_request" };
  }
}

export const dispatch = internalMutation({
  args: { request: requestValidator },
  handler: async (ctx, { request }) => dispatchSharedStockRequest(ctx, request),
});

export const acquire = internalMutation({
  args: { source: v.literal("website"), requestId: v.string(), bookingId: v.optional(v.string()), items: v.array(itemValidator) },
  handler: async (ctx, args) => acquireStockClaim(ctx, args),
});
