import { loadCanonicalListingAllocation } from "./canonical_listing_allocation";
import { confirmedClock, londonStockLabel, londonStockInstant, bufferedStockEnd, TURNAROUND_BUFFER_MINUTES } from "./confirmed_schedule";
import type { QueryCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { bestMatch } from "./item_name_match";
import { claimHoldsStock } from "./availability";
import { effStart } from "./double_booking";
import { dedupByLogicalRental } from "./reservations/predicates";
import { buildProductIndexMap, reservationItemUnits, type OverrideMap } from "./reservations/itemUnits";
import { createDefaultAdapterIndex, defaultAdapterUnits, type DefaultAdapterIndex } from "./default_adapter_units";
import type { ProductContextCache } from "./product_context";
import { loadStockInputCache, stockReservationStatuses, type StockInputSnapshot } from "./stock_input_cache";
import { cloneCacheValue } from "./lossless_cache_codec";

export type StockRequest = {
  item_name: string;
  start_date: string;
  end_date: string;
  quantity?: number;
  pickup_time?: string;
  return_time?: string;
  thread_id?: string;
  account_slug?: string;
  website_booking_id?: string;
  shared_claim_request_id?: string;
};

export function validIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + "T00:00:00Z")) &&
    new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
}

export function shiftStockDate(date: string, days: number): string {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}

export type StockDateWindow = Readonly<{ start_date: string; end_date: string }>;

/**
 * A reservation can affect a requested window when its confirmed pickup is no
 * later than the requested end and its effective return is within the
 * one-day lookback for the stock turnaround buffer. Return dates only extend
 * occupancy when their clock has been confirmed, matching stockOccupancyForItem.
 */
export function reservationOverlapsStockDateWindow(
  reservation: Doc<"reservations">,
  window: StockDateWindow,
): boolean {
  // Website checkouts use explicit timestamp windows as the physical stock
  // source, so their provider reservation dates are not a safe filter.
  if (reservation.account_slug === "dbcinema_web" && reservation.site_item_windows !== undefined) {
    return true;
  }
  if (!reservation.start_date || !reservation.end_date) return false;
  const pickupDate = reservation.pickup_date && confirmedClock(reservation, "pickup", reservation.pickup_date)
    ? reservation.pickup_date
    : reservation.start_date;
  const returnDate = reservation.return_date && confirmedClock(reservation, "return", reservation.return_date)
    ? reservation.return_date
    : reservation.end_date;
  return pickupDate <= window.end_date && returnDate >= shiftStockDate(window.start_date, -1);
}

/** Load a bounded set of reservations that may occupy the requested dates. */
export async function loadReservationsForStockWindow(
  ctx: QueryCtx,
  status: string,
  window?: StockDateWindow,
  includeWebsiteTimestampRows = true,
): Promise<Doc<"reservations">[]> {
  const snapshot = stockReservationStatuses.some((value) => value === status) ? await loadStockInputCache(ctx) : null;
  if (!window) {
    if (snapshot) return cloneCacheValue(snapshot.reservations.filter((row) => row.status === status));
    return await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", status))
      .collect();
  }

  const earliestRelevantReturn = shiftStockDate(window.start_date, -1);
  const [ending, returning, websiteRows] = cachedReservationPartitions(snapshot, status, earliestRelevantReturn, includeWebsiteTimestampRows) ?? await Promise.all([
    ctx.db
      .query("reservations")
      .withIndex("by_status_end_date", (q) => q.eq("status", status).gte("end_date", earliestRelevantReturn))
      .collect(),
    ctx.db
      .query("reservations")
      .withIndex("by_status_return_date", (q) => q.eq("status", status).gte("return_date", earliestRelevantReturn))
      .collect(),
    includeWebsiteTimestampRows
      ? ctx.db
          .query("reservations")
          .withIndex("by_account_status", (q) => q.eq("account_slug", "dbcinema_web").eq("status", status))
          .collect()
      : Promise.resolve([] as Doc<"reservations">[]),
  ]);
  const candidates = [...new Map([
    ...ending,
    ...returning,
    ...websiteRows.filter((reservation) => reservation.site_item_windows !== undefined),
  ].map((reservation) => [String(reservation._id), reservation])).values()];
  return candidates.filter((reservation) => reservationOverlapsStockDateWindow(reservation, window));
}

/** Reproduce the existing three index partitions; keep the shared union and
 * overlap predicate above unchanged. Malformed dates and tied keys use SQL. */
export function cachedReservationPartitions(snapshot: StockInputSnapshot | null, status: string, earliest: string, includeWebsite: boolean): [Doc<"reservations">[], Doc<"reservations">[], Doc<"reservations">[]] | null {
  if (!snapshot) return null;
  const rows = snapshot.reservations.filter((row) => row.status === status);
  if (rows.some((row) => !Number.isFinite(row._creationTime) || [row.end_date, row.return_date].some((date) => date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)))) return null;
  const sorted = (field: "end_date" | "return_date") => rows.filter((row) => row[field] !== undefined && row[field]! >= earliest).sort((a, b) => {
    const av = a[field]!, bv = b[field]!;
    return (av < bv ? -1 : av > bv ? 1 : 0) || a._creationTime - b._creationTime;
  });
  const ending = sorted("end_date"), returning = sorted("return_date");
  const website = includeWebsite ? rows.filter((row) => row.account_slug === "dbcinema_web").sort((a, b) => a._creationTime - b._creationTime) : [];
  if ([ending, returning, website].some((group, kind) => group.some((row, i) => i > 0 && row._creationTime === group[i - 1]._creationTime &&
    (kind === 2 || row[kind === 0 ? "end_date" : "return_date"] === group[i - 1][kind === 0 ? "end_date" : "return_date"])))) return null;
  return cloneCacheValue([ending, returning, website]);
}

export type Occupancy = {
  start: string;
  end: string;
  qty: number;
  startInstant?:number;
  endInstant?:number;
  renter_name?: string | null;
  order_id?: string;
  stock_source?:
    | { kind: "reservation"; account?: string; order?: string; mirrored_claim_requests?: string[] }
    | { kind: "checkout"; booking: string }
    | { kind: "claim"; request: string; booking?: string };
  /** Account + renter identity + complete physical basket, never name alone. */
  extension_key?: string;
};
type DateBlock = { start_date: string; end_date: string };

/** Half-open occupancy windows; check the peak, never the sum of disjoint hires. */
export function stockWindowPeak(occupancy: Occupancy[], start: string, end: string): number {
  if (end <= start || occupancy.length === 0) return 0;
  const extensionCounts = new Map<string, Map<number, number>>();
  let independent = 0;
  let extensionTotal = 0;
  const update = (row: Occupancy, delta: 1 | -1) => {
    if (!row.extension_key) {
      independent += delta * row.qty;
      return;
    }
    let counts = extensionCounts.get(row.extension_key);
    if (!counts) {
      counts = new Map();
      extensionCounts.set(row.extension_key, counts);
    }
    const oldMaximum = Math.max(0, ...counts.keys());
    const nextCount = (counts.get(row.qty) ?? 0) + delta;
    if (nextCount > 0) counts.set(row.qty, nextCount);
    else counts.delete(row.qty);
    const newMaximum = Math.max(0, ...counts.keys());
    extensionTotal += newMaximum - oldMaximum;
    if (counts.size === 0) extensionCounts.delete(row.extension_key);
  };

  const events = new Map<string, { starts: Occupancy[]; ends: Occupancy[] }>();
  const eventAt = (at: string) => {
    let event = events.get(at);
    if (!event) {
      event = { starts: [], ends: [] };
      events.set(at, event);
    }
    return event;
  };
  for (const row of occupancy) {
    if (row.end <= row.start || row.end <= start || row.start >= end) continue;
    if (row.start <= start) update(row, 1);
    else eventAt(row.start).starts.push(row);
    if (row.end < end) eventAt(row.end).ends.push(row);
  }

  let peak = independent + extensionTotal;
  for (const at of [...events.keys()].sort()) {
    const event = events.get(at)!;
    // Half-open ranges release stock before another reservation starts at the
    // same instant, matching the prior `row.end > at` predicate.
    for (const row of event.ends) update(row, -1);
    for (const row of event.starts) update(row, 1);
    peak = Math.max(peak, independent + extensionTotal);
  }
  return peak;
}

export function evaluateStockWindow(args: {
  request: StockRequest;
  owned: boolean;
  total: number;
  repair: number;
  occupancy: Occupancy[];
  blackouts: DateBlock[];
  vacations: DateBlock[];
}, includeDetails = true) {
  const { request: r, owned, total, repair, occupancy, blackouts, vacations } = args;
  const quantity = r.quantity ?? 1;
  const validTime = (time?: string) => !time || /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
  const days = (Date.parse(r.end_date) - Date.parse(r.start_date)) / 86400000 + 1;
  if (!validIsoDate(r.start_date) || !validIsoDate(r.end_date) || days < 1 || days > 366 ||
      !Number.isInteger(quantity) || quantity < 1 || quantity > 20 || !validTime(r.pickup_time) || !validTime(r.return_time)) {
    return { available: null, reason: "invalid_request", total_units: total, requested_units: quantity, free_units: null, per_day: [], conflicts: [] };
  }
  const start = `${r.start_date}T${r.pickup_time ?? "00:00"}`;
  const end = r.return_time ? `${r.end_date}T${r.return_time}` : `${shiftStockDate(r.end_date, 1)}T00:00`;
  if (end <= start) return { available: null, reason: "invalid_request", total_units: total, requested_units: quantity, free_units: null, per_day: [], conflicts: [] };
  const intersects = (b: DateBlock) => b.start_date <= r.end_date && b.end_date >= r.start_date;
  const vacation = vacations.some(intersects);
  const blackout = blackouts.some(intersects);
  if (!includeDetails) {
    const booked = stockWindowPeak(occupancy, start, end);
    const free = !owned || vacation || blackout ? 0 : Math.max(0, total - repair - booked);
    return {
      available: owned && free >= quantity,
      reason: !owned ? "not_rentable" : vacation ? "owner_away" : blackout ? "owner_blocked" : free < quantity ? "insufficient_units" : "available",
      total_units: total,
      requested_units: quantity,
      free_units: free,
      per_day: [],
      conflicts: [],
    };
  }
  const perDay = Array.from({ length: days }, (_, i) => {
    const date = shiftStockDate(r.start_date, i);
    const dayStart = i === 0 ? start : `${date}T00:00`;
    const dayEnd = i === days - 1 ? end : `${shiftStockDate(date, 1)}T00:00`;
    const booked = stockWindowPeak(occupancy, dayStart, dayEnd);
    const blocked = [...blackouts, ...vacations].some((b) => b.start_date <= date && b.end_date >= date);
    return { date, booked, repair, total, free: !owned || blocked ? 0 : Math.max(0, total - repair - booked) };
  });
  const free = Math.min(...perDay.map((d) => d.free));
  return {
    available: owned && free >= quantity,
    reason: !owned ? "not_rentable" : vacation ? "owner_away" : blackout ? "owner_blocked" : free < quantity ? "insufficient_units" : "available",
    total_units: total,
    requested_units: quantity,
    free_units: free,
    per_day: perDay,
    conflicts: occupancy.filter((o) => o.start < end && o.end > start).map((o) => ({ start: o.start, end: o.end, qty: o.qty })),
  };
}

type StockSources = { items:Doc<"items">[]; reservations:Doc<"reservations">[]; productIndex:Map<string,string>;overrides:OverrideMap;
  rawOverrides?: Doc<"listing_resolution_override">[];
  productContextCache?: ProductContextCache;
  claims:Doc<"insurance_claims">[];blackouts:Doc<"owner_unavailability">[];vacations:Doc<"vacation_periods">[];
  checkoutHolds?:Doc<"storefront_checkout_stock">["rows"];reservationUnits?:Map<string,Map<string,number>>;
  sharedStockClaims?:Doc<"dbcinema_shared_stock_claims">[];
  defaultAdapterIndex?:DefaultAdapterIndex;
  occupancyCache?:{signature?:unknown[];byItem:Map<string,Occupancy[]>} };
export async function loadStockSources(ctx: QueryCtx, window?: StockDateWindow):Promise<StockSources> {
  const snapshot = await loadStockInputCache(ctx);
  const cachedWebsite = snapshot?.reservations.filter((row) => row.account_slug === "dbcinema_web" && row.status === "pending_review").sort((a, b) => a._creationTime - b._creationTime);
  const websiteHasTies = cachedWebsite?.some((row, i) => !Number.isFinite(row._creationTime) || i > 0 && row._creationTime === cachedWebsite[i - 1]._creationTime);
  const [items, confirmed, ongoing, websitePending, index, overrides, claims, blackouts, vacations, checkoutStock, sharedStockClaims] = await Promise.all([
    snapshot ? cloneCacheValue(snapshot.items) : ctx.db.query("items").collect(),
    loadReservationsForStockWindow(ctx, "confirmed", window),
    loadReservationsForStockWindow(ctx, "ongoing", window),
    cachedWebsite && !websiteHasTies ? cloneCacheValue(cachedWebsite) : ctx.db.query("reservations").withIndex("by_account_status", q => q.eq("account_slug", "dbcinema_web").eq("status", "pending_review")).collect(),
    snapshot ? cloneCacheValue(snapshot.hygglo_product_index) : ctx.db.query("hygglo_product_index").collect(),
    snapshot ? cloneCacheValue(snapshot.listing_resolution_override) : ctx.db.query("listing_resolution_override").collect(),
    snapshot ? cloneCacheValue(snapshot.insurance_claims) : ctx.db.query("insurance_claims").collect(),
    snapshot ? cloneCacheValue(snapshot.owner_unavailability) : ctx.db.query("owner_unavailability").collect(),
    snapshot ? cloneCacheValue(snapshot.vacation_periods) : ctx.db.query("vacation_periods").withIndex("by_active_start", (q) => q.eq("is_active", true)).collect(),
    ctx.db.query("storefront_checkout_stock").withIndex("by_key",q=>q.eq("key","website")).first(),
    ctx.db.query("dbcinema_shared_stock_claims").withIndex("by_holds_stock",q=>q.eq("holds_stock",true)).take(2001),
  ]);
  if(sharedStockClaims.length>2000)throw Error("Shared stock claim limit exceeded; authoritative inventory cannot be confirmed.");
  if(process.env.REQUIRE_WEBSITE_STOCK_HOLDS_SYNC==="true" && (!checkoutStock || Date.now()-checkoutStock.receivedAt>180000))throw Error("Website checkout stock snapshot needs refresh; availability cannot be confirmed.");
  // Provider order IDs belong to an account. Do not discard another account's
  // reservation before the source-qualified exclusion can inspect it.
  const byAccount = new Map<string, Doc<"reservations">[]>();
  for (const row of [...confirmed,...ongoing,...websitePending.filter(r=>r.order_step==="VERIFIED")].filter(r=>!r.is_obsolete&&!r.hygglo_order_id?.startsWith("__probe__"))) {
    // Keep website allocation copies until their window/quantity evidence is
    // compared. A revenue-selected duplicate can hide a larger physical hold.
    const key = row.account_slug === "dbcinema_web" && row.site_item_windows !== undefined
      ? JSON.stringify(["row",row._id])
      : row.account_slug ? JSON.stringify(["account",row.account_slug]) : JSON.stringify(["row",row._id]);
    const rows = byAccount.get(key) ?? [];
    rows.push(row);
    byAccount.set(key, rows);
  }
  const reservations=[...byAccount.values()].flatMap(dedupByLogicalRental);
  const productContextCache: ProductContextCache=new Map();
  const productIndex=buildProductIndexMap(index),allocation=await loadCanonicalListingAllocation(ctx,items,overrides,reservations,productContextCache);
  const defaultAdapterIndex=createDefaultAdapterIndex(items);
  const reservationUnits=new Map<string,Map<string,number>>();
  for(const r of reservations)if(r.start_date && r.end_date && r.order_step!=="REVIEWED" && r.status!=="completed" && !(r.account_slug==="dbcinema_web"&&r.site_item_windows!==undefined))
    reservationUnits.set(String(r._id),reservationItemUnits(r,productIndex,allocation,items,undefined,defaultAdapterIndex));
  const paidWebsite=new Set(reservations.filter(r=>r.account_slug==="dbcinema_web").map(r=>r.hygglo_order_id?.replace(/^dbcinema[_:-]/,"")));
  const checkoutHolds=(checkoutStock?.rows??[]).filter(h=>h.expiresAt>Date.now()&&!paidWebsite.has(h.bookingId));
  return {checkoutHolds,sharedStockClaims,items,reservations,productIndex,overrides:allocation,rawOverrides:overrides,productContextCache,claims,blackouts,vacations,reservationUnits,defaultAdapterIndex,occupancyCache:{byItem:new Map()}};
}

export function resolveStockItem(name: string, items: Doc<"items">[]) {
  const exact = items.filter((i) => i.name_canonical.trim().toLowerCase() === name.trim().toLowerCase());
  if (exact.length === 1) return { match: exact[0], confident: true, ambiguousWith: [] };
  return bestMatch(name, items, (i) => i.name_canonical, (i) => i.aliases ?? []);
}

/** Forecast availability ends after the agreed return plus one-hour turnaround.
 * An overdue custody flag does not silently extend the booked period. */
function quotationEnd(r: {end_date:string;return_date?:string|null;return_time?:string;return_time_provenance?:import("../../src/lib/booking-schedule-evidence").ScheduleProof}) {
  return r.return_date && confirmedClock(r,"return",r.return_date) ? r.return_date : r.end_date;
}

/** Only a source-qualified identity can remove an existing stock allocation. */
function isRequestOccupancy(row: Occupancy, request: StockRequest): boolean {
  const source = row.stock_source;
  if (!source) return false;
  if (source.kind === "reservation") return (!!request.account_slug && !!request.thread_id &&
    source.account === request.account_slug && source.order === request.thread_id) ||
    (!!request.website_booking_id && source.account === "dbcinema_web" && source.order === request.website_booking_id) ||
    (!!request.shared_claim_request_id && !!source.mirrored_claim_requests?.includes(request.shared_claim_request_id));
  if (source.kind === "checkout") return !!request.website_booking_id && source.booking === request.website_booking_id;
  return !!request.shared_claim_request_id && source.request === request.shared_claim_request_id;
}

/** Shared physical occupancy, including extensions, per-item windows and
 * agreed return windows. Callers project it without exposing renter identities. */
export function stockOccupancyForItem(sources: Awaited<ReturnType<typeof loadStockSources>>, item: Doc<"items">, request: StockRequest) {
  const occupancy: Occupancy[] = [];
  const claimsByBooking = new Map<string, NonNullable<typeof sources.sharedStockClaims>>();
  for (const claim of sources.sharedStockClaims ?? []) if (claim.holds_stock && claim.booking_id) {
    const claims = claimsByBooking.get(claim.booking_id) ?? [];
    claims.push(claim);
    claimsByBooking.set(claim.booking_id, claims);
  }
  const quantities = (rows: { item_id: unknown; start: number; end: number; qty: number }[]) => {
    const out = new Map<string, number>();
    for (const row of rows) {
      const key = JSON.stringify([String(row.item_id), row.start, row.end]);
      out.set(key, (out.get(key) ?? 0) + row.qty);
    }
    return out;
  };
  const candidates = new Map<Doc<"reservations">, NonNullable<typeof sources.sharedStockClaims>>();
  const candidateCount = new Map<string, number>();
  for (const row of sources.reservations) {
    const windows = row.site_item_windows;
    if (row.account_slug !== "dbcinema_web" || row.is_obsolete || row.status === "cancelled" || row.status === "completed" ||
        row.order_step === "REVIEWED" || !row.start_date || !row.end_date || !windows?.length ||
        !windows.every(w => w.endExclusive === true && w.stockWindowVersion === 2 && w.turnaroundBufferMinutes === TURNAROUND_BUFFER_MINUTES)) continue;
    const saved = quantities(windows);
    const matches = (claimsByBooking.get(row.hygglo_order_id ?? "") ?? []).filter(claim => {
      const held = quantities(claim.items);
      return saved.size === held.size && [...saved].every(([key, qty]) => held.get(key) === qty);
    });
    candidates.set(row, matches);
    for (const claim of matches) candidateCount.set(claim.request_id, (candidateCount.get(claim.request_id) ?? 0) + 1);
  }
  const mirroredClaims = new Set<string>();
  const reservationMirrors = new Map<Doc<"reservations">, string[]>();
  for (const [row, matches] of candidates) if (matches.length === 1 && candidateCount.get(matches[0].request_id) === 1) {
    mirroredClaims.add(matches[0].request_id);
    reservationMirrors.set(row, [matches[0].request_id]);
  }
  for (const r of sources.reservations) {
    // RETURNED is Hygglo's next-to-do step: the kit is still with its renter.
    // REVIEWED means return is complete, including while a review is pending.
    if (r.is_obsolete || r.order_step === "REVIEWED" || r.status === "completed") continue;
    if (!r.start_date || !r.end_date) continue;
    if (r.account_slug === "dbcinema_web" && r.site_item_windows !== undefined) {
      // Only a unique complete match can identify a claim and reservation as
      // the same allocation; ambiguous or partial matches remain occupied.
      const mirrored_claim_requests = reservationMirrors.get(r) ?? [];
      const stock_source = {kind:"reservation" as const,account:r.account_slug,order:r.hygglo_order_id,mirrored_claim_requests};
      const windows = r.site_item_windows.filter(w => String(w.item_id) === String(item._id));
      for (const w of windows) {
        if(w.endExclusive===true && w.stockWindowVersion===2){
          const endInstant=w.end+(TURNAROUND_BUFFER_MINUTES-(w.turnaroundBufferMinutes??0))*60_000;
          let start=londonStockLabel(w.start),end=londonStockLabel(endInstant);
          // A repeated DST clock cannot describe a positive interval in a
          // civil-label quote; keep its boundary day conservatively occupied.
          if(end<=start){start=start.slice(0,10)+"T00:00";end=shiftStockDate(end.slice(0,10),1)+"T00:00";}
          occupancy.push({start,end,startInstant:w.start,endInstant,qty:w.qty,renter_name:r.renter_name,order_id:r.hygglo_order_id,stock_source});continue;
        }
        const pickup = new Date(w.start).toISOString().slice(0,10);
        const agreedReturn = new Date(w.end).toISOString().slice(0,10);
        const ret = agreedReturn;
        const pickupTime = w.pickupTime === undefined ? r.pickup_time : w.pickupTime;
        const returnTime = w.returnTime === undefined ? r.return_time : w.returnTime;
        const end = returnTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(returnTime)
          ? `${ret}T${returnTime}`
          : `${shiftStockDate(ret,1)}T00:00`;
        occupancy.push({start:`${pickup}T${pickupTime ?? "00:00"}`,startInstant:londonStockInstant(`${pickup}T${pickupTime ?? "00:00"}`,"start"),...bufferedStockEnd(end),qty:w.qty,renter_name:r.renter_name,order_id:r.hygglo_order_id,stock_source});
      }
      continue;
    }
    const units = sources.reservationUnits?.get(String(r._id)) ?? reservationItemUnits(r, sources.productIndex, sources.overrides, sources.items,undefined,sources.defaultAdapterIndex);
    const qty = units.get(String(item._id)) ?? 0;
    if (qty <= 0) continue;
    const pickup = r.pickup_date && confirmedClock(r,"pickup",r.pickup_date) ? r.pickup_date : r.start_date;
    const ret = quotationEnd({...r,end_date:r.end_date});
    const returnTime = confirmedClock(r,"return",ret);
    let end = `${shiftStockDate(ret, 1)}T00:00`;
    if (returnTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(returnTime)) {
      end = `${ret}T${returnTime}`;
    }
    let start = `${pickup}T${confirmedClock(r,"pickup",pickup) ?? "00:00"}`;
    if (end <= start) {
      // Historical logistics can put pickup after the saved return. Preserve
      // the authoritative booked days instead of emitting an impossible span
      // that prevents every storefront stock check. Custody stays unchanged.
      start = `${r.start_date}T00:00`;
      end = `${shiftStockDate(r.end_date, 1)}T00:00`;
    }
    const name = r.renter_name?.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
    const renter = r.renter_id ? `id:${r.renter_id}` : name && !["unknown", "unknown renter", "?", "—"].includes(name) ? `name:${name}` : undefined;
    // Preserve same-kit extensions; sharing a battery or adapter does not make
    // two different kits one rental. Quantity is part of the complete basket.
    const extension_key = renter && r.account_slug ? JSON.stringify([r.account_slug, renter, [...units].sort(([a], [b]) => a.localeCompare(b))]) : undefined;
    occupancy.push({ start, startInstant:londonStockInstant(start,"start"), ...bufferedStockEnd(end), qty, renter_name: r.renter_name, order_id: r.hygglo_order_id, extension_key, stock_source:{kind:"reservation",account:r.account_slug,order:r.hygglo_order_id} });
  }
  for(const h of sources.checkoutHolds??[]) {
    if(h.item_id!==item._id||h.expiresAt<=Date.now())continue;
    const endInstant=h.endExclusive?h.end+(TURNAROUND_BUFFER_MINUTES-h.bufferMinutes)*60000:h.end+86400000+TURNAROUND_BUFFER_MINUTES*60000;
    let start=londonStockLabel(h.start),end=londonStockLabel(endInstant);
    if(end<=start){start=start.slice(0,10)+"T00:00";end=shiftStockDate(end.slice(0,10),1)+"T00:00";}
    occupancy.push({start,end,startInstant:h.start,endInstant,qty:h.qty,order_id:"checkout:"+h.bookingId,stock_source:{kind:"checkout",booking:h.bookingId}});
  }
  for(const claim of sources.sharedStockClaims??[]) {
    if(!claim.holds_stock)continue;
    if (mirroredClaims.has(claim.request_id)) continue;
    for(const held of claim.items) {
      if(held.item_id!==item._id)continue;
      let start=londonStockLabel(held.start),end=londonStockLabel(held.end);
      if(end<=start){start=start.slice(0,10)+"T00:00";end=shiftStockDate(end.slice(0,10),1)+"T00:00";}
      occupancy.push({start,end,startInstant:held.start,endInstant:held.end,qty:held.qty,order_id:"shared_claim:"+claim.request_id,stock_source:{kind:"claim",request:claim.request_id,booking:claim.booking_id}});
    }
  }
  return occupancy.filter(row=>!isRequestOccupancy(row,request));
}

export function stockForItem(sources: Awaited<ReturnType<typeof loadStockSources>>, item: Doc<"items">, request: StockRequest, includeDetails = true) {
  // Project physical custody once per immutable query snapshot and item. A
  // different conversation/date only changes exclusion and window evaluation.
  // There is no cross-query cache or weaker stock freshness.
  const cache=sources.occupancyCache;
  let occupancy:Occupancy[];
  if(cache){
    const signature=[sources.reservations,sources.items,sources.productIndex,sources.overrides,sources.reservationUnits,sources.checkoutHolds,sources.sharedStockClaims];
    if(!cache.signature||signature.some((value,index)=>value!==cache.signature![index])){cache.byItem.clear();cache.signature=signature;}
    const id=String(item._id);
    let all=cache.byItem.get(id);
    if(!all){all=stockOccupancyForItem(sources,item,{...request,thread_id:undefined,website_booking_id:undefined,shared_claim_request_id:undefined});cache.byItem.set(id,all);}
    occupancy=all.filter(row=>!isRequestOccupancy(row,request));
  }else occupancy=stockOccupancyForItem(sources,item,request);
  const repair = sources.claims.filter(claimHoldsStock).reduce((n, c) => n + (c.repair_item_ids ?? []).filter((id) => id === item._id).length, 0);
  const result = evaluateStockWindow({ request, owned: item.status === "active" && !item.is_marketing_only && item.qty > 0, total: item.qty, repair, occupancy, blackouts: sources.blackouts.filter((b) => b.item_id === item._id), vacations: sources.vacations }, includeDetails);
  // A confirmed minimum supports positive availability within that bound,
  // but a request above it does not prove the remaining units do not exist.
  // Keep definite closures and unrentable items negative.
  const beyondKnownMinimum = item.quantity_basis?.basis === "owner_lower_bound" && result.reason === "insufficient_units";
  const constrainedDays = !beyondKnownMinimum && result.reason === "insufficient_units"
    ? result.per_day.filter((day) => day.free < result.requested_units)
    : [];
  const rentedDuringRequest = constrainedDays.some((day) => day.booked > 0);
  const awayForRepair = constrainedDays.some((day) => day.repair > 0);
  const renterSafeAvailabilityNote = rentedDuringRequest && awayForRepair
    ? "Some units are already booked and others are away for repair during part of the requested period."
    : rentedDuringRequest
      ? "Some units are already booked during part of the requested period."
      : awayForRepair
        ? "Some units are away for repair during part of the requested period."
        : undefined;
  return { ...result, ...(beyondKnownMinimum ? {available:null,reason:"stock_above_confirmed_minimum"} : {}),
    ...(renterSafeAvailabilityNote ? { renter_safe_availability_note: renterSafeAvailabilityNote } : {}),
    ...(item.quantity_basis ? { quantity_basis: item.quantity_basis } : {}), item_name: item.name_canonical, item_id: item._id, kind: item.kind, owned: item.status === "active" && !item.is_marketing_only && item.qty > 0, is_marketing_only: item.is_marketing_only === true, buffer_minutes: TURNAROUND_BUFFER_MINUTES, source: "shared_inventory_confirmed_rentals", checked_at: Date.now() };
}

export async function checkRentalStock(ctx: QueryCtx, request: StockRequest) {
  const sources = await loadStockSources(ctx);
  const resolved = resolveStockItem(request.item_name, sources.items);
  if (!resolved.confident || !resolved.match) {
    return { available: null, found: false, owned: null, reason: resolved.ambiguousWith.length ? "ambiguous_item" : "unknown_item", item_name: request.item_name, free_units: null, total_units: null, requested_units: request.quantity ?? 1, per_day: [], conflicts: [], alternatives: resolved.ambiguousWith.map((i) => i.name_canonical), checked_at: Date.now() };
  }
  return { found: true, ...stockForRentalItem(sources, resolved.match, request), alternatives: [] };
}

/** Rentable camera offering includes its recorded supplied adapters. Keep
 * stockForItem physical-only for component receipts and basket aggregation. */
export function stockForRentalItem(sources:Awaited<ReturnType<typeof loadStockSources>>,item:Doc<"items">,request:StockRequest,includeDetails = true) {
  const primary=stockForItem(sources,item,request,includeDetails);
  if (primary.reason === "invalid_request") return primary;
  const defaults=defaultAdapterUnits(item,sources.items);
  if (!defaults.components.length && !defaults.unresolved.length) return primary;
  const components=[{...primary,units_per_item:1},...defaults.components.map(c=>{
    const adapter=sources.items.find(i=>String(i._id)===c.item_id)!;
    return {...stockForItem(sources,adapter,{...request,item_name:adapter.name_canonical,quantity:c.qty*(request.quantity??1)},includeDetails),units_per_item:c.qty};
  })];
  const negative=components.some(c=>c.available===false);
  const available=negative?false:defaults.unresolved.length?null:components.every(c=>c.available===true)?true:null;
  const free=defaults.unresolved.length?null:Math.min(...components.map(c=>c.free_units==null?0:Math.floor(c.free_units/c.units_per_item)));
  const total=Math.min(...components.map(c=>Math.floor(c.total_units/c.units_per_item)));
  const per_day=primary.per_day.map(day=>({...day,free:Math.min(...components.map(c=>{
    const date=c.per_day.find(d=>d.date===day.date);
    return date?Math.floor(date.free/c.units_per_item):0;
  }))}));
  const renterNotes=[...new Set(components.flatMap(c=>c.renter_safe_availability_note?[`${c.item_name}: ${c.renter_safe_availability_note}`]:[]))];
  return {...primary,available,free_units:free,total_units:total,per_day,reason:negative?"supplied_component_unavailable":available===true?"available":defaults.unresolved.length?"unresolved_default_adapter":"supplied_component_stock_unknown",
    ...(renterNotes.length?{renter_safe_availability_note:renterNotes.join(" ")}:{}),
    source:"item_with_supplied_adapters",components,unresolved_default_adapters:defaults.unresolved};
}
