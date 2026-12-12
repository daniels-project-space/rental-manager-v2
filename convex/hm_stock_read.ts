/**
 * Hygglo Manager stock read (v1). PRIVATE, READ-ONLY transport for the test-mode
 * Hygglo Manager drafting bot.
 *
 * POST /hygglo-manager/stock-read
 *   Authorization: Bearer <token>
 *   body: { version: 1, op: "snapshot" | "booking" | "quote", account: "leo" | "diogo" | "dbcinema", ... }
 *
 * Read-only by construction:
 *   - the HTTP handler only calls ctx.runQuery on the internalQuery below;
 *   - an internalQuery has a read-only database context, so it cannot change data;
 *   - hm_stock_read.test.ts fails CI if this file references any write capability.
 *
 * Auth and kill switch (fail closed):
 *   - HM_STOCK_READ_TOKEN_SHA256: comma-separated hex SHA-256 digests of accepted
 *     bearer tokens. Only digests live in the deployment; the token itself never does.
 *   - HM_STOCK_READ_ENABLED must equal "true", otherwise every call returns 503.
 *   - A call without a valid bearer token returns 401.
 *
 * Privacy: every response is built from explicit allowlists. No renter identity,
 * contact, address, note, photo, message, payment, owner earnings/fees/commission,
 * free-text reason, booking id of another booking, or other account's listing.
 */
import { httpAction, internalQuery } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { readSharedStock } from "./lib/shared_stock_cache";
import { repairHeldUnits } from "./lib/availability";
import { resolveListingComponents } from "./lib/listing_inventory";
import { createBundleMappingContext } from "./lib/bundle_mapping";
import { powerListingPrimary, resolvedMarketingOnly } from "./lib/power_listing_identity";
import { describeTiers, inclusiveRentalDays, rentalQuote } from "./lib/hygglo_pricing";
import { londonStockInstant, TURNAROUND_BUFFER_MINUTES } from "./lib/confirmed_schedule";

export const HM_ACCOUNTS = ["leo", "diogo", "dbcinema"] as const;
export type HmAccount = (typeof HM_ACCOUNTS)[number];
const POOL_ACCOUNTS = ["leo", "diogo", "dbcinema", "dbcinema_web"];
const MAX_BODY_BYTES = 2048;
const MAX_RANGE_DAYS = 400;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ORDER_ID = /^[0-9]{4,12}$/;

/** Keys that must never appear anywhere in a response (defence in depth). */
export const FORBIDDEN_KEYS = new Set([
  "renter_name", "renter_id", "renter", "renterName", "email", "phone", "hygglo_user_id", "notes", "note", "reason",
  "description", "photos_urls", "image_hints", "loc_street", "loc_zip", "loc_label", "loc_area", "loc_municipality",
  "loc_lat", "loc_lng", "loc_public_url", "location", "address", "messages", "message", "transcript",
  "gross_paid_gbp", "net_to_owner_gbp", "platform_fee_gbp", "platform_fee_pct", "delivery_fee_gbp", "revenue_gbp",
  "site_rental_revenue", "estimate_earnings_gbp", "payment", "payments", "card", "iban", "bookingId", "booking_id",
  "request_id", "case_id", "acquisition_cost_gbp", "replacement_cost_gbp", "site_verification", "review_message",
]);

export function assertAllowlisted(value: unknown, path = "$"): void {
  if (Array.isArray(value)) { value.forEach((entry, i) => assertAllowlisted(entry, `${path}[${i}]`)); return; }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key) || key.startsWith("loc_")) throw Error(`forbidden_key:${path}.${key}`);
      assertAllowlisted(entry, `${path}.${key}`);
    }
  }
}

const isAccount = (value: unknown): value is HmAccount => typeof value === "string" && (HM_ACCOUNTS as readonly string[]).includes(value);
const validDate = (value: unknown): value is string =>
  typeof value === "string" && DATE.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const activeItem = (item: Doc<"items">) => item.status === "active" && item.is_marketing_only === false;
const ownedQty = (item: Doc<"items">) => activeItem(item) && Number.isSafeInteger(item.qty) && item.qty >= 0 ? item.qty : 0;
type Window = { start: number; end: number; qty: number };
const overlaps = (w: { start: number; end: number }, from: number, to: number) => w.start < to && w.end > from;

/** Units of one item a reservation occupies, from its resolved physical lines. */
function reservationUnits(r: Doc<"reservations">): Map<string, number> {
  const out = new Map<string, number>();
  const lines = (r.expanded_items?.length ? r.expanded_items : r.resolved_items) ?? [];
  for (const line of lines) {
    const qty = typeof line.qty === "number" && line.qty > 0 ? line.qty : 1;
    out.set(String(line.item_id), (out.get(String(line.item_id)) ?? 0) + qty);
  }
  return out;
}

/** Public gap report. `unresolved` lines are Hygglo description lines, same surface as kitContents. */
type MappingGaps = {
  unresolved: string[];
  missing: { name: string; qty: number }[];
  blockers: string[];
};

const resolverErrorGaps = (): MappingGaps => ({ unresolved: [], missing: [], blockers: ["resolver_error"] });

/**
 * Same counted V-mount title gate as `titlePack` in listing_components.ts.
 * A title pack can satisfy the mapping source without an override or declared contents.
 */
function titlePackSuppliesMapping(listingName: string | undefined, inventory: Doc<"items">[]) {
  if (!listingName) return false;
  return Boolean(powerListingPrimary(listingName, inventory) &&
    /(?:^|\b)(\d{1,2})\s*[x×](?:\b|\s)|\(\s*(\d{1,2})\s*[x×]\s*\)/i.test(listingName));
}

/**
 * Why `resolveListingComponents(...).complete` (and the stock-component filter) is false.
 * Codes follow that function's completeness conjuncts. Description misses stay in
 * `unresolved` / `missing` and are not repeated here. `missing` drops internal ids.
 */
function explainMappingGaps(
  resolved: ReturnType<typeof resolveListingComponents>,
  reportedCount: number,
  listingName: string | undefined,
  inventory: Doc<"items">[],
): MappingGaps {
  const coverage = resolved.coverage;
  const blockers: string[] = [];
  if (resolved.applied_stock_rules.some(rule => rule.stock_review_required)) blockers.push("stock_review_required");
  if (resolved.unresolved_default_adapters.length) blockers.push("unresolved_default_adapters");
  if (coverage && !coverage.structured) blockers.push("not_structured");
  if (resolved.source === "primary_item_only" && !titlePackSuppliesMapping(listingName, inventory)) blockers.push("no_override_or_declared_contents");
  if (!resolved.valid_quantity) blockers.push("invalid_quantity");
  if (resolved.components.some(component => component.owned === null)) blockers.push("component_unowned");
  if (resolved.complete && reportedCount === 0) blockers.push("no_stock_components");
  return {
    unresolved: [...(coverage?.unresolved ?? [])],
    missing: (coverage?.missing ?? []).map(item => ({ name: item.name, qty: item.qty })),
    blockers,
  };
}

function reservationWindow(r: Doc<"reservations">): { start: number; end: number } | null {
  const start = r.pickup_date ?? r.start_date, end = r.return_date ?? r.end_date;
  if (!validDate(start) || !validDate(end) || end < start) return null;
  try {
    return { start: londonStockInstant(`${start}T00:00`, "start"), end: londonStockInstant(`${nextDay(end)}T00:00`, "end") };
  } catch { return null; }
}

async function listingsForAccount(ctx: QueryCtx, account: HmAccount, inventory: Doc<"items">[]) {
  const [products, overrides] = await Promise.all([
    ctx.db.query("hygglo_products").withIndex("by_account", q => q.eq("accountSlug", account)).collect(),
    ctx.db.query("listing_resolution_override").withIndex("by_account_product", q => q.eq("account_slug", account)).collect(),
  ]);
  const overrideByProduct = new Map<number, Doc<"listing_resolution_override">>();
  for (const row of overrides) if (!overrideByProduct.has(row.product_id)) overrideByProduct.set(row.product_id, row);
  const byId = new Map(inventory.map(item => [String(item._id), item]));
  const context = createBundleMappingContext(inventory);
  return products.map(product => {
    const override = overrideByProduct.get(product.productId);
    const primary = product.stockIdentityOverride?.itemId ?? product.masterItemId;
    let resolved: ReturnType<typeof resolveListingComponents> | undefined;
    try {
      resolved = resolveListingComponents(inventory,
        override?.components.map(c => ({ item_id: String(c.item_id), qty: c.qty })),
        primary ? String(primary) : undefined, 1, product.description, context, product.name);
    } catch { resolved = undefined; }
    let components: { masterItemId: string; qty: number }[] = [];
    let complete = false;
    let owned: boolean | null = null;
    let mappingGaps: MappingGaps | null;
    if (!resolved) {
      components = primary && byId.has(String(primary)) ? [{ masterItemId: String(primary), qty: 1 }] : [];
      mappingGaps = resolverErrorGaps();
    } else {
      components = resolved.components.filter(c => c.stock_required && byId.has(c.item_id))
        .map(c => ({ masterItemId: c.item_id, qty: c.units_per_listing }));
      complete = resolved.complete && components.length > 0;
      owned = resolved.owned ?? null;
      mappingGaps = complete ? null : explainMappingGaps(resolved, components.length, product.name, inventory);
    }
    const kitLines = override?.owner_confirmed_kit_contents?.lines
      ?? (primary ? byId.get(String(primary))?.owner_verified_kit?.contents ?? byId.get(String(primary))?.compatibility?.included_with_rental : undefined)
      ?? [];
    const tiers = (product.prices ?? []).flatMap(p => typeof p.days === "number" && typeof p.pricePerDay === "number"
      ? [{ days: p.days, pricePerDay: p.pricePerDay, ...(typeof p.price === "number" ? { price: p.price } : {}) }] : []);
    return {
      productId: product.productId, title: product.name ?? null, published: product.isPublished ?? null,
      marketingOnly: resolvedMarketingOnly(product, resolved ?? { complete: false, owned: null, components: [] }, inventory), minimumRentalDays: product.minimumRentalDays ?? null,
      valuationGbp: typeof product.valuation === "number" ? product.valuation : null,
      priceTiers: tiers, priceSummary: describeTiers(tiers), publicUrl: product.publicUrl ?? product.listings?.[0]?.publicUrl ?? null,
      components, mappingComplete: complete, mappingGaps, owned, kitContents: kitLines.filter((l): l is string => typeof l === "string").slice(0, 60),
      hyggloUnavailableDates: (product.unavailableDates ?? []).flatMap<string | { from: string; to: string }>((d: unknown) =>
        typeof d === "string" ? [d.slice(0, 10)] : d && typeof d === "object" && "from" in d && "to" in d
          ? [{ from: String((d as { from: unknown }).from).slice(0, 10), to: String((d as { to: unknown }).to).slice(0, 10) }] : []),
    };
  });
}

async function poolView(ctx: QueryCtx, inventory: Doc<"items">[]) {
  const now = Date.now();
  const [shared, claims, blackouts, vacations, checkout, websiteClaims, pendingByAccount] = await Promise.all([
    readSharedStock(ctx),
    ctx.db.query("insurance_claims").collect(),
    ctx.db.query("owner_unavailability").collect(),
    ctx.db.query("vacation_periods").withIndex("by_active_start", q => q.eq("is_active", true)).collect(),
    ctx.db.query("storefront_checkout_stock").withIndex("by_key", q => q.eq("key", "website")).first(),
    ctx.db.query("dbcinema_shared_stock_claims").withIndex("by_holds_stock", q => q.eq("holds_stock", true)).take(2001),
    Promise.all(POOL_ACCOUNTS.map(account => ctx.db.query("reservations")
      .withIndex("by_account_status", q => q.eq("account_slug", account).eq("status", "pending_review")).collect())),
  ]);
  const windowsByItem = new Map(shared.units.map(unit => [unit.masterItemId, unit.windows as Window[]]));
  const held = new Map<string, Window[]>();
  const push = (map: Map<string, Window[]>, id: string, w: Window) => map.set(id, [...(map.get(id) ?? []), w]);
  for (const row of checkout?.rows ?? []) if (row.expiresAt > now) push(held, String(row.item_id), { start: row.start, end: row.end, qty: row.qty });
  for (const claim of websiteClaims.slice(0, 2000)) for (const line of claim.items) push(held, String(line.item_id), { start: line.start, end: line.end, qty: line.qty });
  const pending = new Map<string, Window[]>();
  for (const r of pendingByAccount.flat()) {
    if (r.is_obsolete || r.hygglo_order_id?.startsWith("__probe__")) continue;
    const w = reservationWindow(r);
    if (!w || w.end < now) continue;
    for (const [id, qty] of reservationUnits(r)) push(pending, id, { ...w, qty });
  }
  const items = inventory.map(item => {
    const id = String(item._id);
    return {
      masterItemId: id, name: item.display_name ?? item.name_canonical, kind: item.kind, subKind: item.sub_kind ?? null,
      unitKind: item.unit_kind, active: activeItem(item), quantityOwned: ownedQty(item),
      kitContents: (item.owner_verified_kit?.contents ?? item.compatibility?.included_with_rental ?? []).slice(0, 60),
      suppliedStock: (item.supplied_stock ?? []).map(s => ({ masterItemId: String(s.item_id), qty: s.qty })),
      windows: windowsByItem.get(id) ?? [], heldWebsite: held.get(id) ?? [], pending: pending.get(id) ?? [],
      repairUnits: repairHeldUnits(claims, item._id as Id<"items">),
      blackouts: blackouts.filter(b => String(b.item_id) === id).map(b => ({ start: b.start_date, end: b.end_date })),
    };
  });
  const receivedAt = checkout?.receivedAt ?? null;
  return {
    checkedAt: shared.checkedAt, turnaroundBufferMinutes: shared.turnaroundBufferMinutes ?? TURNAROUND_BUFFER_MINUTES,
    freshness: { websiteHoldsReceivedAt: receivedAt, websiteHoldsFresh: receivedAt !== null && now - receivedAt <= 180_000 },
    items, vacations: vacations.map(p => ({ start: p.start_date, end: p.end_date })),
  };
}

function bookingView(r: Doc<"reservations">) {
  return {
    hyggloOrderId: r.hygglo_order_id ?? null, account: r.account_slug ?? null, status: r.status, orderStep: r.order_step ?? null,
    bookingStatus: r.booking_status ?? null, startDate: r.start_date ?? null, endDate: r.end_date ?? null,
    pickupDate: r.pickup_date ?? null, returnDate: r.return_date ?? null, pickupTime: r.pickup_time ?? null, returnTime: r.return_time ?? null,
    durationDays: r.duration_days ?? null, isObsolete: r.is_obsolete ?? false, awaitingOwnerAction: r.awaiting_owner_action ?? null,
    canAccept: r.can_accept ?? null, canDeny: r.can_deny ?? null,
    listingIds: [...new Set((r.items ?? []).flatMap(i => typeof i.product_id === "number" ? [i.product_id] : [])
      .concat((r.hygglo_items ?? []).flatMap(i => typeof i.product_id === "number" ? [i.product_id] : [])))],
    items: (r.hygglo_items?.length ? r.hygglo_items.map(i => ({ productId: i.product_id ?? null, name: i.name, qty: i.qty ?? 1 }))
      : (r.items ?? []).map(i => ({ productId: typeof i.product_id === "number" ? i.product_id : null, name: i.item_name, qty: i.qty ?? 1 }))),
    physicalItems: [...reservationUnits(r)].map(([masterItemId, qty]) => ({ masterItemId, qty })),
  };
}

async function findBooking(ctx: QueryCtx, account: HmAccount, orderId: string) {
  const rows = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", orderId)).take(5);
  return rows.find(r => r.account_slug === account && !r.is_obsolete) ?? rows.find(r => r.account_slug === account) ?? null;
}

const lineValidator = v.object({ productId: v.number(), qty: v.number() });

/** The only data path. Read-only internal query. */
export const read = internalQuery({
  args: {
    op: v.union(v.literal("snapshot"), v.literal("booking"), v.literal("quote")),
    account: v.union(v.literal("leo"), v.literal("diogo"), v.literal("dbcinema")),
    hyggloOrderId: v.optional(v.string()),
    start: v.optional(v.string()), end: v.optional(v.string()),
    lines: v.optional(v.array(lineValidator)),
  },
  handler: async (ctx, args) => {
    const account = args.account;
    if (args.op === "booking") {
      const booking = await findBooking(ctx, account, args.hyggloOrderId!);
      return { op: "booking", account, booking: booking ? bookingView(booking) : null };
    }
    const inventory = await ctx.db.query("items").collect();
    const [pool, listings] = await Promise.all([poolView(ctx, inventory), listingsForAccount(ctx, account, inventory)]);
    if (args.op === "snapshot") return { op: "snapshot", account, ...pool, listings };
    // quote: price + joint shared-pool check for the whole basket
    const days = inclusiveRentalDays(args.start, args.end);
    const own = args.hyggloOrderId ? await findBooking(ctx, account, args.hyggloOrderId) : null;
    const ownWindow = own ? reservationWindow(own) : null;
    const ownUnits = own ? reservationUnits(own) : new Map<string, number>();
    const ownIsPending = own?.status === "pending_review";
    const from = londonStockInstant(`${args.start}T00:00`, "start");
    const to = londonStockInstant(`${nextDay(args.end!)}T00:00`, "end") + pool.turnaroundBufferMinutes * 60_000;
    const byProduct = new Map(listings.map(l => [l.productId, l]));
    const need = new Map<string, number>();
    const lines = (args.lines ?? []).map(line => {
      const listing = byProduct.get(line.productId);
      if (!listing) return { productId: line.productId, qty: line.qty, found: false as const };
      for (const c of listing.components) need.set(c.masterItemId, (need.get(c.masterItemId) ?? 0) + c.qty * line.qty);
      const quote = days ? rentalQuote(listing.priceTiers, null, days, line.qty) : null;
      return { productId: line.productId, title: listing.title, qty: line.qty, found: true as const, mappingComplete: listing.mappingComplete,
        minimumRentalDays: listing.minimumRentalDays, belowMinimum: days !== null && listing.minimumRentalDays !== null && days < listing.minimumRentalDays,
        quote };
    });
    const itemById = new Map(pool.items.map(i => [i.masterItemId, i]));
    const peak = (ws: Window[]) => {
      const points = [...new Set(ws.flatMap(w => [w.start, w.end]).filter(p => p >= from && p < to).concat([from]))].sort((a, b) => a - b);
      return points.reduce((max, p) => Math.max(max, ws.filter(w => w.start <= p && w.end > p).reduce((s, w) => s + w.qty, 0)), 0);
    };
    const components = [...need].map(([masterItemId, needed]) => {
      const item = itemById.get(masterItemId);
      if (!item) return { masterItemId, needed, known: false as const, available: null };
      const confirmed = item.windows.filter(w => overlaps(w, from, to));
      const ownOverlap = ownWindow && overlaps(ownWindow, from, to) ? ownUnits.get(masterItemId) ?? 0 : 0;
      const busyConfirmed = Math.max(0, peak([...confirmed, ...item.heldWebsite.filter(w => overlaps(w, from, to))]) - (ownIsPending ? 0 : ownOverlap));
      const busyPending = Math.max(0, peak(item.pending.filter(w => overlaps(w, from, to))) - (ownIsPending ? ownOverlap : 0));
      const blackout = item.blackouts.some(b => b.start <= args.end! && b.end >= args.start!)
        || pool.vacations.some(p => p.start <= args.end! && p.end >= args.start!);
      const freeConfirmed = blackout ? 0 : Math.max(0, item.quantityOwned - busyConfirmed);
      return { masterItemId, name: item.name, needed, known: true as const, quantityOwned: item.quantityOwned,
        freeAfterConfirmed: freeConfirmed, freeAfterPending: Math.max(0, freeConfirmed - busyPending), blackout,
        available: freeConfirmed >= needed, availableIncludingPending: freeConfirmed - busyPending >= needed };
    });
    const allKnown = lines.every(l => l.found && l.mappingComplete) && components.every(c => c.known);
    const total = lines.reduce((s, l) => s + (l.found && l.quote ? l.quote.listed_total_gbp : 0), 0);
    return {
      op: "quote", account, start: args.start, end: args.end, days, checkedAt: pool.checkedAt, freshness: pool.freshness,
      excludesOwnBooking: Boolean(own), lines, components,
      basketAvailable: allKnown ? components.every(c => c.available) : null,
      basketAvailableIncludingPending: allKnown ? components.every(c => c.availableIncludingPending) : null,
      listedTotalGbp: lines.every(l => l.found && l.quote) ? total : null,
    };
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
export function parseRequest(input: unknown): { args: Record<string, unknown> } | { error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "invalid_request" };
  const body = input as Record<string, unknown>;
  const allowed: Record<string, string[]> = {
    snapshot: ["version", "op", "account"],
    booking: ["version", "op", "account", "hyggloOrderId"],
    quote: ["version", "op", "account", "start", "end", "lines", "hyggloOrderId"],
  };
  if (body.version !== 1 || typeof body.op !== "string" || !Object.prototype.hasOwnProperty.call(allowed, body.op)) return { error: "invalid_request" };
  if (Object.keys(body).some(key => !allowed[body.op as string].includes(key))) return { error: "invalid_request" };
  if (!isAccount(body.account)) return { error: "invalid_account" };
  if (body.hyggloOrderId !== undefined && (typeof body.hyggloOrderId !== "string" || !ORDER_ID.test(body.hyggloOrderId))) return { error: "invalid_order_id" };
  if (body.op === "booking") {
    if (typeof body.hyggloOrderId !== "string") return { error: "invalid_order_id" };
    return { args: { op: "booking", account: body.account, hyggloOrderId: body.hyggloOrderId } };
  }
  if (body.op === "snapshot") return { args: { op: "snapshot", account: body.account } };
  if (!validDate(body.start) || !validDate(body.end) || body.end < body.start
    || (inclusiveRentalDays(body.start, body.end) ?? Infinity) > MAX_RANGE_DAYS) return { error: "invalid_dates" };
  const lines = body.lines;
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > 12 || lines.some(l => !l || typeof l !== "object" || Array.isArray(l)
    || Object.keys(l).some(k => k !== "productId" && k !== "qty")
    || !Number.isSafeInteger((l as { productId: unknown }).productId) || (l as { productId: number }).productId < 1
    || !Number.isSafeInteger((l as { qty: unknown }).qty) || (l as { qty: number }).qty < 1 || (l as { qty: number }).qty > 20)) return { error: "invalid_lines" };
  return { args: { op: "quote", account: body.account, start: body.start, end: body.end, lines,
    ...(body.hyggloOrderId ? { hyggloOrderId: body.hyggloOrderId } : {}) } };
}

export const hmStockRead = httpAction(async (ctx, request) => {
  const reply = (status: number, payload: unknown) => new Response(JSON.stringify(payload), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  const digests = (process.env.HM_STOCK_READ_TOKEN_SHA256 ?? "").split(",").map(s => s.trim().toLowerCase()).filter(s => /^[0-9a-f]{64}$/.test(s));
  if (!digests.length) return reply(503, { version: 1, status: "error", error: "service_not_configured" });
  const presented = await sha256Hex(token);
  if (!digests.some(d => sameHex(d, presented))) return reply(401, { version: 1, status: "error", error: "unauthorized" });
  if (process.env.HM_STOCK_READ_ENABLED !== "true") return reply(503, { version: 1, status: "error", error: "disabled" });
  let input: unknown;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return reply(413, { version: 1, status: "error", error: "request_too_large" });
    input = JSON.parse(text);
  } catch { return reply(400, { version: 1, status: "error", error: "invalid_request" }); }
  const parsed = parseRequest(input);
  if ("error" in parsed) return reply(400, { version: 1, status: "error", error: parsed.error });
  try {
    const value = await ctx.runQuery(internal.hm_stock_read.read, parsed.args as never);
    assertAllowlisted(value);
    return reply(200, { version: 1, status: "success", value });
  } catch {
    return reply(503, { version: 1, status: "error", error: "source_read_failed" });
  }
});
