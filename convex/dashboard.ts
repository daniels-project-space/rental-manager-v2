import { useReservationReadModel } from "./lib/reservation_read_queries";
import { claimRevenuePayout } from "./lib/claimRevenue";
import { readFullInventory } from "./lib/inventory_read";
import { websiteCaseView, type WebsiteCaseRow } from "./lib/websiteCases";
import { loadHandoffReservations } from "./lib/handoff_reservations";
import { listingDisplayName, shortItemName, shortListingTitle } from "./lib/item_display_name";
import { query, type QueryCtx, internalQueryOf, requireOwner } from "./owner_functions";
import { v } from "convex/values";
import { infoPoolEnabledAccounts } from "./lib/feature_flags_helper";
import type { Doc } from "./_generated/dataModel";
import { websiteCalendarPeriods, websiteWindowUnits } from "./lib/reservations/itemUnits";
import { reservationOuterHandover, websiteHireWindows } from "./lib/website_handover";
import {
  dedupByLogicalRental,
  dedupKey,
  effectiveDate,
  isConfirmedWithDates,
  isInventoryCommittedWithDates,
  isOngoing,
  isPaidWithV1Legacy,
  isPendingVerification,
  isUpcoming,
  netOf,
  revenueDate,
  displayPickupDate,
  displayReturnDate,
  logicalGroupIds,
  type ReservationRow,
} from "./lib/reservations/predicates";
import { realisedMonthRevenue, rentalMonthProjectionInputs } from "./lib/reservations/monthRevenue";
import { loadCompletedMonthlyRows, loadWebsiteMonthlyRows, loadHyggloCancellationMonthlyRows } from "./lib/monthly_revenue_rows";
import { confirmedHeadlineOrder, confirmedPickupWindow } from "./lib/confirmed_headline_order";
import { mergeConfirmedHeadlineWindows, takeRentalHeadlineWindow } from "./lib/confirmed_headline_reads";
import {
  pctOfTarget,
  projectCurrentMonth,
} from "./lib/month_projection";
import { passesNameSanityCheck } from "./lib/reservations/itemResolution";
import { londonToday, londonTime, pickupIsUpcoming } from "./lib/effectiveDates";
import { isOpenPendingReviewBooking, needsOwnerReply } from "./lib/pending_review_queue";
import { compareQuickReplies } from "./lib/quick_reply_sort";
import { ACCOUNT_SLUGS } from "./lib/reservations/accounts";
import {
  resolveImageForReservationItem,
  buildSharedImageBlacklist,
  pickRepresentativeItem,
  normaliseItemName,
  type ImageHint,
} from "./lib/imageResolution";
import { effEnd as effEndImpl, effStart as effStartImpl, extensionOccupancyQty } from "./lib/double_booking";
import { claimHoldsStock } from "./lib/availability";
// Attribution engine (was gated by `use_new_attribution_engine` — Phase 6 cutover).
// The rental-volume queries now reach it through ./lib/rental_volume.
import { OWNER_SHARE as OWNER_SHARE_CANONICAL } from "./lib/revenue_attribution";
import {
  tieredCreditTotals,
  median as medianOfArray,
  type AiDecisionLite,
  type AiDecisionAuditLite,
} from "./lib/ai_attribution";
import { computeMissedRevenue } from "./lib/missed_revenue";
import {
  aggregateKindEntries,
  forEachAttributionLine,
  labelFor,
  loadRentalVolumeWindow,
} from "./lib/rental_volume";
import { loadMonthlyVerificationLosses } from "./lib/monthly_verification";
import { countPlatformFallout } from "./lib/platform_fallout";

function activeRentalKind(row: Doc<"reservations">, today: string, time: string) {
  if (!isConfirmedWithDates(row)) return null;
  if (row.account_slug === "dbcinema_web" && row.booking_status) {
    if (row.booking_status === "active") return "ongoing";
    if (row.booking_status !== "confirmed") return null;
    const handover = reservationOuterHandover(row);
    return handover.return_date && handover.return_date >= today ? "upcoming" : null;
  }
  if (pickupIsUpcoming(row, today, time)) return "upcoming";
  return isOngoing(row, today) ? "ongoing" : null;
}

function websiteHandoverAttention(
  row: Doc<"reservations">,
  handover: ReturnType<typeof reservationOuterHandover>,
  today: string,
  time: string,
) {
  if (row.account_slug !== "dbcinema_web" || !["confirmed", "active"].includes(row.booking_status ?? "")) return null;
  const isOut = row.booking_status === "active";
  const day = isOut ? handover.return_date : handover.pickup_date;
  const clock = isOut ? handover.return_time : handover.pickup_time;
  const passed = day && (day < today || (day === today && clock && clock < time));
  if (!passed) return null;
  return isOut ? "return_not_recorded" : "pickup_not_recorded";
}

async function loadUnreturnedWebsiteRentals(ctx: QueryCtx, accountSlug: string | null) {
  if (accountSlug && accountSlug !== "dbcinema_web") return [];
  // Website writes DELIVERED only after collection. This indexed lane keeps
  // genuinely unreturned gear visible after every scheduled date window closes.
  const candidates = await takeRentalHeadlineWindow(ctx.db.query("reservations").withIndex("by_account_order_step_start", q =>
    q.eq("account_slug", "dbcinema_web").eq("order_step", "DELIVERED")), "collected Website rentals");
  return candidates.filter(row => row.booking_status === "active" && isConfirmedWithDates(row));
}

/** Apply the dashboard's logical-rental grouping and active-date rules in one place. */
function groupActiveRentals<T extends Doc<"reservations">>(rows: T[], today: string, time: string) {
  const confirmedWithDates = rows.filter((r) => isConfirmedWithDates(r));
  const groupId = logicalGroupIds(confirmedWithDates);
  const groups = new Map<string, T[]>();
  for (const row of dedupByLogicalRental(confirmedWithDates)) {
    const id = groupId.get(row._id) ?? row._id;
    const members = groups.get(id);
    if (members) members.push(row);
    else groups.set(id, [row]);
  }

  const merged = Array.from(groups.values()).map((members): T => {
    const sorted = members.slice().sort((a, b) =>
      displayPickupDate(a).localeCompare(displayPickupDate(b)),
    );
    const base = sorted[0];
    let spanEnd = displayReturnDate(base);
    let netSum = 0;
    for (const member of sorted) {
      const end = displayReturnDate(member);
      if (end > spanEnd) spanEnd = end;
      netSum += netOf(member);
    }
    const live = sorted.find((member) =>
      displayPickupDate(member) <= today && displayReturnDate(member) >= today,
    ) ?? base;
    return {
      ...base,
      return_date: spanEnd,
      net_to_owner_gbp: netSum,
      order_step: live.order_step,
    } as T;
  });

  const upcomingRows: T[] = [];
  const ongoingRows: T[] = [];
  for (const row of merged) {
    const kind = activeRentalKind(row, today, time);
    if (kind === "ongoing") ongoingRows.push(row);
    if (kind === "upcoming") upcomingRows.push(row);
  }
  return { ongoingRows, upcomingRows };
}

const ACTIVE_RENTAL_DRAWER_LIMIT = 30;
const POST_PICKUP_ORDER_STEPS = new Set(["BOOKED_AFTER_VERIFIED", "DELIVERED", "RETURNED", "REVIEWED"]);
const isPostPickupRental = (row: { order_step?: string }) =>
  typeof row.order_step === "string" && POST_PICKUP_ORDER_STEPS.has(row.order_step);
const inclusiveRentalDays = (start: string, end: string) =>
  Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1);

// ─────────────────────────────────────────────────────────────────────────────
// Shared item-tile builder (Phase 9 / FIX-DESIGN §4.5)
// Lifted out of getStatsDrawerData / getNextRentals to eliminate the previous
// duplication. Routes every image through resolveImageForReservationItem so
// catalogue-level cross-pollination (Pass-1 root cause) cannot leak into
// dashboard widgets.
// ─────────────────────────────────────────────────────────────────────────────
type TileSourceItem = {
  item_id?: string | null;
  item_name_canonical: string;
  qty?: number;
};
type ResolvedItemEntry = {
  item_id?: string | null;
  item_name_canonical: string;
  qty?: number;
  confidence?: number;
};
export type ItemTile = {
  name: string;
  image_url: string | null;
  qty: number;
};

/**
 * Build the per-tile array for one reservation row using the
 * resolveImageForReservationItem resolver. Null/undefined item_ids are NOT
 * collapsed into a single bucket — they are emitted as separate placeholder
 * tiles keyed by `__null_<index>` so unresolved items render individually
 * rather than disappearing into one merged row.
 */
export function buildItemTilesShared(args: {
  reservation: {
    image_hints?: ImageHint[] | null;
    expanded_items?: Array<TileSourceItem> | null;
    resolved_items?: Array<ResolvedItemEntry> | null;
    photos_urls?: string[] | null;
    account_slug?: string | null;
  };
  itemImageById: Map<string, { name: string; image_url: string | null }>;
  sharedBlacklist: Set<string>;
  // Phase 5.3: forward the priority-0 listing_images bank so the shared-helper
  // paths (getStatsDrawerData fallback, getNextRentals) stop bypassing it.
  bankByProduct?: Map<string, string>;
  // Resolve a hygglo product_id for one source item (by item_id + canonical
  // name). Caller owns the mapping (it has the reservation's hygglo_items).
  productIdForItem?: (item: TileSourceItem) => number | null;
}): ItemTile[] {
  const {
    reservation,
    itemImageById,
    sharedBlacklist,
    bankByProduct,
    productIdForItem,
  } = args;
  const accountSlug = reservation.account_slug ?? null;
  const imageHints: ImageHint[] = reservation.image_hints ?? [];
  const resolved: ResolvedItemEntry[] = reservation.resolved_items ?? [];

  // PASS-5 fix (2026-05-15): The Pass-4 round-robin fallback CAUSED visual
  // duplication on the live dashboard. When a rental had M items but only
  // N<M product photos (e.g. Isiaq Adeyemi: 3 items, 1 photo → 3 identical
  // tiles; Christian Asante: 4 items, 1 photo → 4 identical tiles), every
  // unresolved item got assigned the SAME repeating photo from the round
  // robin. User reported "items duplicating multiple times" because tiles
  // looked identical even though `alt` text differed.
  //
  // We now keep `image_url = null` when the per-item resolver returns null.
  // The frontend (ActiveDrawer.tsx, CalendarStrip, etc.) already renders a
  // distinctive 3-letter abbreviation placeholder for null URLs, which is
  // unique per item name and avoids the duplicate-photo illusion. This is
  // closer to v1 behavior (v1 showed "Item × qty" text with no per-item
  // image; the abbrev tile is a strict UX improvement).
  //
  // photos_urls is still received in args for forward compat / debugging
  // but is intentionally NOT used to manufacture fallback tile images.
  // (referenced once for typecheck — the field is preserved in the API.)
  void reservation.photos_urls;

  // Confidence lookup keyed by item_id (only resolved entries have it).
  const confidenceById = new Map<string, number>();
  for (const ri of resolved) {
    if (ri.item_id != null && typeof ri.confidence === "number") {
      confidenceById.set(ri.item_id, ri.confidence);
    }
  }

  // Prefer expanded_items (bundle-decomposed). Fall back to resolved_items
  // when the resolver hasn't run yet on this reservation.
  const expanded: TileSourceItem[] = reservation.expanded_items ?? [];
  const source: TileSourceItem[] =
    expanded.length > 0
      ? expanded
      : resolved.map((x) => ({
          item_id: x.item_id ?? null,
          item_name_canonical: x.item_name_canonical,
          qty: x.qty ?? 1,
        }));

  // Dedup by item_id; null/undefined item_ids get a unique synthetic key per
  // row so they stay as distinct placeholder tiles instead of merging into
  // one bogus "undefined" bucket.
  const counts = new Map<string, ItemTile>();
  source.forEach((x, idx) => {
    const hasItemId = x.item_id != null && x.item_id !== "";
    const dedupKey = hasItemId ? (x.item_id as string) : `__null_${idx}`;
    const inv = hasItemId ? itemImageById.get(x.item_id as string) : undefined;
    const name = inv?.name ?? x.item_name_canonical;

    const itemsTableEntry = inv ? { image_url: inv.image_url } : undefined;
    const resolvedConfidence = hasItemId
      ? confidenceById.get(x.item_id as string)
      : undefined;

    const resolved = resolveImageForReservationItem({
      imageHints,
      itemName: name,
      itemsTableEntry,
      resolvedConfidence,
      sharedBlacklist,
      // Phase 5.3: priority-0 bank now reached on the shared-helper paths.
      bankByProduct,
      accountSlug,
      productId: productIdForItem ? productIdForItem(x) : null,
    });

    // PASS-5 fix: no round-robin fallback. Null URLs render as per-item
    // abbreviation placeholders in the frontend, which are unique per item
    // name and never look duplicated.
    const finalUrl = resolved.url ?? null;

    const qty = x.qty ?? 1;
    const existing = counts.get(dedupKey);
    if (existing) {
      existing.qty += qty;
    } else {
      counts.set(dedupKey, { name: shortItemName(name), image_url: finalUrl, qty });
    }
  });
  return Array.from(counts.values());
}

/** Website kit parts may share one listing ID, so the listing mirror cannot describe the physical allocation. */
function websiteActiveKit(row: Doc<"reservations">) {
  if (row.account_slug !== "dbcinema_web" || row.site_item_windows === undefined) return null;

  const namesByItem = new Map<string, string>();
  for (const item of [...(row.resolved_items ?? []), ...(row.expanded_items ?? [])]) {
    if (item.item_id && item.item_name_canonical) namesByItem.set(item.item_id, item.item_name_canonical);
  }
  const allocations = websiteWindowUnits(row.site_item_windows, undefined, {
    pickupTime: row.pickup_time,
    returnTime: row.return_time,
  });
  const nameCounts = new Map<string, number>();
  for (const itemId of allocations.keys()) {
    const name = namesByItem.get(itemId);
    if (name) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const imagesByName = new Map<string, string | null>();
  for (const hint of row.image_hints ?? []) {
    if (hint.source !== "manual_override") continue;
    const previous = imagesByName.get(hint.item_name);
    imagesByName.set(hint.item_name, previous === undefined || previous === hint.image_url ? hint.image_url : null);
  }

  const itemTiles = Array.from(allocations, ([itemId, qty]) => {
    const name = namesByItem.get(itemId);
    return {
      name: name ?? "Unresolved equipment",
      qty,
      image_url: name && nameCounts.get(name) === 1 ? imagesByName.get(name) ?? null : null,
    };
  });
  const imageTiles = new Map<string, { image_url: string; name: string; names_in_group: string[]; qty: number }>();
  const extraTextItems: string[] = [];
  const displayName = (item: ItemTile) => item.qty > 1 ? `${item.name} ×${item.qty}` : item.name;
  for (const tile of itemTiles) {
    if (!tile.image_url) {
      extraTextItems.push(displayName(tile));
      continue;
    }
    const existing = imageTiles.get(tile.image_url);
    if (existing) {
      existing.names_in_group.push(tile.name);
      existing.qty += tile.qty;
    } else {
      imageTiles.set(tile.image_url, { ...tile, image_url: tile.image_url, names_in_group: [tile.name] });
    }
  }
  const images = [...imageTiles.values()];
  return {
    authoritative_website_kit: true as const,
    items: itemTiles.map((item) => item.name),
    item_names_summary: itemTiles.map(displayName).join(", ") || "No equipment reserved",
    item_image_tiles: images,
    item_tiles: itemTiles,
    extra_text_items: extraTextItems,
    photo_url: images[0]?.image_url ?? null,
    master_image_url: images[0]?.image_url ?? null,
  };
}

// Local alias so existing call sites that name the helper *Str stay working.
const effectiveDateStr = effectiveDate;

const TODAY = () => new Date().toISOString().slice(0, 10);

const isoWeekBounds = () => {
  const now = new Date();
  const day = now.getDay();
  const diffToMon = (day === 0 ? -6 : 1 - day);
  const mon = new Date(now);
  mon.setDate(now.getDate() + diffToMon);
  const sun = new Date(mon);
  sun.setDate(mon.getDate() + 6);
  return { weekStart: mon.toISOString().slice(0, 10), weekEnd: sun.toISOString().slice(0, 10) };
};

const monthBounds = () => {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);
  return { monthStart: start, monthEnd: end };
};

// ─────────────────────────────────────────────────────────────────────────────
// W02 Stats Drawer — single reactive query powering all 16 stat-card drawers.
//
// Pre-fetch strategy: one query, 5 collect() calls total (reservations, items,
// denial_records, owner_unavailability, sync_state). All 16 card payloads are
// derived from these in-memory with zero extra round-trips.
//
// Cards with no real data source return placeholder zeros / empty arrays;
// each is marked TODO so callers can render empty-state gracefully.
// ─────────────────────────────────────────────────────────────────────────────

/** Order steps that represent a live paid/active booking (non-obsolete). */
const ACTIVE_ORDER_STEPS = new Set([
  "FUNDS_RESERVED",
  "VERIFIED",
  "BOOKED_AFTER_VERIFIED",
  "DELIVERED",
  "RETURNED",
  "REVIEWED",
]);

// ── Insurance/Case card builder — SINGLE SOURCE OF TRUTH ───────────────────
// Used by BOTH the live compute path (below) AND the cached read-time overlay
// in the MV branch. The MV payload's insurance.claims[].stage is frozen at the
// hourly refresh, so advancing a claim (insurance_claims.advanceStage) would
// otherwise not surface until the next refresh — the drawer reads getStatsDrawerData,
// not insurance_claims.list. We rebuild this card live on every read so stage
// transitions (Advance / Back / Deny / Credit) are instant, mirroring the
// conflict-dismissal and scanner read-time overlays already in the cached branch.
type ClaimRowLite = WebsiteCaseRow & {
  _id: unknown;
  stage?: string;
  status?: string;
  account_slug?: string | null;
  item_name_canonical?: string | null;
  renter_name?: string;
  amount_gbp: number;
  claim_date: string;
  description?: string | null;
  payout_amount_gbp?: number;
  credited_to_month?: string;
  credited_at?: number;
  revenue_excluded_at?: number;
  created_at: number;
};
function buildInsuranceCard(claimRows: ClaimRowLite[]) {
  const yearStart = new Date(new Date().getFullYear(), 0, 1).toISOString().slice(0, 10);
  const claimStage = (c: { stage?: string; status?: string }): string => {
    if (c.status === "closed" || c.stage === "closed") return "closed";
    if (c.status === "denied") return "denied";
    if (c.status === "settled" || c.status === "added_to_revenue") return "added_to_revenue";
    if (c.stage) return c.stage;
    return "case_opened";
  };
  let openCount = 0;
  let openAmount = 0;
  let settledCountYTD = 0;
  let settledAmountYTD = 0;
  let deniedCountYTD = 0;
  for (const c of claimRows) {
    const st = claimStage(c);
    if (st !== "added_to_revenue" && st !== "denied" && st !== "closed") { openCount++; openAmount += c.amount_gbp; continue; }
    if (c.claim_date >= yearStart) {
      if (st === "added_to_revenue" && c.revenue_excluded_at === undefined) { settledCountYTD++; settledAmountYTD += (c.payout_amount_gbp ?? c.amount_gbp); }
      else if (st === "denied") { deniedCountYTD++; }
    }
  }
  return {
    open_count: openCount,
    open_amount_gbp: Math.round(openAmount * 100) / 100,
    settled_count_ytd: settledCountYTD,
    settled_amount_ytd_gbp: Math.round(settledAmountYTD * 100) / 100,
    denied_count_ytd: deniedCountYTD,
    total_count: claimRows.length,
    claims: claimRows.slice(0, 50).map((c) => ({
      id: c._id as string,
      ...websiteCaseView(c),
      accountSlug: c.account_slug ?? null,
      itemNameCanonical: c.item_name_canonical ?? null,
      renterName: c.renter_name ?? null,
      amountGbp: c.amount_gbp,
      claimDate: c.claim_date,
      description: c.description ?? null,
      status: c.status,
      stage: claimStage(c),
      payoutAmountGbp: c.payout_amount_gbp ?? null,
      creditedToMonth: c.credited_to_month ?? null,
      creditedAt: c.credited_at ?? null,
      revenueExcluded: c.revenue_excluded_at !== undefined,
      createdAt: c.created_at,
    })),
  };
}

// Read live, account-scoped claim rows in the same order the live compute uses
// (claim_date desc), so the overlay's claims list matches the legacy shape.
async function liveInsuranceCard(
  ctx: QueryCtx,
  accountSlug: string | null,
) {
  let claimRows = accountSlug
    ? await ctx.db
        .query("insurance_claims")
        .withIndex("by_account", (q) => q.eq("account_slug", accountSlug))
        .collect()
    : await ctx.db.query("insurance_claims").collect();
  claimRows = claimRows
    .slice()
    .sort((a: ClaimRowLite, b: ClaimRowLite) =>
      a.claim_date < b.claim_date ? 1 : a.claim_date > b.claim_date ? -1 : 0,
    );
  return buildInsuranceCard(claimRows as ClaimRowLite[]);
}

export const getStatsDrawerData = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    // Phase 7d (2026-05-24): when true, skip the mv_stats_drawer lookup and
    // run the live compute below. Set ONLY by mv/stats_drawer.ts:refreshAll
    // so the refresher avoids an infinite loop (MV reader → MV → ... ).
    // Public callers should leave this undefined; the shim runs the cached
    // path by default.
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, _bypassMv }) => {
    if (!_bypassMv) {
      // Phase 7d cached path: read the mv_stats_drawer row written hourly
      // by master.refreshFast. Falls through to live compute below when the
      // row is missing (cold-start window after deploy or after table wipe).
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_stats_drawer")
        .withIndex("by_account", (q) => q.eq("account", accountKey))
        .first();
      if (cached) {
        // Re-apply conflict dismissals at READ time so clicking "Resolve" clears
        // the card instantly. The cached MV payload is rebuilt only on
        // reservation mutations (not on a dismissal), so without this a resolved
        // conflict would linger until the next MV refresh.
        const dismissedNow = new Set(
          (await ctx.db.query("conflict_dismissals").collect()).map((d) => d.conflict_key),
        );
        // Rebuild the insurance/case card live so claim stage transitions
        // (advanceStage / revertStage / markDenied / creditToRevenue) surface
        // immediately. The cached payload freezes insurance.claims[].stage at the
        // hourly MV refresh, which made the drawer's "Advance" button appear to
        // do nothing. Mirrors the conflict-dismissal/scanner read-time overlays.
        const freshInsurance = await liveInsuranceCard(ctx, accountSlug);
        const applyDismissals = (p: unknown): unknown => {
          const pp = p as
            | { conflicts?: Array<{ conflict_key: string }>; insurance?: unknown }
            | null;
          if (!pp) return p;
          const base = pp as Record<string, unknown>;
          // Always overlay the freshly-computed insurance card.
          const withInsurance: Record<string, unknown> = { ...base, insurance: freshInsurance };
          if (!Array.isArray(pp.conflicts) || dismissedNow.size === 0) return withInsurance;
          return {
            ...withInsurance,
            conflicts: pp.conflicts.filter((c) => !dismissedNow.has(c.conflict_key)),
          };
        };
        // Scanner freshness (2026-07-12): served from the MV snapshot verbatim
        // (whatever the refresher stored). The previous live sync_state overlay
        // subscribed every dashboard tab to sync_state — a table the Hygglo
        // poller patches EVERY 15-min cycle — so this megaquery re-ran (and
        // re-pushed its payload) per open tab per poll. Live freshness now
        // comes from the tiny dedicated `getScannerFreshness` query below;
        // the HeaderBar pill + Scanner card subscribe to it directly.
        return applyDismissals(cached.payload);
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    // London-business "today" — used ONLY for ACTIVE-rental membership
    // (ongoing/upcoming), so the Active tab classifies a rental on the same
    // calendar day the strip/calendar do (which now also use London). The
    // UTC `today` above stays the day basis for REVENUE/earnings attribution so
    // money-day boundaries are not silently shifted.
    const activeToday = londonToday();
    const now = new Date();
    const activeTime = londonTime(now);

    // ── Week bounds ──────────────────────────────────────────────
    const dayOfWeek = now.getDay();
    const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const monDate = new Date(now);
    monDate.setDate(now.getDate() + diffToMon);
    const weekStart = monDate.toISOString().slice(0, 10);
    const sunDate = new Date(monDate);
    sunDate.setDate(monDate.getDate() + 6);
    const weekEnd = sunDate.toISOString().slice(0, 10);

    // ── Month bounds ─────────────────────────────────────────────
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const daysElapsed = now.getDate();
    const daysRemaining = daysInMonth - daysElapsed;
    const monthKey = monthStart.slice(0, 7);
    const weeklyFalloutMs = 7 * 86_400_000;
    // The obsolete-booking scan is intentionally weekly. It is operational
    // reporting, unlike the live rental cards; preserve the last complete
    // snapshot between weekly checks.
    const priorStats = _bypassMv
      ? await ctx.db
          .query("mv_stats_drawer")
          .withIndex("by_account", (q) => q.eq("account", accountSlug ?? "all"))
          .first()
      : null;
    const priorOperationalFallout = (priorStats?.payload as any)?.missed_revenue?.operational_losses;
    const falloutCheckedAt = priorOperationalFallout?.checked_at;
    // Only the annual operational-loss summary remains on a weekly cadence.
    // The monthly failed-verification card is read independently on every update.
    const reuseWeeklyFallout = priorOperationalFallout?.metric_version === 3 &&
      typeof falloutCheckedAt === "number" && now.getTime() - falloutCheckedAt < weeklyFalloutMs;

    // ── Next-30-day window for out-of-stock calc ─────────────────
    const next30 = new Date(now.getTime() + 30 * 86400000).toISOString().slice(0, 10);

    // ── COLLECT 1: live reservations plus the completed history this view uses ──
    // Most cancelled rows are obsolete copies from Hygglo history. They only
    // feed the weekly operational-loss card and the 30-day demand classifier;
    // reading all of them on every stats refresh was ~80% of this query's
    // reservation I/O. Read the live revenue states here. The weekly loss path
    // and computeMissedRevenue each read their own bounded obsolete/cancelled
    // indexes only when needed below.
    //
    // Active and revenue views do not need a rolling year of rich confirmed
    // reservation documents. Read only the four-month revenue/projection window
    // and use the date indexes for currently ongoing/upcoming rentals. The
    // pending-review card keeps its existing 365-day source window.
    const dashCutoff = (() => {
      const d = new Date();
      d.setDate(d.getDate() - 365);
      return d.toISOString().slice(0, 10);
    })();
    const currentYearStart = `${now.getFullYear()}-01-01`;
    const projectionStart = new Date(now.getFullYear(), now.getMonth() - 3, 1)
      .toISOString().slice(0, 10);
    const reservationsByStatusAndStartDate = (
      status: string,
      from: string,
      through?: string,
    ) => accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_start_date", (q) => {
          const range = q.eq("account_slug", accountSlug).eq("status", status).gte("start_date", from);
          return through === undefined ? range : range.lte("start_date", through);
        }).collect()
      : ctx.db.query("reservations").withIndex("by_status_start_date", (q) => {
          const range = q.eq("status", status).gte("start_date", from);
          return through === undefined ? range : range.lte("start_date", through);
        }).collect();
    const reservationsByStatusAndPickupDate = (
      status: string,
      from: string,
      through?: string,
    ) => accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_pickup_date", (q) => {
          const range = q.eq("account_slug", accountSlug).eq("status", status).gte("pickup_date", from);
          return through === undefined ? range : range.lte("pickup_date", through);
        }).collect()
      : ctx.db.query("reservations").withIndex("by_status_pickup_date", (q) => {
          const range = q.eq("status", status).gte("pickup_date", from);
          return through === undefined ? range : range.lte("pickup_date", through);
        }).collect();
    // Effective revenue dates are pickup_date ?? start_date. Read dated rows
    // from the pickup index and only use the start-date fallback range when
    // pickup_date is absent, so a reservation cannot be read through both paths.
    const reservationsByStatusAndEffectiveDate = async (
      status: string,
      from: string,
      through?: string,
    ) => {
      const [withPickupDate, withoutPickupDate] = await Promise.all([
        reservationsByStatusAndPickupDate(status, from, through),
        accountSlug
          ? ctx.db.query("reservations").withIndex("by_account_status_pickup_date", (q) => {
              const range = q.eq("account_slug", accountSlug).eq("status", status)
                .eq("pickup_date", undefined).gte("start_date", from);
              return through === undefined ? range : range.lte("start_date", through);
            }).collect()
          : ctx.db.query("reservations").withIndex("by_status_pickup_date", (q) => {
              const range = q.eq("status", status).eq("pickup_date", undefined).gte("start_date", from);
              return through === undefined ? range : range.lte("start_date", through);
            }).collect(),
      ]);
      return [...withPickupDate, ...withoutPickupDate];
    };

    // Read each confirmed/completed reservation through exactly one effective
    // date index: pickup_date when present, otherwise start_date. The confirmed
    // range extends forward and is also reused for active-rental candidates.
    const [
      confirmedDateWindow,
      completedDateWindow,
      pendingReviewRows,
      activeByEndDate,
      activeByReturnDate,
      websiteRevenueWindow,
      hyggloCancellationWindow,
      websiteUnreturned,
    ] = await Promise.all([
      reservationsByStatusAndEffectiveDate("confirmed", projectionStart),
      reservationsByStatusAndEffectiveDate("completed", projectionStart, monthEnd),
      ctx.db.query("reservations").withIndex("by_status_start_date", (q) =>
        q.eq("status", "pending_review").gte("start_date", dashCutoff),
      ).collect(),
      ctx.db.query("reservations").withIndex("by_status_end_date", (q) =>
        q.eq("status", "confirmed").gte("end_date", activeToday),
      ).collect(),
      ctx.db.query("reservations").withIndex("by_status_return_date", (q) =>
        q.eq("status", "confirmed").gte("return_date", activeToday),
      ).collect(),
      loadWebsiteMonthlyRows(ctx, projectionStart, monthEnd, accountSlug),
      loadHyggloCancellationMonthlyRows(ctx, projectionStart, monthEnd, accountSlug),
      loadUnreturnedWebsiteRentals(ctx, accountSlug),
    ]);
    // `isOngoing` uses displayReturnDate (return_date ?? end_date), while
    // `isUpcoming` uses displayPickupDate (pickup_date ?? start_date). These
    // unions cover the same live rows as the old 365-day scan, but only read
    // date-index candidates and retain its original start-date cutoff.
    // projectionStart is always earlier than activeToday. Reuse the forward
    // confirmed effective-date range; the start-date fallback contains only
    // rows without pickup_date, so these candidate sets do not overlap.
    const confirmedActiveByPickup = confirmedDateWindow.filter((row) =>
      row.pickup_date && row.pickup_date >= activeToday,
    );
    const confirmedActiveByStart = confirmedDateWindow.filter((row) =>
      !row.pickup_date && row.start_date && row.start_date >= activeToday,
    );
    const activeConfirmedById = new Map<string, (typeof confirmedDateWindow)[number]>();
    for (const row of [
      ...activeByEndDate,
      ...activeByReturnDate,
      ...confirmedActiveByPickup,
      ...confirmedActiveByStart,
    ]) {
      if (row.start_date && row.start_date >= dashCutoff) {
        activeConfirmedById.set(String(row._id), row);
      }
    }
    const activeConfirmedRows = [...activeConfirmedById.values()];
    const allResById = new Map<string, (typeof confirmedDateWindow)[number]>();
    for (const row of [
      ...confirmedDateWindow.filter((row) => {
        const date = row.pickup_date ?? row.start_date;
        return date !== undefined && date <= monthEnd;
      }),
      ...completedDateWindow,
      ...pendingReviewRows,
      ...activeConfirmedRows,
    ]) {
      allResById.set(String(row._id), row);
    }
    const allResRaw = [...allResById.values()]
      .sort((a, b) => (a.start_date ?? "").localeCompare(b.start_date ?? "") || a._creationTime - b._creationTime);
    // Account-scoped view for per-card numbers (active, earnings, monthly, etc.)
    let allRes = allResRaw;
    if (accountSlug) {
      allRes = allResRaw.filter((r) => r.account_slug === accountSlug);
    }
    const monthRevenueRows = mergeConfirmedHeadlineWindows([allRes, websiteRevenueWindow, hyggloCancellationWindow]);
    // The account page still needs a cross-account set for conflict detection,
    // and only active/pending rows can conflict. Reuse the same narrow indexed
    // candidate set rather than rescanning the 365-day reservation history.
    const allResCrossAccount = [...activeConfirmedRows, ...pendingReviewRows];

    // ── COLLECT 2: items ─────────────────────────────────────────
    let allItems = await ctx.db.query("items").collect();
    const nameByIdStr = new Map<string, string>();
    for (const _it of allItems) { const _nmc = (_it as { name_canonical?: string }).name_canonical; if (_nmc) nameByIdStr.set(String(_it._id), _nmc); }
    // Standard bundled accessories (SD/CF cards + camera/gimbal batteries) — hidden
    // from item lists + skipped in overbooking; we have as many as we have cameras.
    const stdAccIds = new Set(allItems.filter((x) => { const k = (x as { kind?: string }).kind ?? ""; return k === "storage_card" || k === "media" || (k === "power" && /batter/i.test((x as { name_canonical?: string }).name_canonical ?? "")); }).map((x) => String(x._id)));
    if (accountSlug) {
      // items are cross-account; no slug filter needed for inventory_worth
      // but keep full list for out-of-stock which is also cross-account
    }
    const activeItems = allItems.filter((i) => i.status === "active" && !i.is_marketing_only);

    // These display-only lookups are loaded later for the small set of rental
    // cards actually rendered. Collecting both entire tables here made every
    // stats refresh read hundreds of unrelated listing records.
    const bankByProduct = new Map<string, string>();


    // ── Listing info pool (2026-05-24) ──
    // Per-account opt-in via feature_flag `listing_info_pool:<slug>`.
    // When the flag is ON, display reads pool.display_name (which
    // includes bundle suffix like "+ 24-70mm GM"). When OFF, the
    // legacy listing_short_names path runs verbatim — see
    // mapRental.useHygglo below.
    const candidateSlugs = Array.from(new Set(
      allRes.map((r) => r.account_slug).filter((s): s is string => !!s)
    ));
    const poolEnabledAccounts = await infoPoolEnabledAccounts(ctx, candidateSlugs);
    const infoPoolByProduct = new Map<string, { display_name: string; needs_review: boolean; is_manually_overridden: boolean }>();
    /** components[] for double-booking + out-of-stock. Key
     *  `${slug}#${pid}` -> [{item_id, qty}]. Includes ONLY components with
     *  a resolved item_id (the equivalence guarantee). Excludes
     *  comparison_reference + standard_included so accessories never
     *  contribute to capacity conflicts. */
    const infoPoolComponentsByProduct = new Map<string, Array<{ item_id: string; qty: number }>>();
    if (poolEnabledAccounts.size > 0) {
      const poolRows = await ctx.db.query("listing_info_pool").collect();
      for (const pr of poolRows) {
        if (!poolEnabledAccounts.has(pr.account_slug)) continue;
        const mo = pr.manual_override;
        const sn = mo?.short_name ?? pr.short_name;
        const bs = mo?.bundle_summary !== undefined ? mo.bundle_summary : (pr.bundle_summary ?? null);
        const display = bs ? `${sn} ${bs}`.replace(/\s+/g, " ").trim() : sn;
        infoPoolByProduct.set(`${pr.account_slug}#${pr.product_id}`, {
          display_name: display,
          needs_review: pr.needs_review,
          is_manually_overridden: !!mo,
        });
        // Component map (equivalence semantics). Manual override component
        // list, if present, wins over the LLM derivation.
        const moComps = mo?.bundle_components;
        const comps: Array<{ item_id: string; qty: number }> = [];
        if (moComps && moComps.length > 0) {
          for (const c of moComps) comps.push({ item_id: String(c.item_id), qty: c.qty });
        } else {
          for (const c of pr.bundle_components) {
            if (!c.item_id) continue;
            if (c.source_kind === "comparison_reference") continue;
            if (c.source_kind === "standard_included") continue;
            comps.push({ item_id: String(c.item_id), qty: c.qty });
          }
        }
        if (comps.length > 0) {
          infoPoolComponentsByProduct.set(`${pr.account_slug}#${pr.product_id}`, comps);
        }
      }
    }

    // ── COLLECT 3: denial_records ────────────────────────────────
    let denialRows = await ctx.db.query("denial_records").collect();
    if (accountSlug) {
      // denial_records only have account_id; resolve via accounts if needed
      // (slug filter applied below per-card — keep full list here)
    }

    // ── COLLECT 4: owner_unavailability ─────────────────────────
    const unavailRows = await ctx.db.query("owner_unavailability").collect();

    // ── COLLECT 5: sync_state ─────────────────────────────────────
    // Fetch all three poller sources in parallel and pick max(lastRunAt) so
    // the scanner card reflects the most recent successful scan regardless
    // of which layer (primary Trigger.dev / backup poller / cron heartbeat)
    // ran last.
    const [primaryRow, backupRow, cronRow] = await Promise.all([
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_poller")).first(),
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_backup_poller")).first(),
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_cron")).first(),
    ]);
    const syncRow = primaryRow; // preserve legacy fields (lastRunSucceeded, rowsUpserted) from primary poller
    const scanCandidates: Array<{ source: string; lastRunAt: number }> = [
      primaryRow && { source: "hygglo_poller", lastRunAt: primaryRow.lastRunAt },
      backupRow && { source: "hygglo_backup_poller", lastRunAt: backupRow.lastRunAt },
      cronRow && { source: "hygglo_cron", lastRunAt: cronRow.lastRunAt },
    ].filter(Boolean) as Array<{ source: string; lastRunAt: number }>;
    const winningScan = scanCandidates.length > 0
      ? scanCandidates.reduce((a, b) => (a.lastRunAt >= b.lastRunAt ? a : b))
      : null;

    // ── COLLECT 6: insurance_claims — ONE full collect, reused twice ──
    // Serves BOTH the account-scoped insurance card and the cross-account
    // repair-hold map below (was two collects: indexed-scoped + full).
    // Equivalence: withIndex("by_account", eq(slug)) returns exactly the rows
    // where account_slug === slug, in _creationTime order within the account;
    // filtering the full collect (also _creationTime order) by the same
    // predicate yields the identical set in the identical relative order, and
    // claimRows is stably re-sorted by claim_date desc right after either way.
    const allClaimRows = await ctx.db.query("insurance_claims").collect();
    let claimRows = accountSlug
      ? allClaimRows.filter((c) => c.account_slug === accountSlug)
      : allClaimRows;
    claimRows = claimRows.slice().sort((a, b) => (a.claim_date < b.claim_date ? 1 : a.claim_date > b.claim_date ? -1 : 0));

    // Units currently OUT ON REPAIR per item. A case holds stock only while
    // the gear is physically away (claimHoldsStock: quote_received /
    // in_for_repair) — a merely-logged or settling case must not shrink
    // effective qty (that produced phantom overbooking alerts).
    // Cross-account (inventory is shared) so scan ALL claims.
    const repairByItem = new Map<string, number>();
    for (const c of allClaimRows) {
      if (!claimHoldsStock(c)) continue;
      for (const iid of ((c as { repair_item_ids?: string[] }).repair_item_ids ?? [])) {
        repairByItem.set(iid as string, (repairByItem.get(iid as string) ?? 0) + 1);
      }
    }

    // ── COLLECT 7: conflict_dismissals (owner-resolved alerts) ────
    const dismissedKeys = new Set<string>(
      (await ctx.db.query("conflict_dismissals").collect()).map((d) => d.conflict_key),
    );

    // ── COLLECT 8: hygglo_product_index — deterministic product_id→item_id ─
    // Bootstrapped from history (admin_bootstrap_pidindex). When present,
    // overrides the LLM resolver's per-position guess. Closes the keyword-
    // bleed hole where listings containing "(same sensor as a7s iii)" would
    // hallucinate a Sony A7 III line even though only Sony FX3 was rented.
    const productIndexRows = await ctx.db.query("hygglo_product_index").collect();
    const productIndex = new Map<string, string>();
    for (const row of productIndexRows) {
      productIndex.set(`${row.account_slug}:${row.product_id}`, String(row.item_id));
    }

    // ── COLLECT 9: listing_resolution_override — audit-authoritative per-listing
    // composition. Wins over the LLM resolver / pool / index in expandedIdsOf so
    // Active Rentals, out-of-stock + overbooking use the corrected items.
    const overrideRows = await ctx.db.query("listing_resolution_override").collect();
    const displayItems = new Map(allItems.map(i => [String(i._id), i]));
    const displayMappings = new Map(overrideRows.map(o => [`${o.account_slug}#${o.product_id}`, o]));
    const manualDisplayNames = new Map<string, string>();
    const overrideByProduct = new Map<string, Array<{ item_id: string; qty: number }>>();
    for (const o of overrideRows) {
      overrideByProduct.set(`${o.account_slug}#${o.product_id}`, o.components.map((c) => ({ item_id: String(c.item_id), qty: c.qty })));
    }

    /**
     * Structural sanity check for LLM-resolved item names — strips comparison
     * parentheticals, then looks for a model-identifier token of the canonical
     * name in the cleaned titles. Used as a per-position filter in
     * expandedIdsOf so spurious LLM picks driven by marketing copy don't enter
     * the conflict graph.
     *
     * Moved to convex/lib/reservations/itemResolution.ts (2026-08-22) so the
     * "Rented gear not tracked" banner applies the IDENTICAL check. Behaviour
     * is unchanged — this is the same code, imported rather than inlined.
     */

    // ────────────────────────────────────────────────────────────
    // Derived sets from reservations
    // ────────────────────────────────────────────────────────────

    // Confirmed (non-obsolete, non-cancelled) with dates
    const confirmedWithDates = allRes.filter(
      (r) =>
        r.status === "confirmed" &&
        !r.is_obsolete &&
        r.start_date !== undefined &&
        r.end_date !== undefined,
    );

    // Keep an overdue Website handover in this operational view without
    // broadening the separately indexed revenue or stock-conflict windows.
    type ResRow = typeof allRes[number];
    const dedupRes = <T extends ResRow>(arr: T[]): T[] => dedupByLogicalRental(arr);
    const activeCandidates = mergeConfirmedHeadlineWindows([confirmedWithDates, websiteUnreturned]);

    // "Paid" = live (not cancelled/declined/obsolete). Revenue candidate pool.
    const paidRes = allRes.filter(
      (r) => r.status !== "cancelled" && r.status !== "declined" && !r.is_obsolete,
    );

    // ── Logical-rental merge (DISPLAY/COUNT only) ───────────────────────────
    // Contiguous same-renter + same-item bookings collapse into ONE "large
    // rental": counted once and listed once, spanning the whole period with the
    // members' £ summed. Earnings/revenue rollups elsewhere stay on RAW rows so
    // totals never change — only the rental COUNT collapses.
    const { ongoingRows: ongoingGroupRows, upcomingRows: upcomingGroupRows } =
      groupActiveRentals(activeCandidates, activeToday, activeTime);

    // Monthly confirmed bookings (deduped) — confirmed status only, used for the
    // "still going" segments (done-via-date / active / upcoming).
    const monthConfirmedRentals = dedupRes(
      confirmedWithDates.filter((r) => {
        const d = effectiveDateStr(r);
        return d !== undefined && d >= monthStart && d <= monthEnd;
      }),
    );

    // Monthly booked rentals = everything non-cancelled (confirmed OR completed)
    // whose effective date falls in the month. v1 parity: a returned rental
    // still counts toward "Month Confirmed" revenue.
    //
    // SOURCE OF TRUTH: derived from `realisedMonthRevenue` in
    // lib/reservations/monthRevenue.ts. The same helper backs the lifetime
    // chart's current-month per-renter buckets, so the Month Confirmed tile
    // and the live-month bar cannot drift.
    const _currentMonthKey = monthStart.slice(0, 7);
    const bookedRevenue = realisedMonthRevenue(monthRevenueRows, _currentMonthKey, accountSlug);
    const monthBookedRentals = bookedRevenue.rentals.filter((r) => r.status !== "cancelled");

    // Revenue slices — net_to_owner_gbp, deduped per rental.
    //
    // Pass 16a (2026-05-26): the "Earnings Today" widget should reflect
    // money from rentals that have ACTUALLY been picked up that day, not
    // just rentals whose start_date happens to be today (which inflates
    // the number with bookings still sitting in REQUEST / APPROVED /
    // FUNDS_RESERVED / VERIFIED — pre-handover). Gating by order_step
    // brings the number in line with what Daniel sees as "earned cash":
    // gear is with the renter, the rental is realised.
    //
    // PICKED_UP_STEPS = post-handover steps. BOOKED_AFTER_VERIFIED is
    // included because Hygglo applies it the moment escrow lands AFTER
    // a verification handshake — at that point the rental is committed
    // and the handover follows immediately (same-day or next-morning).
    // DELIVERED is the explicit "renter has the gear" marker.
    const PICKED_UP_STEPS = new Set([
      "BOOKED_AFTER_VERIFIED",
      "DELIVERED",
      "RETURNED",
      "REVIEWED",
    ]);
    const isPickedUp = (r: { order_step?: string }): boolean =>
      typeof r.order_step === "string" && PICKED_UP_STEPS.has(r.order_step);
    const earnedPaid = dedupRes(
      paidRes.filter((r) => {
        const d = effectiveDateStr(r);
        if (d === undefined || d > today) return false;
        return isPickedUp(r as { order_step?: string });
      }),
    );
    const todayEarned = earnedPaid.filter((r) => effectiveDateStr(r) === today);
    const weekEarned = earnedPaid.filter((r) => {
      const d = effectiveDateStr(r) as string;
      return d >= weekStart && d <= weekEnd;
    });
    const monthEarned = earnedPaid.filter((r) => {
      const d = effectiveDateStr(r) as string;
      return d >= monthStart && d <= monthEnd;
    });

    // netOf imported from predicates.
    const todayTotal = todayEarned.reduce((s, r) => s + netOf(r), 0);
    const weekTotal = weekEarned.reduce((s, r) => s + netOf(r), 0);
    const monthTotal = monthEarned.reduce((s, r) => s + netOf(r), 0);

    // Per-account earnings breakdown (net)
    // Keep zero-activity configured accounts in the breakdown even though the
    // reservation preload intentionally omits their cancelled-only history.
    const accountSlugs = [...ACCOUNT_SLUGS];
    const byAccount = accountSlugs.map((slug) => {
      const todayAcc = todayEarned
        .filter((r) => r.account_slug === slug)
        .reduce((s, r) => s + netOf(r), 0);
      const weekAcc = weekEarned
        .filter((r) => r.account_slug === slug)
        .reduce((s, r) => s + netOf(r), 0);
      return { account_slug: slug, today: Math.round(todayAcc * 100) / 100, week: Math.round(weekAcc * 100) / 100 };
    });

    // Month projection (net)
    const avgDailyRate = daysElapsed > 0 ? monthTotal / daysElapsed : 0;
    // ── card: active ─────────────────────────────────────────────
    // V1 PARITY: count unique rentals; expose ongoing/upcoming/pending split
    // for segmented bar visualisation.
    //
    // "Pending" = renter has paid (escrow funds reserved) AND is currently in
    // the ID/document verification stage. order_step represents the renter's
    // NEXT-TO-DO step. So:
    //   order_step === REQUEST          → owner needs to accept (renter waiting)  — not pending
    //   order_step === APPROVED         → renter needs to accept owner's terms     — not pending
    //   order_step === FUNDS_RESERVED   → renter needs to pay (not paid yet)        — not pending
    //   order_step === VERIFIED         → renter is currently verifying (paid ✓)    ← PENDING
    //   order_step === BOOKED_AFTER_VERIFIED → verified, awaiting handover          — confirmed
    //   later steps → already booked / out / done
    const pendingRes = allRes.filter((r) => isPendingVerification(r as ResRow));
    const pendingUniq = dedupRes(pendingRes);
    const pendingCount = pendingUniq.length;
    const pendingValueGbp = pendingUniq.reduce((s, r) => s + netOf(r), 0);
    const activeTotal = ongoingGroupRows.length + upcomingGroupRows.length;
    // ── UNTRACKED ITEM DETECTION (LLM-resolved) ────────────────
    // A reservation is "untracked" when its LLM-resolved items list is empty
    // OR resolution hasn't run yet AND items[] is non-empty. This replaces
    // the previous fuzzy substring matcher which conflated A7 II / A7 III
    // (any model-number disambiguation). Resolution is owned by the action
    // `item_resolver:resolveReservation` (see convex/item_resolver.ts) which
    // calls Grok 4.3 with strict instructions to respect II/III/Mk2/Mk3 etc.
    type ExpandedItem = { item_id: string; item_name_canonical: string; qty: number; via_bundle?: string };
    type ResolvedItem = { item_id: string; item_name_canonical: string; confidence: number; qty?: number };
    type HyggloItemSlim = { name?: string; type?: string; product_id?: number; qty?: number };
    /**
     * Per-reservation item lookup used by conflict / untracked / sell-reco.
     *
     * Resolution priority (high → low):
     *   1. Per-position product_id → item_id from hygglo_product_index.
     *      This is the deterministic ground truth — Hygglo's product_id is
     *      a stable listing identifier, and the bootstrapped index covers
     *      every product_id whose history resolves unambiguously.
     *   2. Per-position resolved_items[i] from the LLM, IF its canonical
     *      name tokens actually appear in the listing title with comparison
     *      parentheticals stripped. Catches the marketing-copy bleed (e.g.
     *      "Sony FX 3 (same sensor as a7s iii)" must not pull in A7 III).
     *   3. Expanded_items[] (bundle-decomposed) — used only when no index
     *      coverage AND no positional resolved_items (e.g. v1 imports).
     */
    function expandedIdsOf(r: ResRow): Map<string, number> {
      const hItems = ((r as { hygglo_items?: HyggloItemSlim[] }).hygglo_items) ?? [];
      const resolved = ((r as { resolved_items?: ResolvedItem[] }).resolved_items) ?? [];
      const expanded = ((r as { expanded_items?: ExpandedItem[] }).expanded_items) ?? [];
      const accountSlug = (r as { account_slug?: string }).account_slug ?? "";

      // Path A: per-position resolution using hygglo_items[] when present.
      if (hItems.length > 0) {
        const out = new Map<string, number>();
        let allPositionsResolved = true;
        for (let i = 0; i < hItems.length; i++) {
          const h = hItems[i];
          if (h.type === "INSURANCE") continue;
          const q = typeof h.qty === "number" && h.qty > 0 ? h.qty : 1;
          // (A.0) Audit override — authoritative per-listing. Empty = marketing
          // (contributes nothing, but the position counts as resolved).
          if (typeof h.product_id === "number") {
            const ov = overrideByProduct.get(`${accountSlug}#${h.product_id}`);
            if (ov !== undefined) {
              for (const c of ov) out.set(c.item_id, (out.get(c.item_id) ?? 0) + c.qty * q);
              continue;
            }
          }
          // (A.5) Listing info pool components, gated by per-account flag.
          // When the pool has multiple resolved components for this
          // product_id, ALL contribute to capacity tally (×listing-qty).
          // Sanity guard: when hygglo_product_index also covers the
          // product_id, pool's primary_item_id must match it; otherwise
          // we skip pool and fall through to the legacy LLM path
          // (qty_drift_alerts entry would be the follow-up — out of scope
          // for the flag-flip Phase 3 commit).
          if (typeof h.product_id === "number") {
            const comps = infoPoolComponentsByProduct.get(`${accountSlug}#${h.product_id}`);
            if (comps && comps.length > 0) {
              const indexItemId = productIndex.get(`${accountSlug}:${h.product_id}`);
              const primary = comps[0]?.item_id;
              const sanityOk = !indexItemId || indexItemId === primary;
              if (sanityOk) {
                for (const c of comps) {
                  // Multiply by listing-level qty from the line.
                  out.set(c.item_id, (out.get(c.item_id) ?? 0) + c.qty * q);
                }
                continue;
              }
            }
          }
          // (1) product_id index.
          if (typeof h.product_id === "number") {
            const itemId = productIndex.get(`${accountSlug}:${h.product_id}`);
            if (itemId) {
              out.set(itemId, (out.get(itemId) ?? 0) + q);
              continue;
            }
          }
          // (2) LLM resolved_items[i] with structural sanity check.
          const ri = resolved[i];
          if (ri) {
            // Check the name against THIS listing position only. Passing all
            // hItems let a resolved_items[i] that is misaligned with the
            // hygglo_items[] positions (longer resolved[] on bundle rows) match
            // because its name appeared in SOME other listing — double-counting
            // that item (e.g. an FX3 counted once via its own listing and again
            // via a gimbal listing position). Position-scoped check fixes it.
            const inventoryName = nameByIdStr.get(String(ri.item_id));
            if (inventoryName && passesNameSanityCheck(inventoryName, [hItems[i]])) {
              const qty = ri.qty ?? q;
              out.set(String(ri.item_id), (out.get(String(ri.item_id)) ?? 0) + qty);
              continue;
            }
          }
          allPositionsResolved = false;
        }
        // If every position resolved via (1)/(2), trust this output.
        if (allPositionsResolved && out.size > 0) return out;
        // Partial coverage: also return what we have. The conflict path
        // tolerates missing items (they fall into the untracked bucket).
        return out;
      }

      // Path B: legacy fallback for rows without hygglo_items[] (v1 imports).
      // Trust expanded_items (bundle-decomposed) when present, else resolved.
      if (expanded.length > 0) {
        const m = new Map<string, number>();
        for (const x of expanded) m.set(x.item_id, (m.get(x.item_id) ?? 0) + x.qty);
        return m;
      }
      const m = new Map<string, number>();
      for (const x of resolved) m.set(x.item_id, (m.get(x.item_id) ?? 0) + (x.qty ?? 1));
      return m;
    }
    function resolvedIdsOf(r: ResRow): Set<string> {
      return new Set(expandedIdsOf(r).keys());
    }
    function isResolved(r: ResRow): boolean {
      return (r as { resolved_items?: ResolvedItem[] }).resolved_items !== undefined;
    }
    function isTracked(r: ResRow): boolean {
      const ids = resolvedIdsOf(r);
      if (ids.size === 0) return false;
      // ids must reference an active item we currently have.
      for (const id of ids) {
        if (activeItemIds.has(id)) return true;
      }
      return false;
    }
    const activeItemIds = new Set<string>(activeItems.map((i) => i._id as string));
    const pendingTracked: typeof pendingUniq = [];
    const pendingUntracked: typeof pendingUniq = [];
    const pendingUnresolved: typeof pendingUniq = []; // resolver hasn't run yet — count as tracked-by-default to avoid scaring the owner
    for (const r of pendingUniq) {
      if (!isResolved(r as ResRow)) pendingUnresolved.push(r);
      else if (isTracked(r as ResRow)) pendingTracked.push(r);
      else pendingUntracked.push(r);
    }
    // Pending that are unresolved are counted as tracked optimistically — the
    // resolver cron will reclassify them shortly. This keeps the headline
    // pending number stable until the LLM has caught up.
    pendingTracked.push(...pendingUnresolved);
    const untrackedPayload = {
      count: pendingUntracked.length,
      total_value_gbp: Math.round(pendingUntracked.reduce((s, r) => s + netOf(r), 0) * 100) / 100,
      reservations: pendingUntracked.slice(0, 10).map((r) => ({
        reservation_id: r.v1_rental_id ?? r.hygglo_order_id ?? r._id,
        renter_name: r.renter_name ?? null,
        account_slug: r.account_slug ?? "",
        start_date: r.start_date ?? null,
        end_date: r.end_date ?? null,
        items: (r.items ?? []).map((i) => i.item_name),
        net_gbp: r.net_to_owner_gbp ?? null,
      })),
    };

    // ── DOUBLE-BOOKING DETECTION ────────────────────────────────
    // For each active item with qty>=1, scan ongoing+upcoming+pending(tracked)
    // reservations covering the next 90 days. If overlapping reservations on
    // ANY day exceed qty, surface a conflict. The first overlapping date is
    // reported; the full conflicting reservation set is included.
    type ResWithItems = ResRow;
    const conflictHorizonDays = 90;
    const horizonEnd = new Date(Date.now() + conflictHorizonDays * 86400000).toISOString().slice(0, 10);

    // Cross-account active reservations for conflict detection. Includes ALL
    // accounts (not just the scoped one) so an A7 III booked by DB Cinema
    // and an A7 III booked by Leo on the same day surface as ONE conflict
    // on either dashboard page.
    const ongoingCross = (allResCrossAccount as ResRow[]).filter((r) => isOngoing(r as ResRow, activeToday));
    const upcomingCross = (allResCrossAccount as ResRow[]).filter((r) => isUpcoming(r as ResRow, activeToday));
    const pendingCross = (allResCrossAccount as ResRow[]).filter((r) => (r as { status?: string }).status === "pending_review" && (r as { order_step?: string }).order_step === "VERIFIED" && !(r as { is_obsolete?: boolean }).is_obsolete && !!r.start_date);
    const dedupCross = <T extends ResRow>(arr: T[]): T[] => dedupByLogicalRental(arr);
    const ongoingCrossUniq = dedupCross(ongoingCross);
    const upcomingCrossUniq = dedupCross(upcomingCross);
    const pendingCrossUniq = dedupCross(pendingCross);
    // Pending-tracked equivalent for cross-account (filter to those whose
    // resolved_items point at active inventory).
    const pendingCrossTracked = pendingCrossUniq.filter((r) => {
      const ids = expandedIdsOf(r as ResRow);
      for (const id of ids.keys()) if (activeItemIds.has(id)) return true;
      return false;
    });
    const activeForConflicts: ResWithItems[] = [
      ...ongoingCrossUniq,
      ...upcomingCrossUniq,
      ...pendingCrossTracked,
    ];
    // Resolve each reservation's item quantities once, then index by inventory
    // item. The previous item-first scan expanded every reservation for every
    // inventory row (including its legacy/name resolution path), which made
    // the all-account stats query exceed Convex's 1s query limit as data grew.
    const upcomingConflictSet = new Set(upcomingCrossUniq);
    const ongoingConflictSet = new Set(ongoingCrossUniq);
    type ConflictCandidate = {
      r: ResWithItems;
      kind: "ongoing" | "upcoming" | "pending";
      qty: number;
    };
    const conflictCandidatesByItem = new Map<string, ConflictCandidate[]>();
    const seenConflictIdsByItem = new Map<string, Set<string>>();
    for (const r of activeForConflicts) {
      if (!r.start_date || !r.end_date || (r.start_date as string) > horizonEnd) continue;
      const kind: ConflictCandidate["kind"] = upcomingConflictSet.has(r)
        ? "upcoming"
        : ongoingConflictSet.has(r)
          ? "ongoing"
          : "pending";
      for (const [itemId, qty] of expandedIdsOf(r as ResRow)) {
        if (qty < 1 || !activeItemIds.has(itemId)) continue;
        let seen = seenConflictIdsByItem.get(itemId);
        if (!seen) {
          seen = new Set<string>();
          seenConflictIdsByItem.set(itemId, seen);
        }
        if (seen.has(r._id)) continue;
        seen.add(r._id);
        const candidates = conflictCandidatesByItem.get(itemId) ?? [];
        candidates.push({ r, kind, qty });
        conflictCandidatesByItem.set(itemId, candidates);
      }
    }
    interface Conflict {
      conflict_key: string;
      item_id: string;
      item_canonical: string;
      item_image_url: string | null;
      /** "confirmed" = confirmed bookings alone oversell; "pending" = only
       *  oversells if a pending request is accepted. */
      severity: "confirmed" | "pending";
      /** EFFECTIVE capacity = owned_qty − in_repair (what the sweep compares against). */
      qty: number;
      /** Total units owned (items.qty) — shown so a shrunken effective qty is explicable. */
      owned_qty: number;
      /** Units held by repair cases (stage quote_received / in_for_repair). */
      in_repair: number;
      conflict_start: string;
      conflict_end: string;
      overlap_count: number;
      reservations: Array<{
        reservation_id: string;
        kind: "ongoing" | "upcoming" | "pending";
        renter_name: string | null;
        account_slug: string;
        start_date: string;
        end_date: string;
      }>;
    }
    const conflicts: Conflict[] = [];
    for (const item of activeItems) {
      if (item.qty < 1) continue;
      if (stdAccIds.has(String(item._id))) continue; // SD cards / batteries: bundled, not a constraint
      const itemIdStr = item._id as string;
      const matchingRes = conflictCandidatesByItem.get(itemIdStr) ?? [];
      // Effective capacity = owned qty minus units out on repair (open cases).
      const effQty = item.qty - (repairByItem.get(itemIdStr) ?? 0);
      // Concurrent qty SUM is what matters. A reservation holding 2× of the item
      // counts as 2 toward overlap.
      const sumQty = (rows: typeof matchingRes): number => extensionOccupancyQty(
        rows.map(({ r, qty }) => ({ renter_name: r.renter_name, qty })),
      );
      if (sumQty(matchingRes) <= effQty) continue;

      // Sweep dates within horizon, count concurrency per day.
      // `effStart` honours an evening-before pickup_date (gear out earlier);
      // `effEnd` honours a morning-after return_date (gear out later) plus
      // the overdue-grace extension for RETURNED/DELIVERED + confirmed rows.
      const todayIso = today;
      const effEnd = (r: ResRow): string =>
        effEndImpl(
          {
            end_date: r.end_date as string,
            return_date: (r as any).return_date as string | null | undefined,
            order_step: r.order_step as string | null | undefined,
            status: r.status as string | null | undefined,
          },
          todayIso,
        );
      const effStart = (r: ResRow): string =>
        effStartImpl({
          start_date: r.start_date as string,
          pickup_date: r.pickup_date as string | null | undefined,
        });
      // Time-aware occupancy: a same-day handover (one rental returns, the next
      // is picked up LATER the same day) is not a real overlap. Build datetime
      // strings "YYYY-MM-DDThh:mm" from the effective dates + chat-extracted
      // pickup_time / return_time. Missing times default to all-day (00:00
      // pickup, 23:59 return) so behaviour is unchanged where we lack the data —
      // only KNOWN times can shrink an overlap, never invent one.
      const startDT = (r: ResRow): string =>
        effStart(r) + "T" + (((r as any).pickup_time as string | undefined) || "00:00");
      const endDT = (r: ResRow): string => {
        const ed = effEnd(r);
        const rawEnd = (((r as any).return_date as string | undefined) ?? (r.end_date as string));
        // When overdue-grace pushed the end past the booked return we have no
        // time for the extra day(s) → treat as out all day.
        const tm = ed > rawEnd ? "23:59" : (((r as any).return_time as string | undefined) || "23:59");
        return ed + "T" + tm;
      };
      let worstStart = "";
      let worstInstant = "";
      let worstCount = 0;
      // Worst CONFIRMED-only concurrency (ongoing + upcoming; excludes pending).
      // Lets us tell a live oversell apart from one that only appears if a
      // pending request is accepted — pending bookings don't block the calendar.
      let worstConfirmedCount = 0;
      const scanFromDT = todayIso + "T00:00";
      const scanToDT = horizonEnd + "T23:59";
      // Concurrency only rises at a pickup instant, so it suffices to evaluate at
      // each member's start datetime (and the scan start). A unit is out over the
      // half-open window [startDT, endDT): a return at exactly t frees it.
      const instants = Array.from(
        new Set<string>(
          [scanFromDT, ...matchingRes.map((m) => startDT(m.r as ResRow))].filter(
            (x) => x >= scanFromDT && x <= scanToDT,
          ),
        ),
      ).sort();
      for (const t of instants) {
        const overlapping = matchingRes.filter(
          (m) => startDT(m.r as ResRow) <= t && endDT(m.r as ResRow) > t,
        );
        const qtySum = sumQty(overlapping);
        const confirmedSum = sumQty(overlapping.filter((m) => m.kind !== "pending"));
        if (qtySum > worstCount) {
          worstCount = qtySum;
          worstInstant = t;
          worstStart = t.slice(0, 10);
        }
        if (confirmedSum > worstConfirmedCount) worstConfirmedCount = confirmedSum;
      }
      if (worstCount > effQty && worstInstant) {
        // The exact set of reservations concurrent at the peak instant.
        const overlappingSet = matchingRes.filter(
          (m) => startDT(m.r as ResRow) <= worstInstant && endDT(m.r as ResRow) > worstInstant,
        );
        const earliestEnd = overlappingSet
          .map((m) => effEnd(m.r as ResRow))
          .sort()[0];
        // Stable conflict identity: item_id + sorted reservation IDs.
        // If any reservation set member changes, the key changes too — a
        // dismissal of the OLD shape does not suppress a NEW shape.
        const conflictReservationIds = overlappingSet
          .map(({ r }) => (r.v1_rental_id ?? r.hygglo_order_id ?? (r._id as string)))
          .sort();
        const conflictKey = (item._id as string) + "|" + conflictReservationIds.join(",");
        if (dismissedKeys.has(conflictKey)) continue;
        // Per-account view: only surface conflicts that involve at least one
        // reservation in the scoped account. On 'All' (accountSlug=null) every
        // conflict shows.
        if (accountSlug) {
          const involves = overlappingSet.some(({ r }) => r.account_slug === accountSlug);
          if (!involves) continue;
        }

        // Image: prefer the master-inventory item photo, else fall back to a
        // Hygglo product image from one of the overlapping reservations
        // (~40% of items have no image_url of their own).
        const resImage = (() => {
          for (const { r } of overlappingSet) {
            const hy = (r as any).hygglo_items as Array<{ image_url?: string }> | undefined;
            const hit = hy?.find((h) => h.image_url)?.image_url;
            if (hit) return hit;
            const pu = (r as any).photos_urls as string[] | null | undefined;
            if (pu && pu.length) return pu[0];
          }
          return null;
        })();
        const severity: "confirmed" | "pending" =
          worstConfirmedCount > effQty ? "confirmed" : "pending";

        conflicts.push({
          conflict_key: conflictKey,
          item_id: item._id as string,
          item_canonical: item.name_canonical,
          item_image_url: ((item as any).image_url as string | null) ?? resImage,
          severity,
          qty: effQty,
          owned_qty: item.qty,
          in_repair: repairByItem.get(itemIdStr) ?? 0,
          conflict_start: worstStart,
          conflict_end: earliestEnd,
          overlap_count: worstCount,
          reservations: overlappingSet.map(({ r, kind }) => ({
            reservation_id: (r.v1_rental_id ?? r.hygglo_order_id ?? r._id) as string,
            kind,
            renter_name: r.renter_name ?? null,
            account_slug: r.account_slug ?? "",
            start_date: r.start_date as string,
            end_date: r.end_date as string,
            // Each clashing booking's own listing photo (Hygglo product image)
            // so the owner can eyeball which two rentals collide.
            image_url: (() => {
              const hy = (r as { hygglo_items?: Array<{ image_url?: string }> }).hygglo_items;
              const hit = hy?.find((h) => h.image_url)?.image_url;
              if (hit) return hit;
              const pu = (r as { photos_urls?: string[] | null }).photos_urls;
              return pu && pu.length ? pu[0] : null;
            })(),
          })),
        });
      }
    }
    // Sort conflicts: earliest start first (most urgent at top)
    conflicts.sort((a, b) =>
      a.severity !== b.severity
        ? a.severity === "confirmed" ? -1 : 1
        : a.conflict_start.localeCompare(b.conflict_start),
    );

    // Update pending count to exclude untracked rows so the headline number
    // reflects actionable pending verifications only.
    const pendingTrackedCount = pendingTracked.length;
    const pendingTrackedValue = pendingTracked.reduce((s, r) => s + netOf(r), 0);

    // Sub-count: pending verifications whose start_date falls in the NEXT
    // calendar month (UTC, matching the YYYY-MM-DD slicing used elsewhere
    // in this query). Pure additive — does not affect pendingTrackedCount.
    const nextMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const monthAfterStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString().slice(0, 10);
    const pendingNextMonthCount = pendingTracked.filter(
      (r) => !!r.start_date && r.start_date >= nextMonthStart && r.start_date < monthAfterStart,
    ).length;

    const daysBetween = (a: string, b: string): number => {
      const ms = Date.parse(b) - Date.parse(a);
      return Math.max(1, Math.round(ms / 86400000) + 1);
    };

    // Inventory image lookup for the multi-tile item row in Active Rentals.
    // Match strictly via resolved_items[].item_id — no fuzzy substring matching.
    // Phase 11.2: historical hygglo_items[].image_url=null rows are now patched
    // by the backfill_hygglo_images mutation, so no name-based fallback needed.
    const itemImageById = new Map<string, { name: string; image_url: string | null }>();
    for (const it of activeItems) {
      itemImageById.set(it._id as string, {
        name: it.name_canonical,
        image_url: (it as { image_url?: string }).image_url ?? null,
      });
    }
    // Phase 9 / FIX-DESIGN §4.5: build the shared-image blacklist once for
    // the whole query so the resolver can guard the items_table fallback
    // against globally-aliased URLs (Pass-1 root cause).
    const sharedBlacklist = buildSharedImageBlacklist(
      allItems.map((it) => ({ image_url: (it as { image_url?: string | null }).image_url ?? null })),
    );
    const buildItemTiles = (r: ResRow): ItemTile[] => {
      // Map a source item → hygglo product_id (for the priority-0 bank) using
      // the row's raw hygglo_items, matched by normalised canonical name.
      const hyggloItems = ((r as { hygglo_items?: Array<{ name?: string; product_id?: number }> }).hygglo_items) ?? [];
      const productIdForItem = (item: { item_name_canonical: string }): number | null => {
        const target = normaliseItemName(item.item_name_canonical);
        if (!target) return null;
        const hit = hyggloItems.find((h) => normaliseItemName(h?.name ?? "") === target);
        return hit?.product_id ?? null;
      };
      return buildItemTilesShared({
        reservation: r as Parameters<typeof buildItemTilesShared>[0]["reservation"],
        itemImageById,
        sharedBlacklist,
        bankByProduct,
        productIdForItem,
      });
    };

    const mapRental = (r: ResRow, kind: "ongoing" | "upcoming" | "pending") => {
      // PASS-9 (2026-05-15): raw Hygglo per-rental items[] are AUTHORITATIVE.
      // The poller writes detail.items[] verbatim into r.hygglo_items. We use
      // that directly — never cross-match against the global items table —
      // to fix Michelle's Atomos showing a GM 24-70 Bundle image.
      const hyggloItemsRaw = (r as any).hygglo_items as
        | Array<{
            name: string;
            image_url: string | null;
            type: string;
            qty?: number;
            product_id?: number;
          }>
        | undefined;
      const websiteKit = websiteActiveKit(r);
      const handover = reservationOuterHandover(r);
      const websiteHandover = { ...handover, website_handover_attention: websiteHandoverAttention(r, handover, activeToday, activeTime) };
      const useHygglo = !websiteKit && Array.isArray(hyggloItemsRaw) && hyggloItemsRaw.length > 0;
      if (useHygglo) {
        // INSURANCE already filtered at poll time but defensive-filter here too.
        const hItems = hyggloItemsRaw!.filter(
          (h) => h?.name && h.type !== "INSURANCE",
        );
        type HygTile = {
          image_url: string;
          name: string;
          names_in_group: string[];
          qty: number;
        };
        // Per-row image hints (positionally aligned with items[] at poll time).
        // Used ONLY as a within-row name fallback when bank + hygglo image_url
        // are missing or stale — safe because the map is built from this row
        // alone (no cross-rental aliasing risk that Phase 12.3 was rolling back).
        const hintByName = new Map<string, string>();
        const imageHintsRaw = ((r as any).image_hints ?? []) as Array<{
          item_name?: string;
          image_url?: string;
        }>;
        for (const hint of imageHintsRaw) {
          if (hint?.item_name && hint.image_url) {
            hintByName.set(hint.item_name, hint.image_url);
          }
        }
        const tilesByImage = new Map<string, HygTile>();
        const tileOrderH: string[] = [];
        const noImage: string[] = [];
        // Per-item resolved images IN ORDER — feeds pickRepresentativeItem so
        // master_image_url + its name come from the SAME item (Phase 5.3).
        const repItems: Array<{ name: string; imageUrl: string | null; productId: number | null }> = [];
        for (const h of hItems) {
          const q = typeof h.qty === "number" && h.qty > 0 ? h.qty : 1;
          // Resolution order:
          //   1. listing_images bank (account_slug, product_id) — trusted.
          //   2. hygglo_items[i].image_url — per-row poller snapshot.
          //   3. image_hints[] by exact item_name — same-row fallback only.
          //   4. null → noImage[] pill.
          // The image_hints lookup was added back 2026-05-21 (image-hints
          // table held real Hygglo URLs that hygglo_items had lost — some
          // rows even contained the "https://example.com/test.jpg" seed value).
          // Phase 12.3's removal-of-name-fallback was a cross-rental concern;
          // a same-row name match cannot mis-attribute another rental's image.
          const bankUrl = h.product_id
            ? bankByProduct.get(`${r.account_slug}#${h.product_id}`)
            : undefined;
          const hyggloUrl =
            h.image_url && !h.image_url.includes("example.com")
              ? h.image_url
              : undefined;
          const hintUrl = hintByName.get(h.name);
          const url: string | null = bankUrl ?? hyggloUrl ?? hintUrl ?? null;
          repItems.push({ name: h.name, imageUrl: url, productId: h.product_id ?? null });
          if (url) {
            const ex = tilesByImage.get(url);
            if (ex) {
              ex.qty += q;
              ex.names_in_group.push(h.name);
              if (h.name.length < ex.name.length) ex.name = h.name;
            } else {
              tilesByImage.set(url, {
                image_url: url,
                name: h.name,
                names_in_group: [h.name],
                qty: q,
              });
              tileOrderH.push(url);
            }
          } else {
            noImage.push(h.name);
          }
        }
        const item_image_tiles_h = tileOrderH.map(
          (u) => tilesByImage.get(u) as HygTile,
        );
        // Representative item: first item (in order) with a real image; name +
        // image come from the SAME item so they always agree (Phase 5.3).
        // Treat a null per-item url as a placeholder; fall back to items[0].
        const repH = pickRepresentativeItem(repItems, (it) =>
          it.imageUrl
            ? { url: it.imageUrl, source: "hint_exact", confidence: 1 }
            : { url: null, source: "placeholder", confidence: 0 },
        );
        const master_image_url_h = repH.imageUrl ?? item_image_tiles_h[0]?.image_url ?? null;
        const item_names_summary_h = hItems
          .map((i) => (i.qty && i.qty > 1 ? `${i.name} \u00d7${i.qty}` : i.name))
          .join(", ");

        // Override-resolved component list — actual kit contents (the 70-200 /
        // tripods / mic etc. live in the override), not just the listing titles.
        const _ru = expandedIdsOf(r as ResRow);
        const _rn: string[] = [];
        for (const [idStr, qty] of _ru) { if (stdAccIds.has(idStr)) continue; const nm = nameByIdStr.get(idStr); if (nm) _rn.push(qty > 1 ? shortItemName(nm) + " ×" + qty : shortItemName(nm)); }
        const item_names_resolved = _rn.length > 0 ? _rn.join(", ") : item_names_summary_h;

        return {
          reservation_id: r.v1_rental_id ?? r.hygglo_order_id ?? r._id,
          // Keep the internal document ID separately from the display-facing
          // Hygglo/V1 ID. CalendarGantt keys its rows by this ID, so the Active
          // Rentals click-through can focus the exact source booking.
          calendar_reservation_id: r._id,
          renter_name: r.renter_name ?? null,
          account_slug: r.account_slug ?? "",
          start_date: r.start_date ?? null,
          end_date: r.end_date ?? null,
          ...websiteHandover,
          items: hItems.map((i) => i.name),
          photo_url: master_image_url_h,
          master_image_url: master_image_url_h,
          item_names_summary: item_names_resolved.length > 0 ? item_names_resolved : "(no item)",
          item_image_tiles: item_image_tiles_h,
          extra_text_items: noImage,
          duration_days:
            r.duration_days ??
            (r.start_date && r.end_date
              ? daysBetween(r.start_date as string, r.end_date as string)
              : null),
          net_gbp: r.net_to_owner_gbp ?? null,
          order_step: r.order_step ?? null,
          site_verification: r.account_slug === "dbcinema_web" && r.site_verification ? { approved: r.site_verification.approved, documentsApproved: r.site_verification.documentsApproved, status: r.site_verification.status } : null,
          site_stock_review: r.account_slug === "dbcinema_web" && r.site_stock_review === true,
          item_tiles: item_image_tiles_h.map((t) => {
            // 2026-05-23: prefer cached short_name (derived from Hygglo
            // SEO blob via DeepSeek). Fall back to raw name when no
            // cache row exists yet. We resolve the product_id by walking
            // hItems and matching on name+image_url - cheap (<=10 items
            // per rental). Tooltip / hover gets the raw t.name via
            // raw_name field below.
            let pid: number | undefined;
            for (const hi of hItems) {
              if (hi?.product_id != null && hi.name === t.name) {
                pid = hi.product_id;
                break;
              }
            }
            // 2026-05-24: pool override takes precedence when the per-
            // account flag is ON. Otherwise the legacy listing_short_names
            // lookup runs verbatim (preserves pre-pool display behaviour).
            const pool = pid != null
              ? infoPoolByProduct.get(`${r.account_slug}#${pid}`)
              : undefined;
            const displayName = pool?.is_manually_overridden ? pool.display_name : pid != null
              ? listingDisplayName(t.name, displayMappings.get(`${r.account_slug}#${pid}`), displayItems, manualDisplayNames.get(`${r.account_slug}#${pid}`))
              : shortListingTitle(t.name);
            return {
              name: displayName,
              raw_name: t.name,
              qty: t.qty,
              image_url: t.image_url,
              info_pool_badge: pool
                ? (pool.is_manually_overridden ? "manual" : (pool.needs_review ? "needs_review" : "llm"))
                : null,
              product_id: pid ?? null,
            };
          }),
          kind,
          is_ongoing: kind === "ongoing",
        };
      }
      // ── Fallback path: no hygglo_items[] ──
      // Phase 12.3: REMOVED the items.image_url cross-match block (Pass-8/9
      // root cause — global-aliased URLs leaked into dashboard tiles, e.g.
      // Michelle's Atomos pulling a GM 24-70 Bundle image). The product_id
      // bank populated by the poller is the new source of truth. Rentals
      // without hygglo_items[] (legacy v1 imports) emit no tiles — names
      // go into the text-pill fallback (extra_text_items) and the bank
      // fills in over time as the poller re-touches them.
      const isInsurance = (n: string) =>
        /insurance/i.test(n) || /\binsur\b/i.test(n);
      const fallbackNames = (r.items ?? [])
        .map((i) => i.item_name)
        .filter((n) => n && !isInsurance(n));
      const itemNamesSummary = fallbackNames.length > 0
        ? fallbackNames.join(", ")
        : "(no item)";

      return {
        reservation_id: r.v1_rental_id ?? r.hygglo_order_id ?? r._id,
        calendar_reservation_id: r._id,
        renter_name: r.renter_name ?? null,
        account_slug: r.account_slug ?? "",
        start_date: r.start_date ?? null,
        end_date: r.end_date ?? null,
        ...websiteHandover,
        items: (r.items ?? []).map((i) => i.item_name),
        photo_url: null,
        master_image_url: null,
        item_names_summary: itemNamesSummary,
        item_image_tiles: [] as Array<{ image_url: string; name: string; names_in_group: string[]; qty: number }>,
        extra_text_items: fallbackNames,
        duration_days:
          r.duration_days ??
          (r.start_date && r.end_date ? daysBetween(r.start_date as string, r.end_date as string) : null),
        net_gbp: r.net_to_owner_gbp ?? null,
        order_step: r.order_step ?? null,
          site_verification: r.account_slug === "dbcinema_web" && r.site_verification ? { approved: r.site_verification.approved, documentsApproved: r.site_verification.documentsApproved, status: r.site_verification.status } : null,
        site_stock_review: r.account_slug === "dbcinema_web" && r.site_stock_review === true,
        item_tiles: [] as Array<{ name: string; qty: number; image_url: string | null }>,
        ...(websiteKit ?? {}),
        kind,
        is_ongoing: kind === "ongoing",
      };
    };

    // Active widget LIST = ongoing + upcoming + pending-verification (restored
    // 2026-06-02). Pending rows render as kind="pending" cards in the drawer.
    // NOTE: activeTotal (headline count) stays ongoing+upcoming ONLY — pending
    // is shown in the list but is still surfaced separately via
    // active.pending_count / pending_value_gbp (computation untouched).
    //
    // Dedupe guard: a confirmed row can transiently sit at order_step==="VERIFIED",
    // which satisfies BOTH isUpcoming/isOngoing (status==="confirmed") AND
    // isPendingVerification (order_step==="VERIFIED"). Genuine pending rows live
    // at status="pending_review" and are disjoint, but we filter pendingTracked
    // by dedupKey against the already-listed ongoing/upcoming to prevent a
    // double-render in that transient overlap window.
    const listedKeys = new Set(dedupRes(activeCandidates.filter(r => activeRentalKind(r, activeToday, activeTime)))
      .map(row => dedupKey(row)));
    const pendingForList = pendingTracked.filter(
      (r) => !listedKeys.has(dedupKey(r as ResRow)),
    );
    const displayProductKeys = new Map<string, { account: string; productId: number }>();
    for (const rental of [...ongoingGroupRows, ...upcomingGroupRows, ...pendingForList]) {
      const account = rental.account_slug;
      if (!account) continue;
      for (const item of (rental as ResRow & { hygglo_items?: Array<{ product_id?: number }> }).hygglo_items ?? []) {
        if (!Number.isSafeInteger(item.product_id)) continue;
        const productId = item.product_id as number;
        displayProductKeys.set(`${account}#${productId}`, { account, productId });
      }
    }
    await Promise.all([...displayProductKeys.values()].map(async ({ account, productId }) => {
      const [images, shortNames] = await Promise.all([
        ctx.db.query("listing_images").withIndex("by_account_product", (q) =>
          q.eq("account_slug", account).eq("product_id", productId),
        ).collect(),
        ctx.db.query("listing_short_names").withIndex("by_account_product", (q) =>
          q.eq("account_slug", account).eq("product_id", productId),
        ).collect(),
      ]);
      // Preserve collect-order overwrite behavior if legacy duplicate rows exist.
      for (const image of images) bankByProduct.set(`${account}#${productId}`, image.image_url);
      for (const name of shortNames) {
        if (name.derivation_method === "manual") {
          manualDisplayNames.set(`${account}#${productId}`, name.short_name);
        }
      }
    }));
    const activeRentals = [
      ...ongoingGroupRows.map((r) => mapRental(r, "ongoing")),
      ...upcomingGroupRows.map((r) => mapRental(r, "upcoming")),
      ...pendingForList.map((r) => mapRental(r, "pending")),
    ]
      .sort((a, b) => {
        const ad = a.start_date ?? "";
        const bd = b.start_date ?? "";
        if (ad !== bd) return ad.localeCompare(bd);
        return (a.pickup_time ?? "99:99").localeCompare(b.pickup_time ?? "99:99");
      })
      .slice(0, ACTIVE_RENTAL_DRAWER_LIMIT);

    // ── card: earnings ───────────────────────────────────────────
    const earnings = {
      today: Math.round(todayTotal * 100) / 100,
      week: Math.round(weekTotal * 100) / 100,
      by_account: byAccount,
    };

    const monthBookedRevenue = bookedRevenue.netGbp;

    // ── card: monthly ────────────────────────────────────────────
    // Target is now INDEPENDENT of this month's bookings — it is what a normal
    // month looks like, from the trailing completed months. It used to be set
    // to `projected`, which made pct_of_target read exactly 100% forever and
    // made Expected Monthly a duplicate of Month Confirmed at the start of
    // every month. See convex/lib/month_projection.ts for the full write-up.
    const projectionInputs = rentalMonthProjectionInputs(monthRevenueRows, today, accountSlug);
    const monthlyBaseline = projectionInputs.baseline;
    const monthProjection = projectCurrentMonth(projectionInputs);
    // Expected Monthly shows failures that occurred this month, regardless of
    // the rental's scheduled date. `obsolete_at` is written at the Hygglo
    // transition; the legacy fallbacks keep imported rows auditable.
    const falloutAt = (r: { obsolete_at?: number; v1_updated_at?: number; _creationTime: number }) =>
      r.obsolete_at ?? r.v1_updated_at ?? r._creationTime;
    let allObsoleteRes: ResRow[] = [];
    if (!reuseWeeklyFallout) {
      // Obsolete cancellations are intentionally not part of the frequent live
      // reservation reads above. Pull both indexed date ranges only when the
      // weekly operational-loss snapshot expires. The older indexed complement
      // includes undated legacy rows (undefined sorts before strings), so old
      // bookings that failed later remain represented.
      const recentObsoleteRes = await (accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_obsolete_start", (q) =>
            q.eq("account_slug", accountSlug).eq("is_obsolete", true).gte("start_date", dashCutoff))
        : ctx.db.query("reservations").withIndex("by_is_obsolete_start_date", (q) =>
            q.eq("is_obsolete", true).gte("start_date", dashCutoff)))
        .collect();
      const olderObsoleteRes = await (accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_obsolete_start", (q) =>
            q.eq("account_slug", accountSlug).eq("is_obsolete", true).lt("start_date", dashCutoff))
        : ctx.db.query("reservations").withIndex("by_is_obsolete_start_date", (q) =>
            q.eq("is_obsolete", true).lt("start_date", dashCutoff)))
        .collect();
      allObsoleteRes = [...recentObsoleteRes, ...olderObsoleteRes];
      if (accountSlug) allObsoleteRes = allObsoleteRes.filter((r) => r.account_slug === accountSlug);
    }
    const monthlyLosses = await loadMonthlyVerificationLosses(ctx, monthKey, accountSlug);
    const platformFallout = reuseWeeklyFallout
      ? priorOperationalFallout
      : countPlatformFallout(
          dedupRes(allObsoleteRes.filter((r) => falloutAt(r) >= now.getTime() - 365 * 86_400_000)),
        );
    const checkedAt = reuseWeeklyFallout ? falloutCheckedAt : now.getTime();
    const monthly = {
      month: monthKey,
      current_earnings: Math.round(monthTotal * 100) / 100,
      confirmed_revenue: Math.round(monthBookedRevenue * 100) / 100,
      projected: monthProjection.projected,
      target_gbp: monthProjection.target,
      // Uncapped: a strong month should be allowed to read >100%. The UI clamps
      // the progress BAR, not this number.
      pct_of_target: pctOfTarget(monthBookedRevenue, monthProjection.target),
      projection_basis: monthProjection.basis,
      baseline_gbp: monthlyBaseline,
      days_remaining: daysRemaining,
      days_in_month: daysInMonth,
      days_elapsed: daysElapsed,
      avg_daily_rate: Math.round(avgDailyRate * 100) / 100,
      committed_gbp: monthProjection.committed,
      expected_additional_gbp: Math.max(0, monthProjection.projected - monthBookedRevenue),
      completed_days: projectionInputs.daysElapsed,
      booked_by_account: Object.fromEntries(ACCOUNT_SLUGS.map((slug) => [slug,
        realisedMonthRevenue(monthRevenueRows, monthKey, slug).netGbp])),
      missed: monthlyLosses,
    };

    // ── card: confirmed ──────────────────────────────────────────
    // Split this-month booked rentals into done / active / upcoming for the v1
    // 4-segment breakdown bar. A "completed" status row counts as done even if
    // end_date is in the future (unlikely but possible).
    // Month Confirmed split into done / active / upcoming. Composed from the
    // canonical isConfirmedWithDates/isUpcoming predicates so the count moves
    // in lockstep with the Active Rentals card when semantics shift. "active"
    // here is stricter than isOngoing — Month Confirmed only highlights
    // strictly current rentals (end >= today), whereas isOngoing also keeps
    // overdue/never-returned rows visible.
    //
    // 2026-09-02: that last clause is ASPIRATIONAL, not true. isOngoing also
    // requires `end >= today`, so an overdue rental — gear physically still
    // with the renter — is counted as neither ongoing nor done. On 2026-09-02
    // Active Rentals read "0 ongoing" while the Return Hub listed four rentals
    // overdue since 22–31 Aug.
    //
    // Do NOT "fix" this by relaxing isOngoing to trust order_step: historical
    // rows sit at status="confirmed" + order_step="RETURNED" forever, because
    // completeStaleConfirmedCron deliberately refuses to auto-complete those
    // steps. Relaxing the predicate that way was tried and yielded 182 ongoing
    // rentals instead of 4. The authoritative "gear is out" signal is the
    // `hygglo_current_order_presence` table, which reservations.getDueReturns
    // uses via isInCurrentOrderPresence() — a DB read, so it cannot live in
    // these pure predicates. Any real fix belongs in the active card here,
    // reading that table, not in predicates.ts.
    const monthDone = monthBookedRentals.filter(
      (r) => r.status === "completed" || (r.end_date as string) < today,
    );
    const monthActive = monthBookedRentals.filter(
      (r) =>
        isConfirmedWithDates(r as ResRow) &&
        (r.start_date as string) <= today &&
        (r.end_date as string) >= today,
    );
    const monthUpcoming = monthBookedRentals.filter((r) =>
      isUpcoming(r as ResRow, today),
    );
    const monthPending = dedupRes(
      pendingRes.filter((r) => {
        const d = effectiveDateStr(r);
        return d !== undefined && d >= monthStart && d <= monthEnd;
      }),
    );
    const monthPendingValue = monthPending.reduce((s, r) => s + netOf(r), 0);
    // Daily buckets keyed by YYYY-MM-DD for the current month. Used by the
    // ConfirmedDrawer chart. Each rental contributes to exactly one bucket
    // based on effectiveDateStr (pickup_date ?? start_date); revenue is netOf.
    const lastDay = parseInt(monthEnd.slice(8, 10), 10);
    type DailyBucket = { date: string; day: number; done: number; active: number; upcoming: number; pending: number; revenue: number };
    const daily: DailyBucket[] = [];
    const yyyymm = monthStart.slice(0, 8);
    for (let d = 1; d <= lastDay; d++) {
      const dateStr = yyyymm + String(d).padStart(2, "0");
      daily.push({ date: dateStr, day: d, done: 0, active: 0, upcoming: 0, pending: 0, revenue: 0 });
    }
    const idxOf = (dateStr: string | undefined): number => {
      if (!dateStr || dateStr < monthStart || dateStr > monthEnd) return -1;
      return parseInt(dateStr.slice(8, 10), 10) - 1;
    };
    const bumpBucket = (r: ResRow, key: "done" | "active" | "upcoming" | "pending") => {
      const i = idxOf(effectiveDateStr(r));
      if (i < 0) return;
      daily[i][key] += 1;
      if (!r.site_rental_revenue) daily[i].revenue += netOf(r);
    };
    for (const r of monthDone) bumpBucket(r as ResRow, "done");
    for (const r of monthActive) bumpBucket(r as ResRow, "active");
    for (const r of monthUpcoming) bumpBucket(r as ResRow, "upcoming");
    for (const r of monthPending) bumpBucket(r as ResRow, "pending");
    for (const r of bookedRevenue.rentals) {
      if (!r.site_rental_revenue) continue;
      const i = idxOf(revenueDate(r));
      if (i >= 0) daily[i].revenue += netOf(r);
    }
    for (const b of daily) b.revenue = Math.round(b.revenue * 100) / 100;

    const todayDay = parseInt(today.slice(8, 10), 10);

    // Claims credited to this month contribute once to the confirmed income
    // total; claims_value_gbp remains available as a separate breakdown.
    const currentMonth = monthStart.slice(0, 7); // "YYYY-MM"
    let claims_count = 0;
    let claims_value_gbp = 0;
    for (const c of claimRows) {
      const credited = (c as any).credited_to_month as string | undefined;
      const payout = claimRevenuePayout(c);
      if (credited === currentMonth && payout > 0) {
        claims_count += 1;
        claims_value_gbp += payout;
      }
    }
    claims_value_gbp = Math.round(claims_value_gbp * 100) / 100;
    monthly.confirmed_revenue = Math.round((monthly.confirmed_revenue + claims_value_gbp) * 100) / 100;
    monthly.current_earnings = Math.round((monthly.current_earnings + claims_value_gbp) * 100) / 100;
    monthly.pct_of_target = pctOfTarget(monthly.confirmed_revenue, monthProjection.target);
    monthly.expected_additional_gbp = Math.max(0, monthProjection.projected - monthly.confirmed_revenue);
    monthly.avg_daily_rate = daysElapsed > 0
      ? Math.round((monthly.current_earnings / daysElapsed) * 100) / 100
      : 0;

    // INVARIANT: per-slug sum from realisedMonthRevenue must equal the
    // all-accounts confirmed_revenue (monthBookedRevenue) computed above —
    // single source of truth in convex/lib/reservations/monthRevenue.ts.
    // If this warns, a code change reintroduced a predicate fork — fix it
    // in monthRevenue.ts, not by patching here. monthBookedRevenue is
    // already derived from realisedMonthRevenue (commit cc38126), so the
    // per-slug comparison is the meaningful guard.
    {
      const perSlugSum = ACCOUNT_SLUGS.reduce(
        (s, slug) =>
          s + realisedMonthRevenue(monthRevenueRows, currentMonth, slug).netGbp,
        0,
      );
      const totalAll = realisedMonthRevenue(
        monthRevenueRows,
        currentMonth,
        null,
      ).netGbp;
      // When accountSlug is set, `allRes` is already pre-filtered to one slug,
      // so per-slug sum collapses to a single non-zero term and the all-accounts
      // call returns the same number — invariant still holds. When accountSlug
      // is null we get the full fan-out.
      const deltaPerSlug = totalAll - perSlugSum;
      if (Math.abs(deltaPerSlug) > 0.01) {
        console.warn(
          "[INVARIANT] month-revenue drift",
          {
            currentMonth,
            accountSlug,
            totalAll,
            perSlugSum,
            monthBookedRevenue,
            delta_to_per_slug: deltaPerSlug,
            delta_to_inline: totalAll - monthBookedRevenue,
            known_slugs: ACCOUNT_SLUGS,
          },
        );
      }
    }

    const confirmed = {
      month_count: monthBookedRentals.length,
      month_revenue: Math.round((monthBookedRevenue + claims_value_gbp) * 100) / 100,
      done_count: monthDone.length,
      active_count: monthActive.length,
      upcoming_count: monthUpcoming.length,
      pending_count: monthPending.length,
      pending_value_gbp: Math.round(monthPendingValue * 100) / 100,
      claims_count,
      claims_value_gbp,
      total_rentals: monthDone.length + monthActive.length + monthUpcoming.length + monthPending.length,
      today_day: today >= monthStart && today <= monthEnd ? todayDay : null,
      month_label: monthStart,
      daily_breakdown: daily,
      rentals: monthBookedRentals.slice(0, 15).map((r) => ({
        reservation_id: r.v1_rental_id ?? r.hygglo_order_id ?? r._id,
        renter_name: r.renter_name ?? null,
        start_date: r.start_date ?? null,
        end_date: r.end_date ?? null,
        gross: r.gross_paid_gbp ?? null,
      })),
    };

    // ── card: ongoing ─────────────────────────────────────────────
    const ongoingCard = {
      count: ongoingGroupRows.length,
      rentals: ongoingGroupRows.slice(0, 15).map((r) => {
        // Merged rentals run to the span end (return_date overridden above).
        const endRef = r.return_date ?? r.end_date;
        const daysLeft = endRef
          ? Math.max(0, Math.round((Date.parse(endRef) - Date.now()) / 86400000))
          : null;
        return {
          ...mapRental(r, "ongoing"),
          days_left: daysLeft,
        };
      }),
    };

    // ── card: upcoming ────────────────────────────────────────────
    const upcomingCard = {
      count: upcomingGroupRows.length,
      rentals: upcomingGroupRows.slice(0, 15).map((r) => {
        const daysUntil = r.start_date
          ? Math.max(0, Math.round((Date.parse(r.start_date) - Date.now()) / 86400000))
          : null;
        return {
          ...mapRental(r, "upcoming"),
          days_until: daysUntil,
        };
      }),
    };

    // ── card: insurance_claims (W22 — pinned to-do list of cases) ─
    // "Open" cases need owner action; "settled" or "denied" are terminal.
    // Built via the shared buildInsuranceCard helper (same shape) so the live
    // compute and the cached read-time overlay stay in lock-step.
    const insurance = buildInsuranceCard(claimRows as unknown as ClaimRowLite[]);

    // ── card: scanner ─────────────────────────────────────────────
    // last_scan_at = max across primary/backup/cron sources (see COLLECT 5).
    // last_scan_source surfaces WHICH layer produced the most recent scan
    // so the UI can flag failover state.
    const scanner = {
      last_scan_at: winningScan?.lastRunAt ?? null,
      last_scan_source: winningScan?.source ?? null,
      last_run_succeeded: syncRow?.lastRunSucceeded ?? null,
      rows_upserted_last: syncRow?.rowsUpserted?.reservations ?? 0,
    };

    // ── card: denied_revenue ──────────────────────────────────────
    // denial_records: no reservation_id or renter_name; best-effort mapping.
    // Net convention (2026-05-22): estimated_value is gross — multiply by
    // 0.64 (OWNER_SHARE) so this matches the netOf(r) convention used by
    // every other revenue widget (revenue = take-home post platform fees).
    // ALL-TIME, not windowed: denial_records were bulk-imported on a single date
    // (created_at all = 2026-05-10, no true per-event date, no rental_id link), so
    // filtering by created_at is fiction — and the old 90d window would CLIFF the
    // tile to £0 once the import date ages out. Present denied revenue as the
    // lifetime total (flagged all_time so the UI/chat label it honestly).
    const DENIED_OWNER_SHARE = OWNER_SHARE_CANONICAL;
    const allDenials = denialRows;
    const deniedRevenueTotalGross = allDenials.reduce((s, d) => s + (d.estimated_value ?? 0), 0);
    const deniedRevenueTotal = deniedRevenueTotalGross * DENIED_OWNER_SHARE;
    const denied_revenue = {
      total_gbp: Math.round(deniedRevenueTotal * 100) / 100,
      all_time: true,
      items: allDenials.slice(0, 15).map((d) => ({
        reservation_id: d._id as string,
        renter_name: null as string | null,
        gross: d.estimated_value ?? null,
        net: d.estimated_value != null ? Math.round(d.estimated_value * DENIED_OWNER_SHARE * 100) / 100 : null,
        reason: d.reason ?? null,
      })),
    };

    // ── card: missed_revenue ──────────────────────────────────────
    // Phase 6a (2026-05-24): served from mv_missed_revenue (per
    // (account, days=30) row), refreshed hourly by master.refreshFast.
    // Cold-start fallback to live computeMissedRevenue keeps numbers
    // present for the first hour after deploy.
    // 2026-06-27 overhaul: turned-away DEMAND, classified live. The old idle-
    // capacity mv_missed_revenue is retired (idle days × price wasn't real loss).
    // 2026-07-12 dedupe: pass the already-loaded items, denial, product-index
    // and override rows. Do not preload reservations here: the helper's indexed
    // 30-day cancellation/obsolete reads are much smaller than the dashboard's
    // old 365-day all-status collect and preserve its exact demand classifier.
    const missedRevenueResult = await computeMissedRevenue(ctx, accountSlug, 30, {
      items: allItems,
      productIndexRows,
      overrideRows,
      denialRows,
    });
    const missed_revenue = {
      total_gbp: missedRevenueResult.totalMissed,
      items: missedRevenueResult.lostItems.slice(0, 15).map((it) => ({
        reservation_id: it.itemName,
        renter_name: null as string | null,
        gross: null as number | null,
        net: it.value,
        reason: `${it.count} ${it.count === 1 ? "request" : "requests"} · couldn't fulfil`,
        kind: "demand" as const,
      })),
      operational_losses: {
        ...platformFallout,
        period_days: 365,
        checked_at: checkedAt,
        metric_version: 3,
      },
    };

    // ── card: ai_boost (Wave AI-BE rework, 2026-05-22) ────────────
    // REAL attribution: classify each reservation in scope as
    //   hard_ai (100%) | soft_ai (50%) | assisted (0%) | baseline (0%)
    // using ai_decision + ai_decision_audit. Replaces the previous flat
    // `monthTotal * ai_boost_rate` skim. `ai_boost_rate` setting is kept
    // for backwards-compat but NO LONGER used in the £ math here.
    // ONE ai_decision collect — reused by the business_intel accept-rate KPI
    // below (was a second identical full collect).
    const allDecisionRows = await ctx.db.query("ai_decision").collect();
    const allDecisions = allDecisionRows as unknown as AiDecisionLite[];
    // Audits only affect attribution for the current and prior three earned
    // months. Keep the exact decision classification, but use the existing
    // decisionId index instead of collecting the entire audit history on
    // every drawer refresh.
    const attributionReservationIds = new Set(
      [...monthEarned, ...earnedPaid].map((r) => String(r._id)),
    );
    const attributionDecisions = allDecisionRows.filter((decision) =>
      attributionReservationIds.has(String(decision.reservation_id)),
    );
    const allAudits = (await Promise.all(
      attributionDecisions.map((decision) =>
        ctx.db
          .query("ai_decision_audit")
          .withIndex("by_decisionId", (q) => q.eq("decisionId", decision._id))
          .collect(),
      ),
    )).flat() as unknown as AiDecisionAuditLite[];

    // Current-month: tiered totals over `monthEarned` (the canonical
    // "earned in current month" slice — confirmed/completed, deduped,
    // already account-filtered above).
    const currentTotals = tieredCreditTotals(
      monthEarned as any,
      allDecisions,
      allAudits,
    );

    // Prior-3-month median: bucket earnedPaid by YYYY-MM, take totals
    // for the three calendar months immediately before the current one.
    const priorMonthKeys: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      priorMonthKeys.push(d.toISOString().slice(0, 7));
    }
    const priorMonthlyTotals = priorMonthKeys.map((mo) => {
      const rowsForMo = earnedPaid.filter((r) => {
        const ed = effectiveDateStr(r);
        return ed !== undefined && ed.slice(0, 7) === mo;
      });
      const t = tieredCreditTotals(rowsForMo as any, allDecisions, allAudits);
      return t.total_attributed_gbp;
    });
    const p3mMedian = medianOfArray(priorMonthlyTotals);

    const totalCreditGbp = currentTotals.total_attributed_gbp;
    const sampleCount = currentTotals.hard_count + currentTotals.soft_count;
    const confidence: "low" | "med" | "high" =
      sampleCount < 10 ? "low" : sampleCount < 50 ? "med" : "high";
    const deltaGbp = Math.round((totalCreditGbp - p3mMedian) * 100) / 100;
    const deltaPct =
      Math.round(((totalCreditGbp - p3mMedian) / Math.max(p3mMedian, 1)) * 10000) / 100;

    const ai_boost = {
      current_month: {
        hard_gbp: currentTotals.hard_ai_gbp,
        soft_gbp: currentTotals.soft_ai_gbp,
        soft_credit_gbp: currentTotals.soft_ai_credit_gbp,
        assisted_gbp: currentTotals.assisted_gbp,
        baseline_gbp: currentTotals.baseline_gbp,
        hard_count: currentTotals.hard_count,
        soft_count: currentTotals.soft_count,
        assisted_count: currentTotals.assisted_count,
        baseline_count: currentTotals.baseline_count,
        total_credit_gbp: totalCreditGbp,
      },
      prior_3mo_median_gbp: p3mMedian,
      delta_vs_p3m_gbp: deltaGbp,
      delta_vs_p3m_pct: deltaPct,
      confidence,
      sample_count: sampleCount,
      drilldown_reservation_ids:
        currentTotals.drilldown_reservation_ids.slice(0, 50),
      // Legacy field — preserved so existing FE consumers keep working
      // until the new shape is wired up in the AI-FE rework.
      total_uplift_gbp: totalCreditGbp,
      breakdown: [
        {
          label: "Hard AI",
          count: currentTotals.hard_count,
          gbp: currentTotals.hard_ai_gbp,
          weight: 1.0,
        },
        {
          label: "Soft AI (edited drafts)",
          count: currentTotals.soft_count,
          gbp: currentTotals.soft_ai_credit_gbp,
          weight: 0.5,
        },
        {
          label: "Assisted (no credit)",
          count: currentTotals.assisted_count,
          gbp: 0,
          weight: 0,
        },
      ] as Array<{ label: string; count: number; gbp: number; weight: number }>,
    };

    // ── card: out_of_stock ────────────────────────────────────────
    // NOW-based (not next-30d): items whose currently-active rentals
    // (isOngoing predicate — confirmed + today ∈ [start, end]) hold qty
    // equal to or greater than the item's total stock. Zero units
    // physically available right now.
    //
    // Per Daniel: "things that are rented rn and currently out of stock
    // as there is no longer inventory for it".
    //
    // Source of truth: reservations.expanded_items[].item_id — the
    // bundle-decomposed, master-inventory-linked item list. Schema
    // comment on reservations.expanded_items: "Conflict + out-of-stock
    // + sell-reco read this, not resolved_items." Falls back to
    // resolved_items when expanded_items is not yet populated.
    //
    // We MUST match by item_id, not by name. The resolver appends a
    // "[kind]" suffix to item_name_canonical (e.g. "Sony FX3 [camera]")
    // which never equals the bare items.name_canonical ("Sony FX3"),
    // and r.items[].item_name is the raw Hygglo listing title that
    // matches nothing canonical.
    const heldNowByItemId = new Map<string, number>();
    for (const r of allRes) {
      // Availability continues to use scheduled occupancy windows.
      if (!isOngoing(r, activeToday) || pickupIsUpcoming(r, activeToday, activeTime)) continue;
      const expanded = (r as { expanded_items?: Array<{ item_id: string; qty: number }> }).expanded_items;
      const resolved = (r as { resolved_items?: Array<{ item_id: string; qty?: number }> }).resolved_items;
      const source: Array<{ item_id: string; qty?: number }> =
        expanded && expanded.length > 0
          ? expanded
          : resolved ?? [];
      for (const it of source) {
        if (!it.item_id) continue;
        const qty = it.qty ?? 1;
        heldNowByItemId.set(
          it.item_id as string,
          (heldNowByItemId.get(it.item_id as string) ?? 0) + qty,
        );
      }
    }
    const oosItems = activeItems
      .filter((i) => ((heldNowByItemId.get(i._id as string) ?? 0) + (repairByItem.get(i._id as string) ?? 0)) >= i.qty)
      .slice(0, 15)
      .map((i) => ({
        item_id: i._id as string,
        name: i.name_canonical,
        qty: i.qty,
        heldNow: heldNowByItemId.get(i._id as string) ?? 0,
        inRepair: repairByItem.get(i._id as string) ?? 0,
      }));
    const out_of_stock = {
      count: oosItems.length,
      items: oosItems,
    };

    // ── card: vacation ────────────────────────────────────────────
    // owner_unavailability joined with items for name
    const itemNameById = new Map(allItems.map((i) => [i._id as string, i.name_canonical]));
    const activeBlocks = unavailRows
      .filter((u) => u.end_date >= today)
      .slice(0, 20)
      .map((u) => ({
        item_name: itemNameById.get(u.item_id as string) ?? u.item_id,
        start: u.start_date,
        end: u.end_date,
        reason: u.reason ?? null,
      }));
    const vacation = { active_blocks: activeBlocks };

    // ── card: sell_reco ───────────────────────────────────────────
    // items.getSellRecommendations logic inlined: low-utilization or high-age items.
    const SELL_LOOKBACK_DAYS = 90;
    const SELL_UTIL_THRESHOLD = 25;
    const sellCutoffStr = new Date(Date.now() - SELL_LOOKBACK_DAYS * 86400000)
      .toISOString()
      .slice(0, 10);
    // Use the live-status rows already loaded above. Cancelled/declined and
    // obsolete copies are not rental utilization and must not suppress a sell
    // recommendation; excluding them also avoids another all-status range read.
    let sellReservations = allResRaw.filter(
      (r) => (r.start_date as string) >= sellCutoffStr,
    );
    if (accountSlug) {
      sellReservations = sellReservations.filter((r) => r.account_slug === accountSlug);
    }
    const sellRentalDays = new Map<string, number>();
    for (const r of sellReservations) {
      for (const it of r.items ?? []) {
        const n = it.item_name ?? "";
        if (!n) continue;
        const s = new Date(r.start_date as string).getTime();
        const e = new Date(r.end_date as string).getTime();
        const days = Math.max(1, Math.round((e - s) / 86400000) + 1);
        sellRentalDays.set(n, (sellRentalDays.get(n) ?? 0) + days);
      }
    }
    const sellReco: Array<{ item_name: string; reason: string; suggested_price_gbp: number | null }> = [];
    for (const i of activeItems) {
      const rentalDays = sellRentalDays.get(i.name_canonical) ?? 0;
      const qty = i.qty ?? 1;
      const utilizationPct = Math.min(100, (rentalDays / Math.max(1, qty * SELL_LOOKBACK_DAYS)) * 100);
      const ageMonths = (Date.now() - i.created_at) / (1000 * 60 * 60 * 24 * 30);
      if (utilizationPct > SELL_UTIL_THRESHOLD && ageMonths < 24) continue;
      const priceRow = await ctx.db
        .query("pricing_catalog")
        .withIndex("by_name", (q) => q.eq("item_name_canonical", i.name_canonical))
        .first();
      const suggested = priceRow ? Math.round(priceRow.daily_price_min * 30) : null;
      const reason = utilizationPct <= SELL_UTIL_THRESHOLD ? "Low demand" : "High age";
      sellReco.push({ item_name: i.name_canonical, reason, suggested_price_gbp: suggested });
      if (sellReco.length >= 15) break;
    }
    const sell_reco = { recommendations: sellReco };

    // ── card: inventory_worth ─────────────────────────────────────
    // Qty-aware: equipment value = per-unit acquisition cost × units owned.
    // (e.g. owning 4× Sony FX3 @ £2,200 contributes £8,800, not £2,200.)
    const worthByKind = new Map<string, number>();
    for (const i of activeItems) {
      const lineValue = (i.acquisition_cost_gbp ?? 0) * (i.qty ?? 1);
      worthByKind.set(i.kind, (worthByKind.get(i.kind) ?? 0) + lineValue);
    }
    const totalWorth = activeItems.reduce(
      (s, i) => s + (i.acquisition_cost_gbp ?? 0) * (i.qty ?? 1),
      0,
    );
    const inventory_worth = {
      total_gbp: Math.round(totalWorth),
      by_category: Array.from(worthByKind.entries())
        .sort(([, a], [, b]) => b - a)
        .map(([kind, value]) => ({ kind, value: Math.round(value) })),
    };

    // ── card: tax ─────────────────────────────────────────────────
    // Aggregate historical_revenue by calendar year + estimate tax at 20% flat.
    // Current-year earnings are copied from the daily MV refresh, which already
    // reads the full reservations table for other slow aggregates. The prior
    // stats row is the cold-start fallback for deployments before that refresh.
    const histRows = await ctx.db.query("historical_revenue").collect();
    const taxByYear = new Map<number, number>();
    for (const h of histRows) {
      const yr = parseInt(h.month.slice(0, 4), 10);
      if (!isNaN(yr)) {
        taxByYear.set(yr, (taxByYear.get(yr) ?? 0) + (h.total_overall_made_gbp ?? 0));
      }
    }
    const currentYear = now.getFullYear();
    const currentYearEnd = `${currentYear}-12-31`;
    const cachedTax = (priorStats?.payload as any)?.tax as
      | { snapshot_year?: number; current_year_earnings_gbp?: number; generated_at?: number; years?: Array<{ year: number; gross: number }> }
      | undefined;
    const cachedTaxYear = priorStats?.generatedAt
      ? new Date(priorStats.generatedAt).getFullYear()
      : 0;
    const cachedGrossForYear = cachedTax?.years?.find((row) => row.year === currentYear)?.gross;
    const historicalCurrentYear = taxByYear.get(currentYear) ?? 0;
    let currentYearEarnings =
      cachedTax?.snapshot_year === currentYear &&
      typeof cachedTax.current_year_earnings_gbp === "number"
        ? cachedTax.current_year_earnings_gbp
        : cachedTaxYear === currentYear && typeof cachedGrossForYear === "number"
          // Legacy stats snapshots stored the rounded combined gross. This
          // recovers the displayed current-year amount until the daily MV
          // refresh writes the exact source total.
          ? Math.max(0, cachedGrossForYear - historicalCurrentYear)
          : NaN;
    if (!Number.isFinite(currentYearEarnings)) {
      const [currentYearConfirmedRows, currentYearCompletedRows] = await Promise.all([
        reservationsByStatusAndStartDate("confirmed", currentYearStart, currentYearEnd),
        reservationsByStatusAndStartDate("completed", currentYearStart, currentYearEnd),
      ]);
      currentYearEarnings = [...currentYearConfirmedRows, ...currentYearCompletedRows]
        .reduce((sum, row) => sum + (row.gross_paid_gbp ?? 0), 0);
    }
    if (currentYearEarnings > 0) {
      taxByYear.set(currentYear, (taxByYear.get(currentYear) ?? 0) + currentYearEarnings);
    }
    const TAX_RATE = 0.20;
    const tax = {
      years: Array.from(taxByYear.entries())
        .sort(([a], [b]) => b - a)
        .slice(0, 5)
        .map(([year, gross]) => ({
          year,
          gross: Math.round(gross),
          estimated_tax: Math.round(gross * TAX_RATE),
        })),
      snapshot_year: currentYear,
      current_year_earnings_gbp: currentYearEarnings,
      generated_at: cachedTax?.snapshot_year === currentYear
        ? cachedTax.generated_at ?? now.getTime()
        : now.getTime(),
    };

    // ── card: business_intel ──────────────────────────────────────
    // Compose KPI badges from purchase_signals + churn_risk MVs.
    const [psRow, crRow] = await Promise.all([
      ctx.db
        .query("purchase_signals")
        .withIndex("by_account", (q) => q.eq("account", accountSlug ?? "all"))
        .first(),
      ctx.db
        .query("churn_risk_renters")
        .withIndex("by_account", (q) => q.eq("account", accountSlug ?? "all"))
        .first(),
    ]);
    type KpiBadge = "strong" | "moderate" | "watch";
    const kpis: Array<{ label: string; value: string; badge: KpiBadge }> = [];
    // Purchase signals KPI
    const psSignals: Array<{ itemRequested: string; requestCount30d: number; projectedAnnualGbp: number }> =
      (psRow as { signals?: Array<{ itemRequested: string; requestCount30d: number; projectedAnnualGbp: number }> } | null)?.signals ?? [];
    if (psSignals.length > 0) {
      const top = psSignals[0];
      kpis.push({
        label: "Top unmet demand",
        value: `${top.itemRequested} (${top.requestCount30d} req/30d, £${top.projectedAnnualGbp}/yr)`,
        badge: top.projectedAnnualGbp >= 500 ? "strong" : top.projectedAnnualGbp >= 150 ? "moderate" : "watch",
      });
    } else {
      kpis.push({ label: "Unmet demand", value: "No signals", badge: "watch" });
    }
    // Churn risk KPI
    const crRows: Array<{ risk: string; renterName: string; lifetimeGbp: number }> =
      (crRow as { rows?: Array<{ risk: string; renterName: string; lifetimeGbp: number }> } | null)?.rows ?? [];
    const highRisk = crRows.filter((r) => r.risk === "high");
    if (highRisk.length === 0) {
      kpis.push({ label: "Renter churn risk", value: "No high-risk renters", badge: "strong" });
    } else {
      kpis.push({
        label: "Renter churn risk",
        value: `${highRisk.length} high-risk renter${highRisk.length > 1 ? "s" : ""}`,
        badge: highRisk.length >= 3 ? "watch" : "moderate",
      });
    }
    // AI decision acceptance rate KPI — reuses the ai_boost card's
    // allDecisionRows collect (same full-table read, same filter).
    const totalDecisions = allDecisionRows.filter(
      (r) => (!accountSlug || r.account_slug === accountSlug),
    );
    const acceptedCount = totalDecisions.filter((r) => r.status === "approved").length;
    const acceptRate = totalDecisions.length > 0
      ? Math.round((acceptedCount / totalDecisions.length) * 100)
      : null;
    if (acceptRate !== null) {
      kpis.push({
        label: "AI accept rate",
        value: `${acceptRate}% (${acceptedCount}/${totalDecisions.length})`,
        badge: acceptRate >= 70 ? "strong" : acceptRate >= 40 ? "moderate" : "watch",
      });
    }
    const business_intel = { kpis };

    // ── Layer B (2026-05-19) — qty-drift count for CriticalAlerts widget ─
    // Cheap inline read: open rows in qty_drift_alerts scoped to the account
    // (or global on accountSlug=null). Surfaces as a small badge inside the
    // existing CriticalAlerts component rather than adding a new widget.
    const qtyDriftRows = accountSlug
      ? await ctx.db
          .query("qty_drift_alerts")
          .withIndex("by_account_status", (q) =>
            q.eq("account_slug", accountSlug).eq("status", "open"),
          )
          .collect()
      : await ctx.db
          .query("qty_drift_alerts")
          .withIndex("by_status", (q) => q.eq("status", "open"))
          .collect();
    // Drop drift on PAST bookings (returned/reviewed/completed): an unmatched
    // listing on a finished rental is not actionable, so it should not nag.
    const PAST_DRIFT_STEPS = new Set(["RETURNED", "REVIEWED"]);
    const driftRes = await Promise.all(
      qtyDriftRows.map((r) => ctx.db.get(r.reservation_id)),
    );
    const liveDriftRows = qtyDriftRows.filter((_, i) => {
      const res = driftRes[i] as { status?: string; order_step?: string } | null;
      if (!res) return false;
      if (res.status === "completed") return false;
      if (typeof res.order_step === "string" && PAST_DRIFT_STEPS.has(res.order_step)) return false;
      return true;
    });
    const qty_drift_count = liveDriftRows.length;
    const qty_drift_sample = liveDriftRows.slice(0, 10).map((r) => ({
      reservation_id: r.reservation_id as string,
      hygglo_order_id: r.hygglo_order_id,
      renter_name: r.renter_name ?? null,
      drift_kind: r.drift_kind,
      raw_n: r.raw_n,
      expanded_n: r.expanded_n,
    }));

    // ── Blacklisted-renter alerts ──────────────────────────────────────────
    // Every LIVE booking (request → out; not cancelled/declined/completed/
    // obsolete) from a blacklisted renter, surfaced top-of-dashboard so a repeat
    // bad actor is caught at request time and all the way through the rental.
    const blacklistAlerts: Array<{
      reservation_id: string;
      renter_name: string | null;
      order_step: string | null;
      start_date: string | null;
      end_date: string | null;
      items: string[];
      account_slug: string | null;
      reason: string | null;
    }> = [];
    {
      const [newBlacklistRows, legacyBlacklistRows] = await Promise.all([
        ctx.db.query("renters")
          .withIndex("by_blacklisted", (q) => q.eq("blacklisted", true))
          .collect(),
        ctx.db.query("renters")
          .withIndex("by_blacklist", (q) => q.eq("blacklist", true))
          .collect(),
      ]);
      const allRenters = Array.from(new Map(
        [...newBlacklistRows, ...legacyBlacklistRows].map((renter) => [String(renter._id), renter]),
      ).values());
      const blByHuid = new Map<string, string | null>();
      const blByName = new Map<string, string | null>();
      const blById = new Map<string, string | null>();
      for (const rt of allRenters) {
        if (!(rt.blacklisted || rt.blacklist)) continue;
        const reason = rt.blacklist_reason ?? null;
        if (rt.hygglo_user_id) blByHuid.set(rt.hygglo_user_id, reason);
        blById.set(rt._id as string, reason);
        const nm = (rt.display_name ?? "").trim().toLowerCase();
        if (nm) blByName.set(nm, reason);
      }
      if (blById.size > 0) {
        // ONE alert per PERSON, and only where the owner can still act: gear
        // currently out (ongoing) or about to go out (upcoming). Cased rentals
        // are excluded — opening a case auto-blacklists the renter, so their
        // own cased rental echoing back here was pure noise (the Cases
        // pipeline already tracks it). Prefer the ongoing rental as the shown
        // example, else the soonest upcoming one.
        const bestByRenter = new Map<
          string,
          { row: (typeof blacklistAlerts)[number]; ongoing: boolean; start: string }
        >();
        for (const r of allRes) {
          if (r.status === "cancelled" || r.status === "declined" || r.status === "completed" || r.is_obsolete) continue;
          if ((r as { case_open?: boolean }).case_open === true) continue;
          const ongoing = isOngoing(r as ResRow, activeToday);
          const upcoming = isUpcoming(r as ResRow, activeToday);
          if (!ongoing && !upcoming) continue;
          const rid = r.renter_id as string | undefined;
          const huid = (r as { hygglo_user_id?: string }).hygglo_user_id;
          const nm = (r.renter_name ?? "").trim().toLowerCase();
          const reason =
            (rid && blById.has(rid) ? blById.get(rid) : undefined) ??
            (huid && blByHuid.has(huid) ? blByHuid.get(huid) : undefined) ??
            (blByName.has(nm) ? blByName.get(nm) : undefined);
          if (reason === undefined) continue;
          const key = rid ?? huid ?? (nm || ((r.hygglo_order_id ?? r._id) as string));
          const start = (r.start_date ?? "9999") as string;
          const prev = bestByRenter.get(key);
          const better =
            !prev ||
            (ongoing && !prev.ongoing) ||
            (ongoing === prev.ongoing && start < prev.start);
          if (!better) continue;
          bestByRenter.set(key, {
            ongoing,
            start,
            row: {
              reservation_id: (r.hygglo_order_id ?? r._id) as string,
              renter_name: r.renter_name ?? null,
              order_step: r.order_step ?? null,
              start_date: r.start_date ?? null,
              end_date: r.end_date ?? null,
              items: (r.items ?? []).map((i) => i.item_name).slice(0, 3),
              account_slug: r.account_slug ?? null,
              reason: reason ?? null,
            },
          });
        }
        blacklistAlerts.push(...Array.from(bestByRenter.values()).map((b) => b.row));
      }
    }

    return {
      active: {
        total: activeTotal,
        ongoing_count: ongoingGroupRows.length,
        upcoming_count: upcomingGroupRows.length,
        pending_count: pendingTrackedCount,
        pending_next_month_count: pendingNextMonthCount,
        pending_value_gbp: Math.round(pendingTrackedValue * 100) / 100,
        rentals: activeRentals,
      },
      // Pinned critical alerts — surfaced at the top of the dashboard.
      // conflicts: item has qty < concurrent reservations in next 90d.
      // untracked: paid+verifying rows whose items aren't in master inventory.
      // qty_drift_count: open rows in qty_drift_alerts (Layer B audit).
      conflicts,
      blacklist_alerts: blacklistAlerts,
      qty_drift_count,
      qty_drift_sample,
      untracked: untrackedPayload,
      earnings,
      monthly,
      confirmed,
      ongoing: ongoingCard,
      upcoming: upcomingCard,
      scanner,
      insurance,
      denied_revenue,
      missed_revenue,
      ai_boost,
      out_of_stock,
      vacation,
      sell_reco,
      inventory_worth,
      tax,
      business_intel,
    };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Scanner/poller freshness — the ONLY public query that reads sync_state.
//
// Split out of getStatsDrawerData (2026-07-12): its MV fast path used to
// overlay 3 live sync_state reads, subscribing every dashboard tab to a table
// the Hygglo poller patches every 15-min cycle — re-running the megaquery per
// tab per poll. The megaquery now serves scanner fields from the MV snapshot;
// UI bits that need live freshness (HeaderBar pill, Scanner stat card) read
// this 3-tiny-doc query instead (re-executed per poll at negligible cost).
//
// Field derivation mirrors the live compute's scanner card (COLLECT 5 above):
// last_scan_at / last_scan_source = max(lastRunAt) across primary/backup/cron;
// last_run_succeeded + rows_upserted_last come from the primary poller row.
export const getScannerFreshness = query({
  args: {},
  handler: async (ctx) => {
    const [primaryRow, backupRow, cronRow] = await Promise.all([
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_poller")).first(),
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_backup_poller")).first(),
      ctx.db.query("sync_state").withIndex("by_source", (q) => q.eq("source", "hygglo_cron")).first(),
    ]);
    const candidates: Array<{ source: string; lastRunAt: number }> = [
      primaryRow && { source: "hygglo_poller", lastRunAt: primaryRow.lastRunAt },
      backupRow && { source: "hygglo_backup_poller", lastRunAt: backupRow.lastRunAt },
      cronRow && { source: "hygglo_cron", lastRunAt: cronRow.lastRunAt },
    ].filter(Boolean) as Array<{ source: string; lastRunAt: number }>;
    const winning = candidates.length > 0
      ? candidates.reduce((a, b) => (a.lastRunAt >= b.lastRunAt ? a : b))
      : null;
    return {
      last_scan_at: winning?.lastRunAt ?? null,
      last_scan_source: winning?.source ?? null,
      last_run_succeeded: primaryRow?.lastRunSucceeded ?? null,
      rows_upserted_last: primaryRow?.rowsUpserted?.reservations ?? 0,
    };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Next Rentals widget query - pickups + returns for a target day.
// Phase 9 / FIX-DESIGN §4.5: now uses the shared `buildItemTilesShared`
// helper (top of file) instead of the previously-duplicated
// `buildItemTilesLocal`. Single source of truth eliminates drift.
// ─────────────────────────────────────────────────────────────────────────────
export const getNextRentals = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    day: v.union(v.literal("today"), v.literal("tomorrow")),
    // Resubscribe at London midnight. The query still derives its day server-side.
    _londonDay: v.optional(v.string()),
  },
  handler: async (ctx, { accountSlug, day }) => {
    const businessToday = londonToday();
    const targetDate = day === "today"
      ? businessToday
      : new Date(Date.parse(`${businessToday}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

    // Retain the existing 30-day source cutoff while reading only the target
    // day's provider/agreed pickup and return indexes.
    const nextCutoff = (() => {
      return new Date(Date.parse(`${businessToday}T00:00:00Z`) - 30 * 86400000).toISOString().slice(0, 10);
    })();
    const rows = await loadHandoffReservations(ctx, targetDate, nextCutoff, accountSlug);
    const confirmed = rows.filter(
      (r) =>
        r.status === "confirmed" &&
        !r.is_obsolete &&
        r.start_date !== undefined &&
        r.end_date !== undefined,
    ).flatMap(row => websiteCalendarPeriods(row));
    const pickupRows = confirmed
      .filter((r) => (r.pickup_date ?? r.start_date) === targetDate);
    const returnRows = confirmed
      .filter((r) => (r.return_date ?? r.end_date) === targetDate);
    if (!pickupRows.length && !returnRows.length) {
      return { targetDate, pickups: [], unpairedReturns: [] };
    }

    // Build item-image lookup + shared-image blacklist once for this query.
    // Both feed the shared `buildItemTilesShared` helper (top of file).
    const legacyRows = [...pickupRows, ...returnRows].filter(row => !row.site_period_key);
    const items = legacyRows.length ? await readFullInventory(ctx) : [];
    const itemImageById = new Map<string, { name: string; image_url: string | null }>();
    for (const it of items) {
      const id = (it as { item_id?: string }).item_id ?? (it._id as unknown as string);
      itemImageById.set(id, {
        name: (it as { name?: string }).name ?? "",
        image_url: ((it as { image_url?: string | null }).image_url) ?? null,
      });
    }
    const sharedBlacklist = buildSharedImageBlacklist(
      items.map((it) => ({ image_url: (it as { image_url?: string | null }).image_url ?? null })),
    );

    const bankByProductNext = new Map<string, string>();

    const buildItemTilesLocal = (r: any): ItemTile[] => {
      const hyggloItems = (r.hygglo_items ?? []) as Array<{ name?: string; product_id?: number }>;
      const productIdForItem = (item: { item_name_canonical: string }): number | null => {
        const target = normaliseItemName(item.item_name_canonical);
        if (!target) return null;
        const hit = hyggloItems.find((h) => normaliseItemName(h?.name ?? "") === target);
        return hit?.product_id ?? null;
      };
      return buildItemTilesShared({
        reservation: r as Parameters<typeof buildItemTilesShared>[0]["reservation"],
        itemImageById,
        sharedBlacklist,
        bankByProduct: bankByProductNext,
        productIdForItem,
      });
    };

    const mapForWire = (r: Doc<"reservations"> & { site_period_key?: string }, role: "pickup" | "return") => {
      const reservationId = r.hygglo_order_id ?? r.v1_rental_id ?? r._id;
      const kit = r.site_period_key ? websiteActiveKit(r) : null;
      return {
        reservation_id: reservationId,
        ...(r.site_period_key ? { event_key: JSON.stringify([reservationId, r.site_period_key, role]) } : {}),
        renter_name: r.renter_name ?? null,
        account_slug: r.account_slug,
        start_date: r.start_date ?? null,
        end_date: r.end_date ?? null,
        pickup_date: r.pickup_date ?? r.start_date ?? null,
        pickup_time: r.pickup_time ?? null,
        return_date: r.return_date ?? r.end_date ?? null,
        return_time: r.return_time ?? null,
        pickup_method: r.pickup_method ?? null,
        return_method: r.return_method ?? null,
        items: kit?.items ?? (r.items ?? []).map(i => i.item_name),
        photo_url: kit ? kit.photo_url : (r.photos_urls ?? [])[0] ?? null,
        net_gbp: kit ? null : r.net_to_owner_gbp ?? null,
        duration_days: r.duration_days ?? null,
        role,
        item_tiles: kit?.item_tiles ?? buildItemTilesLocal(r),
      };
    };

    const displayProductKeys = new Map<string, { account: string; productId: number }>();
    for (const rental of legacyRows) {
      if (!rental.account_slug) continue;
      for (const item of (rental as typeof rental & { hygglo_items?: Array<{ product_id?: number }> }).hygglo_items ?? []) {
        if (!Number.isSafeInteger(item.product_id)) continue;
        const productId = item.product_id as number;
        displayProductKeys.set(`${rental.account_slug}#${productId}`, {
          account: rental.account_slug,
          productId,
        });
      }
    }
    await Promise.all([...displayProductKeys.values()].map(async ({ account, productId }) => {
      const images = await ctx.db.query("listing_images").withIndex("by_account_product", (q) =>
        q.eq("account_slug", account).eq("product_id", productId),
      ).collect();
      for (const image of images) bankByProductNext.set(`${account}#${productId}`, image.image_url);
    }));

    const pickups = pickupRows
      .map((r) => mapForWire(r, "pickup"))
      .sort((a, b) =>
        (a.pickup_time ?? "99:99").localeCompare(b.pickup_time ?? "99:99"),
      );

    const returns = returnRows
      .map((r) => mapForWire(r, "return"))
      .sort((a, b) =>
        (a.return_time ?? "99:99").localeCompare(b.return_time ?? "99:99"),
      );

    // For each pickup, find returns within ±60min on the same target day.
    const timeToMin = (t: string | null): number | null => {
      if (!t || t.length < 5) return null;
      const h = parseInt(t.slice(0, 2), 10);
      const m = parseInt(t.slice(3, 5), 10);
      if (Number.isNaN(h) || Number.isNaN(m)) return null;
      return h * 60 + m;
    };

    const pickupsWithReturns = pickups.map((p) => {
      const pt = timeToMin(p.pickup_time);
      if (pt === null) return { ...p, concurrent_returns: [] as typeof returns };
      const matched = returns.filter((rt) => {
        const rtm = timeToMin(rt.return_time);
        return rtm !== null && Math.abs(rtm - pt) <= 60;
      });
      return { ...p, concurrent_returns: matched };
    });

    const pairedReturnKeys = new Set(
      pickupsWithReturns.flatMap((p) =>
        p.concurrent_returns.map((r) => r.event_key ?? r.reservation_id),
      ),
    );
    const unpairedReturns = returns.filter(
      (r) => !pairedReturnKeys.has(r.event_key ?? r.reservation_id),
    );

    return {
      targetDate,
      pickups: pickupsWithReturns,
      unpairedReturns,
    };
  },
});

export const __service_getNextRentals = internalQueryOf(getNextRentals);

// ─────────────────────────────────────────────────────────────────────────────
// Category Rental-Volume Pie widget — this-month deduped confirmed reservations
// grouped by item.kind. Returns both count and revenue per kind. Top 6 + Other.
// Reuses isConfirmedWithDates / isPaidWithV1Legacy / inDateRange / netOf /
// dedupByLogicalRental from predicates. Revenue split across resolver items
// weighted by (pricing_catalog daily_price_min * qty); equal split fallback.
// ─────────────────────────────────────────────────────────────────────────────

// KIND_LABELS / labelFor moved to ./lib/rental_volume (imported above) —
// shared with the extracted volume-attribution pipeline.
const CATEGORY_PALETTE = ["#60a5fa", "#34d399", "#a78bfa", "#fbbf24", "#f87171", "#22d3ee"];
const OTHER_COLOR = "#cbd5e1";

type ResolverItem = { item_id: string; item_name_canonical: string; qty: number };

/** Prefer expanded_items (bundle-decomposed); fall back to resolved_items. */
function readResolverItems(r: {
  expanded_items?: Array<{ item_id: string; item_name_canonical: string; qty: number }>;
  resolved_items?: Array<{ item_id: string; item_name_canonical: string; qty?: number }>;
}): ResolverItem[] {
  const expanded = r.expanded_items ?? [];
  if (expanded.length > 0) {
    return expanded.map((x) => ({
      item_id: x.item_id,
      item_name_canonical: x.item_name_canonical,
      qty: x.qty,
    }));
  }
  const resolved = r.resolved_items ?? [];
  return resolved.map((x) => ({
    item_id: x.item_id,
    item_name_canonical: x.item_name_canonical,
    qty: x.qty ?? 1,
  }));
}

export function computeRentalVolumeByCategory(window: Awaited<ReturnType<typeof loadRentalVolumeWindow>>, effectiveDays: number) {
  const cutoffStr = window.cutoffStr;
  const entries = aggregateKindEntries(window);

  // Pre-truncation totals.
  const totals = {
    count: entries.reduce((s, e) => s + e.count, 0),
    revenue: Math.round(entries.reduce((s, e) => s + e.revenue, 0) * 100) / 100,
  };

  // Phase 6 — extract `unknown` to its own "Unresolved" slice. Sits OUTSIDE
  // the top-6/Other split below.
  let unresolvedEntry: typeof entries[number] | null = null;
  let topPool = entries;
  const idx = entries.findIndex((e) => e.kind === "unknown");
  if (idx >= 0) {
    const e = entries[idx];
    if (e.revenue > 0 || e.count > 0) {
      unresolvedEntry = { ...e, label: "Unresolved" };
    }
    topPool = entries.filter((_, i) => i !== idx);
  }

  // Top 6 + Other.
  const top = topPool.slice(0, 6);
  const rest = topPool.slice(6);
  const slices: Array<{
    kind: string;
    label: string;
    count: number;
    revenue: number;
    color: string;
  }> = top.map((e, i) => ({
    kind: e.kind,
    label: e.label,
    count: e.count,
    revenue: Math.round(e.revenue * 100) / 100,
    color: CATEGORY_PALETTE[i] ?? OTHER_COLOR,
  }));
  if (rest.length > 0) {
    const otherCount = rest.reduce((s, e) => s + e.count, 0);
    const otherRevenue = rest.reduce((s, e) => s + e.revenue, 0);
    if (otherCount > 0) {
      slices.push({
        kind: "other",
        label: "Other",
        count: otherCount,
        revenue: Math.round(otherRevenue * 100) / 100,
        color: OTHER_COLOR,
      });
    }
  }
  if (unresolvedEntry && (unresolvedEntry.revenue > 0 || unresolvedEntry.count > 0)) {
    slices.push({
      kind: "unknown",
      label: "Unresolved",
      count: unresolvedEntry.count,
      revenue: Math.round(unresolvedEntry.revenue * 100) / 100,
      color: "#9ca3af",
    });
  }

  return {
    days: effectiveDays,
    periodStart: cutoffStr,
    slices,
    totals,
  };
}

export async function loadRentalVolumeByCategory(
  ctx: QueryCtx,
  { accountSlug, days, _bypassMv }: {
    accountSlug: string | null;
    days?: number;
    _bypassMv?: boolean;
  },
) {
    const effectiveDays = typeof days === "number" ? days : 30;
    if (!_bypassMv) {
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_rental_volume_by_category")
        .withIndex("by_account_days", (q) =>
          q.eq("account", accountKey).eq("days", effectiveDays),
        )
        .first();
      if (cached) return cached.payload;
    }
    // Shared pipeline: reservation window + attribution → per-kind entries.
    const window = await loadRentalVolumeWindow(ctx, accountSlug, effectiveDays);
    return computeRentalVolumeByCategory(window, effectiveDays);
}

export const getRentalVolumeByCategory = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.optional(v.number()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => loadRentalVolumeByCategory(ctx, args),
});

// ─────────────────────────────────────────────────────────────────────────────
// Drill-down: items within a kind (or items in the "other" merged bucket)
// for the same period/account as getRentalVolumeByCategory. Single-level.
// ─────────────────────────────────────────────────────────────────────────────

export const getRentalVolumeKindBreakdown = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
    kind: v.string(),
    // Pass 10a (2026-05-25): _bypassMv true ONLY for the refresher path.
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, days, kind, _bypassMv }) => {
    if (!_bypassMv) {
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_rental_volume_kind_breakdown")
        .withIndex("by_account_days_kind", (q) =>
          q.eq("account", accountKey).eq("days", days).eq("kind", kind),
        )
        .first();
      if (cached) {
        return cached.payload;
      }
    }
    // Shared pipeline — same window/dedup/attribution as the parent chart, so
    // this drill-down always reconciles against its slice.
    const window = await loadRentalVolumeWindow(ctx, accountSlug, days);
    const cutoffStr = window.cutoffStr;
    const { reservations, items } = window;

    const kindById = new Map<string, { kind: string; name: string }>();
    for (const it of items) {
      kindById.set(it._id as string, {
        kind: it.kind,
        name: (it as { name_canonical?: string }).name_canonical ?? it.kind,
      });
    }

    // First pass: count by kind to determine the top-6/other split, mirroring
    // the main query so "other" drill-down resolves to the same set.
    const countByKind = new Map<string, number>();
    for (const r of reservations) {
      const resolved =
        (r as {
          resolved_items?: Array<{ item_id: string; item_name_canonical: string; qty?: number }>;
        }).resolved_items ?? [];
      for (const x of resolved) {
        const k = kindById.get(x.item_id)?.kind ?? "unknown";
        countByKind.set(k, (countByKind.get(k) ?? 0) + (x.qty ?? 1));
      }
    }
    const rankedKinds = Array.from(countByKind.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);
    const topKinds = new Set(rankedKinds.slice(0, 6));
    const otherKinds = new Set(rankedKinds.slice(6));

    const isInTargetSet = (k: string): boolean => {
      if (kind === "other") return otherKinds.has(k);
      return k === kind;
    };

    // Second pass: split each row's gross across ALL resolved items (to keep
    // attribution math identical to the main query), then keep only the
    // in-target items.
    const itemCount = new Map<string, number>();
    const itemRevenue = new Map<string, number>();
    forEachAttributionLine(window, (line) => {
      if (!isInTargetSet(line.kind)) return;
      const idStr = (line.key.id as string | undefined) ?? line.key.nameCanonical;
      itemCount.set(idStr, (itemCount.get(idStr) ?? 0) + 1);
      itemRevenue.set(idStr, (itemRevenue.get(idStr) ?? 0) + line.share);
    });

    type ItemSlice = { itemId: string; name: string; count: number; revenue: number; color: string };
    const allIds = new Set<string>([...itemCount.keys(), ...itemRevenue.keys()]);
    const entries: ItemSlice[] = Array.from(allIds)
      .map((id) => ({
        itemId: id,
        name: kindById.get(id)?.name ?? id,
        count: itemCount.get(id) ?? 0,
        revenue: Math.round((itemRevenue.get(id) ?? 0) * 100) / 100,
        color: "",
      }))
      .filter((e) => e.count > 0 || e.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue);

    const PALETTE = ["#60a5fa", "#34d399", "#a78bfa", "#fbbf24", "#f87171", "#22d3ee"];
    // Show each item individually (no "Other items" bucket). Cap at top-15 by
    // revenue to keep middle-ring labels readable.
    const items_out: ItemSlice[] = entries.slice(0, 15).map((e, i) => ({
      ...e,
      color: PALETTE[i % PALETTE.length],
    }));

    const totals = {
      count: items_out.reduce((s, e) => s + e.count, 0),
      revenue: Math.round(items_out.reduce((s, e) => s + e.revenue, 0) * 100) / 100,
    };

    return {
      days,
      periodStart: cutoffStr,
      kind,
      kindLabel: labelFor(kind),
      items: items_out,
      totals,
    };
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Sub-kinds of the "Other" bucket: rolls the same dataset as
// getRentalVolumeByCategory but only over the kinds that were NOT in the top-6.
// Same isLive/dedup/effectiveDate filters so totals reconcile.
// ─────────────────────────────────────────────────────────────────────────────

export const getRentalVolumeOtherSubKinds = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.optional(v.number()),
  },
  handler: async (ctx, { accountSlug, days }) => {
    const effectiveDays = typeof days === "number" ? days : 30;

    // Shared pipeline — identical to getRentalVolumeByCategory by design, so
    // the "Other" sub-slices always reconcile against the parent chart.
    const window = await loadRentalVolumeWindow(ctx, accountSlug, effectiveDays);
    const cutoffStr = window.cutoffStr;
    const entries = aggregateKindEntries(window);

    // Phase 6 — strip `unknown` from the "Other" sub-bucket so Unresolved is
    // not double-counted (it appears as its own slice in the parent query).
    const topPool = entries.filter((e) => e.kind !== "unknown");
    // Same split as main query: top 6 stay top, rest = "Other".
    const rest = topPool.slice(6);
    const PALETTE = ["#60a5fa", "#34d399", "#a78bfa", "#fbbf24", "#f87171", "#22d3ee", "#ec4899", "#14b8a6", "#eab308", "#8b5cf6", "#f97316", "#10b981", "#3b82f6", "#d946ef", "#84cc16", "#cbd5e1"];
    const slices = rest.map((e, i) => ({
      kind: e.kind,
      label: e.label,
      count: e.count,
      revenue: Math.round(e.revenue * 100) / 100,
      color: PALETTE[i % PALETTE.length],
    }));

    const totals = {
      count: slices.reduce((s, e) => s + e.count, 0),
      revenue: Math.round(slices.reduce((s, e) => s + e.revenue, 0) * 100) / 100,
    };

    return {
      days: effectiveDays,
      periodStart: cutoffStr,
      slices,
      totals,
    };
  },
});

/** Small reactive reader for failure events in the requested reporting month. */
export const getMonthlyVerificationLosses = query({
  args: { accountSlug: v.union(v.string(), v.null()), month: v.string() },
  handler: async (ctx, { accountSlug, month }) => loadMonthlyVerificationLosses(ctx, month, accountSlug),
});

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getRentalVolumeByCategory = internalQueryOf(getRentalVolumeByCategory);

// Privileged caller counterpart; shares the original handler and validators.
type PendingReviewHeadlineStats = {
  month: string;
  count: number;
  value_gbp: number;
  month_value_gbp: number;
  rentals: Array<{
    reservation_id: string;
    created_at: number;
    renter_name: string | null;
    account_slug: string;
    start_date: string | null;
    end_date: string | null;
    pickup_date: string | null;
    pickup_time: string | null;
    return_date: string | null;
    return_time: string | null;
    items: string[];
    item_names_summary: string;
    duration_days: number | null;
    net_gbp: number | null;
    order_step: string | null;
    thread_id: string;
    last_renter_msg_at: number;
  }>;
  other_account_new_booking_count: number;
};

async function loadPendingReviewHeadlineStats(
  ctx: QueryCtx,
  accountSlug: string | null,
  now: Date = new Date(),
): Promise<PendingReviewHeadlineStats> {
  const today = londonToday();
  const monthKey = now.toISOString().slice(0, 7);
  const dashCutoffDate = new Date(now);
  dashCutoffDate.setDate(now.getDate() - 365);
  const dashCutoff = dashCutoffDate.toISOString().slice(0, 10);
  const pendingHorizonDate = new Date(`${today}T00:00:00.000Z`);
  pendingHorizonDate.setUTCDate(pendingHorizonDate.getUTCDate() + 365);
  const pendingHorizon = pendingHorizonDate.toISOString().slice(0, 10);

  const pendingReviewQuery = accountSlug
    ? ctx.db.query("reservations").withIndex("by_account_status_start_date", (q) =>
        q.eq("account_slug", accountSlug).eq("status", "pending_review")
          .gte("start_date", dashCutoff).lte("start_date", pendingHorizon))
    : ctx.db.query("reservations").withIndex("by_status_start_date", (q) =>
        q.eq("status", "pending_review").gte("start_date", dashCutoff)
          .lte("start_date", pendingHorizon));
  const pendingReviewRows = await takeRentalHeadlineWindow(pendingReviewQuery, "pending review");

  // A scoped page still needs to surface arrivals that landed in another
  // account so they are visible and the owner can switch to All accounts.
  const pendingArrivalQuery = accountSlug
    ? ctx.db.query("reservations").withIndex("by_status_start_date", (q) =>
        q.eq("status", "pending_review").gte("start_date", dashCutoff)
          .lte("start_date", pendingHorizon))
    : null;
  const pendingRowsForArrivalNotice = pendingArrivalQuery
    ? await takeRentalHeadlineWindow(pendingArrivalQuery, "pending arrival notices")
    : pendingReviewRows;
  const time = londonTime(now);
  const otherAccountNewBookingCount = accountSlug
    ? dedupByLogicalRental(pendingRowsForArrivalNotice.filter((row) =>
        isOpenPendingReviewBooking(row, today, time) && row.account_slug !== accountSlug &&
        row._creationTime >= now.getTime() - 24 * 60 * 60 * 1000,
      )).length
    : 0;
  const scopedPendingReview = dedupByLogicalRental(pendingReviewRows.filter((row) =>
    isOpenPendingReviewBooking(row, today, time) && (!accountSlug || row.account_slug === accountSlug),
  ));
  const withConversations = await Promise.all(scopedPendingReview.map(async (row) => {
    const threadId = row.hygglo_order_id;
    if (!threadId) return null;
    const conversation = await ctx.db.query("conversations")
      .withIndex("by_thread", (q) => q.eq("thread_id", threadId)).first();
    if (!needsOwnerReply(conversation, row)) return null;
    return { row, threadId, conversation };
  }));
  const actionRows = withConversations.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
  const rentals = actionRows.map(({ row, threadId, conversation }) => {
      const rowAny = row as typeof row & { hygglo_items?: Array<{ name?: string; qty?: number }> };
      const names = Array.isArray(rowAny.hygglo_items)
        ? rowAny.hygglo_items.filter((item) => item?.name && !/insurance/i.test(item.name)).map((item) =>
            item.qty && item.qty > 1 ? `${item.name} ×${item.qty}` : item.name as string)
        : ((row.items ?? []).map((item) => item.item_name).filter(Boolean));
      return {
        reservation_id: row.v1_rental_id ?? row.hygglo_order_id ?? row._id,
        created_at: row._creationTime,
        renter_name: row.renter_name ?? null,
        account_slug: row.account_slug ?? "",
        start_date: row.start_date ?? null,
        end_date: row.end_date ?? null,
        pickup_date: row.pickup_date ?? row.start_date ?? null,
        pickup_time: row.pickup_time ?? null,
        return_date: row.return_date ?? row.end_date ?? null,
        return_time: row.return_time ?? null,
        items: names,
        item_names_summary: names.join(", ") || "(no item)",
        duration_days: row.duration_days ?? (row.start_date && row.end_date ? inclusiveRentalDays(row.start_date, row.end_date) : null),
        net_gbp: row.net_to_owner_gbp ?? null,
        order_step: row.order_step ?? null,
        thread_id: threadId,
        last_renter_msg_at: conversation?.last_renter_msg_at ?? 0,
      };
    })
    .sort((a, b) => compareQuickReplies(
      { thread_id: a.thread_id, last_sender: "renter", last_renter_msg_at: a.last_renter_msg_at,
        last_activity_at: a.last_renter_msg_at, request_created_at: a.created_at,
        net_to_owner_gbp: a.net_gbp, estimate_earnings_gbp: null, availability: null },
      { thread_id: b.thread_id, last_sender: "renter", last_renter_msg_at: b.last_renter_msg_at,
        last_activity_at: b.last_renter_msg_at, request_created_at: b.created_at,
        net_to_owner_gbp: b.net_gbp, estimate_earnings_gbp: null, availability: null },
      "priority", now.getTime(),
    ));
  const value = scopedPendingReview.reduce((sum, row) => sum + netOf(row), 0);
  const monthValue = scopedPendingReview
    .filter((row) => effectiveDate(row)?.slice(0, 7) === monthKey)
    .reduce((sum, row) => sum + netOf(row), 0);

  return {
    month: monthKey,
    count: rentals.length,
    value_gbp: Math.round(value * 100) / 100,
    month_value_gbp: Math.round(monthValue * 100) / 100,
    rentals,
    other_account_new_booking_count: otherAccountNewBookingCount,
  };
}

/**
 * Small, reactive source for the two rental headline metrics. The full stats
 * drawer snapshot does broad reporting reads and can exceed Convex's query
 * time limit; these values need only the confirmed date window and current
 * booking month, so they stay live independently of that snapshot refresh.
 */
async function loadRentalHeadlineStats(
  ctx: QueryCtx,
  accountSlug: string | null,
  now: Date = new Date(),
) {
  useReservationReadModel(ctx);
  const today = londonToday();
  const time = londonTime(now);
  // Rental handovers use London time. The reporting month matches the
  // UTC-based stats drawer and lifetime chart.
  const revenueToday = now.toISOString().slice(0, 10);
  const [year, monthNumber] = revenueToday.split("-").map(Number);
  const monthKey = revenueToday.slice(0, 7);
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const projectionStart = new Date(Date.UTC(year, monthNumber - 4, 1)).toISOString().slice(0, 10);
  // The KPI needs current/ongoing and future rentals plus the short recent
  // history used by month projection. Never scan every confirmed reservation:
  // each indexed date window is capped, and overlap is removed by reservation id.
  const confirmedWindowsRead = Promise.all([
    takeRentalHeadlineWindow(accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_end_date", (q) =>
          q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("end_date", today))
      : ctx.db.query("reservations").withIndex("by_status_end_date", (q) =>
          q.eq("status", "confirmed").gte("end_date", today)), "confirmed end_date"),
    takeRentalHeadlineWindow(accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_return_date", (q) =>
          q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("return_date", today))
      : ctx.db.query("reservations").withIndex("by_status_return_date", (q) =>
          q.eq("status", "confirmed").gte("return_date", today)), "confirmed return_date"),
    takeRentalHeadlineWindow(accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_pickup_date", (q) =>
          q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("pickup_date", projectionStart))
      : ctx.db.query("reservations").withIndex("by_status_pickup_date", (q) =>
          q.eq("status", "confirmed").gte("pickup_date", projectionStart)), "confirmed pickup_date"),
    takeRentalHeadlineWindow(accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_start_date", (q) =>
          q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("start_date", projectionStart))
      : ctx.db.query("reservations").withIndex("by_status_start_date", (q) =>
          q.eq("status", "confirmed").gte("start_date", projectionStart)), "confirmed start_date"),
  ]);
  const [confirmedWindows, websiteUnreturned] = await Promise.all([confirmedWindowsRead, loadUnreturnedWebsiteRentals(ctx, accountSlug)]);
  const allConfirmedRows = mergeConfirmedHeadlineWindows(confirmedWindows);
  const pendingReviewStats = {
    count: 0,
    value_gbp: 0,
    month_value_gbp: 0,
    rentals: [],
    other_account_new_booking_count: 0,
  };
  let confirmedRows = confirmedHeadlineOrder(allConfirmedRows, today);
  if (confirmedRows === null) {
    // A fully tied index key is rare. Retain exact database ordering then.
    const groups = [
      accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_status_end_date", (q) => q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("end_date", today))
        : ctx.db.query("reservations").withIndex("by_status_end_date", (q) => q.eq("status", "confirmed").gte("end_date", today)),
      accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_status_return_date", (q) => q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("return_date", today))
        : ctx.db.query("reservations").withIndex("by_status_return_date", (q) => q.eq("status", "confirmed").gte("return_date", today)),
      accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_status_pickup_date", (q) => q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("pickup_date", projectionStart))
        : ctx.db.query("reservations").withIndex("by_status_pickup_date", (q) => q.eq("status", "confirmed").gte("pickup_date", projectionStart)),
      accountSlug
        ? ctx.db.query("reservations").withIndex("by_account_status_start_date", (q) => q.eq("account_slug", accountSlug).eq("status", "confirmed").gte("start_date", projectionStart))
        : ctx.db.query("reservations").withIndex("by_status_start_date", (q) => q.eq("status", "confirmed").gte("start_date", projectionStart)),
    ];
    const exactGroups = await Promise.all(groups.map((group, index) => takeRentalHeadlineWindow(group, `confirmed tie-break ${index + 1}`)));
    const ordered = new Map<string, (typeof allConfirmedRows)[number]>();
    for (const row of exactGroups.flat()) ordered.set(String(row._id), row);
    confirmedRows = [...ordered.values()];
  }
  const scopedConfirmed = accountSlug
    ? confirmedRows.filter((row) => row.account_slug === accountSlug)
    : confirmedRows;
  const { ongoingRows, upcomingRows } = groupActiveRentals(
    mergeConfirmedHeadlineWindows([scopedConfirmed, websiteUnreturned]),
    today,
    time,
  );
  // Effective revenue date prefers pickup_date, otherwise start_date. Read
  // the current and three trailing months through bounded indexed windows
  // so both the booked total and its projection stay live without waiting
  // for the expensive all-dashboard snapshot.
  // The bounded start-date window already contains every monthly start row.
  // Monthly revenue accepts only confirmed/completed rows; reading cancelled
  // pickup history again cannot contribute to the total or its baseline.
  const confirmedMonthRows = confirmedRows.filter((row) =>
    row.start_date !== undefined && row.start_date >= projectionStart && row.start_date <= monthEnd,
  );
  // Reuse the bounded pickup-date window; fall back to the exact monthly index
  // range only when a fully tied key requires database ordering.
  const reusedPickupRows = confirmedPickupWindow(confirmedRows, projectionStart, monthEnd);
  const [completedMonthRows, confirmedPickupRows, websiteRevenueMonthRows, hyggloCancellationRows] = await Promise.all([
    loadCompletedMonthlyRows(ctx, projectionStart, monthEnd, accountSlug),
    reusedPickupRows ?? takeRentalHeadlineWindow(accountSlug
      ? ctx.db.query("reservations").withIndex("by_account_status_pickup_date", (q) =>
          q.eq("account_slug", accountSlug).eq("status", "confirmed")
            .gte("pickup_date", projectionStart).lte("pickup_date", monthEnd))
      : ctx.db.query("reservations").withIndex("by_status_pickup_date", (q) =>
          q.eq("status", "confirmed").gte("pickup_date", projectionStart).lte("pickup_date", monthEnd)),
      "confirmed monthly pickup_date"),
    loadWebsiteMonthlyRows(ctx, projectionStart, monthEnd, accountSlug),
    loadHyggloCancellationMonthlyRows(ctx, projectionStart, monthEnd, accountSlug),
  ]);
  const pickupMonthRows: ReservationRow[] = [...confirmedPickupRows, ...completedMonthRows.pickupRows].sort((a, b) =>
    (a.pickup_date ?? "").localeCompare(b.pickup_date ?? "") || a._creationTime - b._creationTime,
  );
  const monthRowsById = new Map<string, ReservationRow>();
  for (const row of [...confirmedMonthRows, ...completedMonthRows.startRows, ...pickupMonthRows, ...websiteRevenueMonthRows, ...hyggloCancellationRows]) {
    if (!accountSlug || row.account_slug === accountSlug) monthRowsById.set(row._id, row);
  }
  const projectionRows = Array.from(monthRowsById.values());
  const monthly = realisedMonthRevenue(projectionRows, monthKey, accountSlug);
  const projectionInputs = rentalMonthProjectionInputs(projectionRows, revenueToday, accountSlug);
  const projection = projectCurrentMonth(projectionInputs);
  const remainingDays = projectionInputs.daysInMonth - projectionInputs.daysElapsed;
  const elapsedCalendarDays = Number(revenueToday.slice(-2));
  const earnedThisMonth = monthly.rentals
    .filter((row) => {
      const date = effectiveDate(row);
      return date !== undefined && date <= revenueToday && isPostPickupRental(row);
    })
    .reduce((sum, row) => sum + netOf(row), 0);
  const claimRows = accountSlug
    ? await ctx.db.query("insurance_claims")
        .withIndex("by_account", (q) => q.eq("account_slug", accountSlug)).collect()
    : await ctx.db.query("insurance_claims").collect();
  const claimsThisMonth = claimRows.reduce((sum, claim) => {
    const payout = claimRevenuePayout(claim);
    return claim.credited_to_month === monthKey && payout > 0
      ? sum + payout
      : sum;
  }, 0);
  // The direct dashboard can show a count without exposing booking IDs or
  // customer details. Individual review links remain owner-only.
  const websiteStockReviews = accountSlug === null || accountSlug === "dbcinema_web"
    ? await ctx.db.query("website_stock_review_alerts").withIndex("by_updated", q => q).take(21)
    : [];
  // The confirmed income total includes payouts credited to the month once.
  const confirmedRevenue = Math.round((monthly.netGbp + claimsThisMonth) * 100) / 100;
  const earnedRevenue = Math.round((earnedThisMonth + claimsThisMonth) * 100) / 100;
  const activeRentals = [...ongoingRows.map((row) => ({ row, kind: "ongoing" as const })),
    ...upcomingRows.map((row) => ({ row, kind: "upcoming" as const }))]
    .map(({ row, kind }) => {
      const websiteKit = websiteActiveKit(row);
      const handover = reservationOuterHandover(row);
      const rowAny = row as typeof row & { hygglo_items?: Array<{ name?: string; qty?: number }> };
      const names = Array.isArray(rowAny.hygglo_items)
        ? rowAny.hygglo_items.filter((item) => item?.name && !/insurance/i.test(item.name)).map((item) =>
            item.qty && item.qty > 1 ? `${item.name} ×${item.qty}` : item.name as string)
        : ((row.items ?? []).map((item) => item.item_name).filter(Boolean));
      const summary = names.join(", ") || "(no item)";
      return {
        reservation_id: row.v1_rental_id ?? row.hygglo_order_id ?? row._id,
        calendar_reservation_id: row._id,
        renter_name: row.renter_name ?? null,
        account_slug: row.account_slug ?? "",
        start_date: row.start_date ?? null,
        end_date: row.end_date ?? null,
        ...handover,
        website_handover_attention: websiteHandoverAttention(row, handover, today, time),
        items: names,
        item_names_summary: summary,
        item_image_tiles: [] as Array<{ image_url: string; name: string; names_in_group: string[]; qty: number }>,
        extra_text_items: [] as string[],
        photo_url: null,
        master_image_url: null,
        ...(websiteKit ?? {}),
        duration_days: row.duration_days ?? (row.start_date && row.end_date ? inclusiveRentalDays(row.start_date, row.end_date) : null),
        net_gbp: row.net_to_owner_gbp ?? null,
        order_step: row.order_step ?? null,
        site_verification: row.account_slug === "dbcinema_web" && row.site_verification
          ? { approved: row.site_verification.approved, documentsApproved: row.site_verification.documentsApproved, status: row.site_verification.status }
          : null,
        site_stock_review: row.account_slug === "dbcinema_web" && row.site_stock_review === true,
        kind,
        is_ongoing: kind === "ongoing",
      };
    }).slice(0, 30);

  return {
    website_stock_review: { count: Math.min(20, websiteStockReviews.length), hasMore: websiteStockReviews.length > 20 },
    active: {
      total: ongoingRows.length + upcomingRows.length,
      ongoing_count: ongoingRows.length,
      upcoming_count: upcomingRows.length,
      pending_review_count: pendingReviewStats.count,
      pending_review_value_gbp: pendingReviewStats.value_gbp,
      pending_review_rentals: pendingReviewStats.rentals,
      other_account_new_booking_count: pendingReviewStats.other_account_new_booking_count,
      rentals: activeRentals,
    },
    monthly: {
      month: monthKey,
      confirmed_revenue: confirmedRevenue,
      claims_value_gbp: Math.round(claimsThisMonth * 100) / 100,
      pending_review_value_gbp: pendingReviewStats.month_value_gbp,
      projected: projection.projected,
      target_gbp: projection.target,
      pct_of_target: pctOfTarget(confirmedRevenue, projection.target),
      expected_additional_gbp: Math.max(0, projection.projected - confirmedRevenue),
      committed_gbp: projection.committed,
      projection_basis: projection.basis,
      baseline_gbp: projection.target,
      days_remaining: Math.max(0, projectionInputs.daysInMonth - elapsedCalendarDays),
      days_in_month: projectionInputs.daysInMonth,
      days_elapsed: elapsedCalendarDays,
      avg_daily_rate: elapsedCalendarDays > 0 ? Math.round((earnedRevenue / elapsedCalendarDays) * 100) / 100 : 0,
      current_earnings: earnedRevenue,
    },
    generatedAt: now.getTime(),
  };
}

export const getRentalHeadlineStats = query({
  args: { accountSlug: v.union(v.string(), v.null()) },
  handler: async (ctx, { accountSlug }) => {
    const now = new Date();
    const [headline, pending] = await Promise.all([
      loadRentalHeadlineStats(ctx, accountSlug, now),
      loadPendingReviewHeadlineStats(ctx, accountSlug, now),
    ]);
    return {
      ...headline,
      active: {
        ...headline.active,
        pending_review_count: pending.count,
        pending_review_value_gbp: pending.value_gbp,
        pending_review_rentals: pending.rentals,
        other_account_new_booking_count: pending.other_account_new_booking_count,
      },
      monthly: { ...headline.monthly, pending_review_value_gbp: pending.month_value_gbp },
    };
  },
});

export const getRentalHeadlineCoreStats = query({
  args: { accountSlug: v.union(v.string(), v.null()) },
  handler: (ctx, { accountSlug }) => loadRentalHeadlineStats(ctx, accountSlug),
});

export const getRentalPendingReviewStats = query({
  args: { accountSlug: v.union(v.string(), v.null()) },
  handler: (ctx, { accountSlug }) => loadPendingReviewHeadlineStats(ctx, accountSlug),
});

/** Recheck only the cached verification rows shown in the open Active Rentals drawer. */
export const getActiveVerificationStates = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    reservationIds: v.array(v.id("reservations")),
  },
  handler: async (ctx, { accountSlug, reservationIds }) => {
    if (reservationIds.length > ACTIVE_RENTAL_DRAWER_LIMIT) {
      throw new Error("Too many Active Rentals verification rows");
    }
    const ids = [...new Set(reservationIds)];
    return Promise.all(ids.map(async (reservationId) => {
      const row = await ctx.db.get(reservationId);
      if (!row || (accountSlug !== null && row.account_slug !== accountSlug)
        || row.status !== "pending_review" || !isPendingVerification(row)
        || (row.account_slug === "dbcinema_web" && row.booking_status !== undefined
          && row.booking_status !== "pending_verification")) {
        return { reservationId, pending: false as const };
      }

      // Payment and verification can need follow-up after the website has released the kit.
      // An explicitly empty physical allocation supersedes any item names or images from the snapshot.
      const kit = websiteActiveKit(row);
      const verification = row.site_verification;
      return {
        reservationId,
        pending: true as const,
        website: row.account_slug === "dbcinema_web" ? {
          ...reservationOuterHandover(row),
          ...(kit ?? {}),
          site_verification: verification ? {
            approved: verification.approved,
            documentsApproved: verification.documentsApproved,
            status: verification.status,
          } : null,
          site_stock_review: row.site_stock_review === true,
        } : null,
      };
    }));
  },
});

/** Related bookings are owner-only presentation data. Each booking keeps its own actions. */
export const getActiveWebsiteBookingGroups = query({
  args: { reservationIds: v.array(v.id("reservations")) },
  handler: async (ctx, { reservationIds }) => {
    await requireOwner(ctx, true);
    if (reservationIds.length > ACTIVE_RENTAL_DRAWER_LIMIT * 2) throw Error("Too many Website bookings");
    const rows = await Promise.all([...new Set(reservationIds)].map(id => ctx.db.get(id)));
    type Group = { account: string; ids: Doc<"reservations">["_id"][]; windows: ReturnType<typeof websiteHireWindows> };
    let groups: Group[] = [];
    const countedBookings = new Set<string>();
    for (const row of rows) {
      if (!row || row.account_slug !== "dbcinema_web" || !row.hygglo_order_id || countedBookings.has(row.hygglo_order_id) ||
        !["confirmed", "active", "pending_verification"].includes(row.booking_status ?? "") || !isInventoryCommittedWithDates(row)) continue;
      const account = row.site_verification?.accountId;
      if (!account) continue;
      const windows = websiteHireWindows(row);
      if (!windows.length) continue;
      countedBookings.add(row.hygglo_order_id);
      const matches = groups.filter(group => group.account === account && windows.some(a =>
        group.windows.some(b => a.start < b.end && b.start < a.end)));
      const merged = new Set(matches);
      groups = groups.filter(group => !merged.has(group));
      groups.push({ account, ids: [...matches.flatMap(group => group.ids), row._id], windows: [...matches.flatMap(group => group.windows), ...windows] });
    }
    return groups.filter(group => group.ids.length > 1).map(group => group.ids);
  },
});

export const __service_getStatsDrawerData = internalQueryOf(getStatsDrawerData);
