import { deleteWebsiteCashTiming, parseWebsiteCashTiming, syncWebsiteCashTiming } from "./lib/websiteCashTiming";
import { deleteRevenueReservation, insertRevenueReservation, patchRevenueReservation } from "./lib/reservation_revenue";
import { deleteWeeklyMetric } from "./lib/weekly_input_cache";
import { parseWebsiteVerification, type WebsiteVerification } from "./lib/websiteVerification";
import { applyReservationEarningsChanges, getEarningsContribution, type EarningsContributionChange } from "./mv/earnings_by_period";
/**
 * DB Cinema WEB profile sync (2026-06-25).
 *
 * Pulls the db-cinema-v2 storefront's OWN paid bookings up into RMv2 as
 * reservations under account_slug="dbcinema_web", so the website's rentals show
 * up exactly like the Hygglo accounts: ongoing/upcoming rentals, the calendar,
 * per-item availability, and revenue. Mirror-image of the sync that already
 * pushes Hygglo availability DOWN into the storefront.
 *
 *   syncDbcinemaWeb (internalAction) — fetches the storefront's bookings feed
 *     (rmv2_sync:forRmv2SyncPage, token-guarded) over Convex's HTTP query API and
 *     hands them to the upsert mutation.
 *   upsertSiteBookingsBatch (internalMutation) — maps each booking's decomposed
 *     Hygglo product IDs to RMv2 items (via the dbcinema hygglo_product_index),
 *     writing expanded_items/resolved_items so availability + conflict detection
 *     count the website rentals against the SAME physical stock as Hygglo.
 *
 * The storefront's reconciled cash receipt supplies direct revenue.
 * Account credit is recorded separately and isn't collected cash.
 *
 * Cron: every 30 min (convex/crons.ts). Env required on Convex prod:
 *   DBCINEMA_CONVEX_URL   (e.g. https://veracious-wombat-196.convex.cloud)
 *   DBCINEMA_ADMIN_TOKEN  (the storefront's ADMIN_TOKEN)
 */
import { syncWebsiteCases, validateWebsiteCases } from "./lib/websiteCases";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { computePollHash } from "./hygglo";
import { queueNotificationEvents } from "./notifications";
import { websiteWindowUnits } from "./lib/reservations/itemUnits";
import { buildConfirmedBookingNotificationCopy } from "./lib/notification_events";
import { rentalTimeChangedEvent, syncRentalReminders } from "./lib/rental_timing_notifications";
import { dateTransferBlocksOrdinaryMirror, processDateStockTransfer, type DateStockTransferAcknowledgement } from "./dbcinema_shared_stock";

const upsertBatchRef = internal.sync_dbcinema_web.upsertSiteBookingsBatch;

/** Apply rows in one write; on failure, bisect so only the failing rows are skipped. */
export async function applyIsolated<T>(rows: T[], apply: (rows: T[]) => Promise<void>, skip: (row: T, error: unknown) => void): Promise<void> {
  try {
    await apply(rows);
  } catch (error) {
    if (!rows.length) throw error;
    if (rows.length === 1) return skip(rows[0], error);
    const half = Math.floor(rows.length / 2);
    await applyIsolated(rows.slice(0, half), apply, skip);
    await applyIsolated(rows.slice(half), apply, skip);
  }
}

function londonCalendarDate(timestamp: number): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

const WEB_SLUG = "dbcinema_web";
// The storefront's gear is DB Cinema's gear; its product IDs live in the
// hygglo_product_index under the "dbcinema" Hygglo account.
const STOCK_ACCOUNT = "dbcinema";
const SITE_PROJECTION_VERSION = 7;

type WebsiteRentalRevenue = NonNullable<Doc<"reservations">["site_rental_revenue"]>;
function websiteRentalRevenue(input: unknown): WebsiteRentalRevenue {
  const unavailable = { version: 1, currency: "GBP", complete: false } as const;
  if (!input || typeof input !== "object") return unavailable;
  const { version, currency, complete, cashPence, creditPence } = input as Record<string, unknown>;
  if (version !== 1 || currency !== "GBP" || complete !== true ||
      typeof cashPence !== "number" || !Number.isSafeInteger(cashPence) || cashPence < 0 ||
      typeof creditPence !== "number" || !Number.isSafeInteger(creditPence) || creditPence < 0) return unavailable;
  return { version, currency, complete, cashPence, creditPence };
}

function websitePaymentDate(paidAt: number | null | undefined) {
  if (typeof paidAt !== "number" || !Number.isSafeInteger(paidAt) || paidAt <= 0 ||
      paidAt > 8_640_000_000_000_000) return undefined;
  const date = londonCalendarDate(paidAt);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

type SiteUnit = { hyggloProductId: number; qty: number };
type SiteLine = { title: string; qty: number; start: number; end: number; units: SiteUnit[]; listingId?: string; imageUrl?: string | null };
type SiteBooking = {
  id: string;
  revision?: number;
  verification?: WebsiteVerification;
  status: string;
  checkoutPaidAt?: number | null;
  paidPendingTimestampInvalid?: boolean;
  paymentEvidence?: unknown;
  rentalRevenue?: unknown;
  rentalCashTiming?: unknown;
  customerName: string | null;
  customerEmail: string | null;
  fulfilment: string;
  deliveryLegs?: "one_way" | "round_trip" | null;
  pickupTime: string | null;
  returnTime: string | null;
  start: number;
  end: number;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  depositAmount: number;
  total: number;
  currency: string;
  createdAt: number;
  lineItems: SiteLine[];
  damageCases?: import("./lib/websiteCases").WebsiteCase[];
  dateStockTransfer?: unknown;
  stockReconciliation?: unknown;
  stockApplicationReceipt?: unknown;
  physicalReservations?: Array<{rmv2ItemId: string | null; listingId?: string | null; hyggloProductId?: number | null; qty: number; start: number; end: number; pickupTime?: string | null; returnTime?: string | null; endExclusive?: boolean; stockWindowVersion?: number; turnaroundBufferMinutes?:number; pickupDate?:string; returnDate?:string}>;
};

export const syncDbcinemaWeb = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; reason?: string; upserted?: number; mapped_units?: number; unmapped_units?: number; conflicting_revisions?: number; failed_bookings?: number; failures?: Array<{ id: string; reason: string }> }> => {
    const url = process.env.DBCINEMA_CONVEX_URL;
    const token = process.env.DBCINEMA_ADMIN_TOKEN;
    if (!url || !token) {
      console.error("[dbcinema_web sync] missing DBCINEMA_CONVEX_URL / DBCINEMA_ADMIN_TOKEN");
      return { ok: false, reason: "missing_config" };
    }
    let cursor: string | null = null;
    let upserted = 0, mapped_units = 0, unmapped_units = 0, conflicting_revisions = 0, failed_bookings = 0;
    const failures: Array<{ id: string; reason: string }> = [];
    // One bad or conflicting booking must not stop unrelated bookings and
    // financial reviews from syncing. Keep the revision fence on every write.
    const skip = (row: unknown, error: unknown) => {
      const id = String((row as { id?: unknown } | null)?.id ?? "unknown");
      if (error instanceof Error && error.message.includes("Conflicting website rental revision")) {
        conflicting_revisions++;
        console.warn("[dbcinema_web sync] conflicting revision requires review", id);
        return;
      }
      failed_bookings++;
      const reason = error instanceof Error ? error.message.slice(0, 200) : "unknown_error";
      if (failures.length < 20) failures.push({ id, reason });
      console.error("[dbcinema_web sync] booking skipped", id, reason);
    };
    const applyPage = (bookings: SiteBooking[]) => applyIsolated(bookings, async (rows) => {
      const res = await ctx.runMutation(upsertBatchRef, { bookings: rows, reconcile: false });
      upserted += res.upserted; mapped_units += res.mapped_units; unmapped_units += res.unmapped_units;
    }, skip);
    try {
      for (let page = 0; page < 100; page++) {
        const resp = await fetch(`${url.replace(/\/$/, "")}/api/query`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: "rmv2_sync:forRmv2SyncPage",
            args: { token, paginationOpts: { cursor, numItems: 100 } },
            format: "json",
          }),
          signal: AbortSignal.timeout(20000),
        });
        const json = (await resp.json()) as { status?: string; value?: unknown; errorMessage?: string };
        if (json.status !== "success") {
          console.error("[dbcinema_web sync] storefront query failed:", json.errorMessage ?? json.status);
          return { ok: false, reason: "query_failed" };
        }
        const payload = json.value as { authorized?: boolean; bookings?: SiteBooking[]; stockReviewFinancial?: unknown[]; isDone?: boolean; continueCursor?: string };
        if (!resp.ok || !payload?.authorized || !Array.isArray(payload.bookings) || typeof payload.isDone !== "boolean") return { ok: false, reason: "invalid_feed" };
        if (payload.stockReviewFinancial !== undefined && !Array.isArray(payload.stockReviewFinancial)) return { ok: false, reason: "invalid_feed" };
        await applyPage(payload.bookings);
        if (payload.stockReviewFinancial?.length)
          await applyIsolated(payload.stockReviewFinancial, async (facts) => {
            await ctx.runMutation((internal as any).sync_dbcinema_web.upsertStockReviewFinancialBatch, { facts });
          }, skip);
        if (payload.isDone) return { ok: true, upserted, mapped_units, unmapped_units, conflicting_revisions, failed_bookings, failures };
        if (!payload.continueCursor || payload.continueCursor === cursor) return { ok: false, reason: "invalid_cursor" };
        cursor = payload.continueCursor;
      }
      return { ok: false, reason: "page_limit" };
    } catch (err) {
      console.error("[dbcinema_web sync] fetch error:", err instanceof Error ? err.message : err);
      return { ok: false, reason: "fetch_error" };
    }
  },
});

/**
 * db-cinema-v2 booking.status → RMv2 reservation status.
 *
 * Explicit and total over the storefront's status union (see its schema:
 * pending_payment | confirmed | active | returned | cancelled). Anything NOT in
 * this map is skipped rather than defaulted — `pending_payment` is an unpaid
 * cart, and silently defaulting it to "confirmed" would invent a rental that
 * blocks real availability. Previously only `returned` was special-cased and
 * EVERYTHING else fell through to "confirmed"; that was safe only because the
 * bulk feed pre-filtered to paid statuses, which the webhook deliberately does
 * not (2026-08-18).
 */
const SITE_STATUS_MAP: Record<string, "confirmed" | "completed" | "cancelled" | "pending_review"> = {
  pending_verification: "pending_review", // paid checkout awaiting website verification/confirmation
  confirmed: "confirmed", // paid, not yet collected → upcoming
  active: "confirmed", // out with the customer (order_step DELIVERED)
  returned: "completed", // back → historical revenue
  cancelled: "cancelled", // retired — must not show as a phantom upcoming
};

async function ensureWebsiteAccount(ctx: MutationCtx) {
  const account = await ctx.db.query("accounts").withIndex("by_slug", q => q.eq("slug", WEB_SLUG)).first();
  if (!account) await ctx.db.insert("accounts", { slug: WEB_SLUG, display_name: "DB Cinema Web",
    notes: "DB Cinema's direct rental website (db-cinema-v2 storefront).", created_at: Date.now(), updated_at: Date.now() });
}

/** Apply money-only observations without changing or releasing the saved stock allocation. */
export const upsertStockReviewFinancialBatch = internalMutation({
  args: { facts: v.array(v.any()) },
  handler: async (ctx, { facts }) => {
    if (facts.length > 100) throw Error("Stock-review financial pages are limited to 100 rentals");
    if (facts.length) await ensureWebsiteAccount(ctx);
    let updated = 0;
    const changes: EarningsContributionChange[] = [];
    for (const fact of facts) {
      if (!fact || typeof fact.id !== "string" || !fact.id || fact.status !== "pending_verification" ||
          !Number.isSafeInteger(fact.revision) || fact.revision <= 0) throw Error("Invalid stock-review financial observation");
      const alert = await ctx.db.query("website_stock_review_alerts").withIndex("by_booking", q => q.eq("bookingId", fact.id)).unique();
      if (alert && fact.revision < alert.revision) continue;
      const rows = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", fact.id)).collect();
      const candidates = rows.filter(row => row.account_slug === WEB_SLUG);
      if (candidates.length > 1) throw Error("Duplicate website mirrors require review");
      const receipt = websiteRentalRevenue(fact.rentalRevenue);
      const timing = parseWebsiteCashTiming(fact.rentalCashTiming, receipt.complete ? receipt.cashPence : undefined);
      const revenueDate = timing?.dated.find(day => day.receivedPence > 0)?.date;
      if (!candidates.length) {
        // A real paid rental can be reported without inventing a stock claim.
        // This explicitly financial-only row has no dates, equipment or stock
        // windows; an ordinary, newer mirror replaces it after review.
        const fields = { account_slug: WEB_SLUG, hygglo_order_id: fact.id, status: "pending_review", booking_status: "pending_verification",
          order_step: "VERIFIED", is_obsolete: false, site_stock_review: true, site_financial_only: true,
          site_review_financial_revision: fact.revision, site_revision: 0, site_rental_revenue: receipt,
          net_to_owner_gbp: receipt.complete ? receipt.cashPence / 100 : undefined, revenue_date: revenueDate,
          renter_name: "Website rental · stock review", items: [], resolved_items: [], expanded_items: [], site_item_windows: [],
          source_filter: "dbcinema_web_site", created_at: Date.now() };
        const reservationId = await insertRevenueReservation(ctx, fields as never);
        const after = getEarningsContribution(fields);
        if (after) changes.push({ before: null, after });
        if (await syncWebsiteCashTiming(ctx, reservationId, fact.revision, timing)) updated++;
        if (!alert) await ctx.db.insert("website_stock_review_alerts", { bookingId: fact.id, revision: fact.revision, reservationId, createdAt: Date.now(), updatedAt: Date.now() });
        else await ctx.db.patch(alert._id, { revision: fact.revision, reservationId, updatedAt: Date.now() });
        updated++;
        continue;
      }
      const mine = candidates[0];
      // A full mirror proven by its paid allocation at this revision already
      // shows the rental; a money-only fact for the same revision adds nothing.
      const fullMirrorCovers = mine.site_financial_only !== true && (mine.site_item_windows?.length ?? 0) > 0 &&
        fact.revision <= (mine.site_revision ?? 0);
      if (fullMirrorCovers || fact.revision < (mine.site_revision ?? 0) || fact.revision < (mine.site_review_financial_revision ?? 0) ||
          await dateTransferBlocksOrdinaryMirror(ctx, fact.id, fact.revision, mine.site_revision ?? 0)) continue;
      const fields = {
        booking_status: "pending_verification", site_stock_review: true, site_review_financial_revision: fact.revision,
        site_rental_revenue: receipt, net_to_owner_gbp: receipt.complete ? receipt.cashPence / 100 : undefined,
        revenue_date: revenueDate,
        // Never allow an older, fully approved mirror to authorize collection
        // while the website reports unresolved stock.
        ...(mine.site_verification ? { site_verification: { ...mine.site_verification, approved: false } } : {}),
      };
      const savedReceipt = mine.site_rental_revenue;
      const sameReceipt = !!savedReceipt && savedReceipt.version === receipt.version &&
        savedReceipt.currency === receipt.currency && savedReceipt.complete === receipt.complete &&
        (!receipt.complete || savedReceipt.complete && savedReceipt.cashPence === receipt.cashPence &&
          savedReceipt.creditPence === receipt.creditPence);
      if (fact.revision === mine.site_review_financial_revision &&
          (mine.booking_status !== fields.booking_status || mine.site_stock_review !== true || !sameReceipt ||
           mine.net_to_owner_gbp !== fields.net_to_owner_gbp || mine.revenue_date !== fields.revenue_date))
        throw Error("Conflicting stock-review financial revision");
      const before = getEarningsContribution(mine);
      const after = getEarningsContribution({ ...mine, ...fields });
      if (fact.revision !== mine.site_review_financial_revision) {
        await patchRevenueReservation(ctx, mine._id, fields);
        if (before?.date !== after?.date || before?.revenue !== after?.revenue) changes.push({ before, after });
        updated++;
      }
      if (!alert) await ctx.db.insert("website_stock_review_alerts", { bookingId: fact.id, revision: fact.revision, reservationId: mine._id, createdAt: Date.now(), updatedAt: Date.now() });
      else if (fact.revision > alert.revision || alert.reservationId !== mine._id)
        await ctx.db.patch(alert._id, { revision: fact.revision, reservationId: mine._id, updatedAt: Date.now() });
      if (await syncWebsiteCashTiming(ctx, mine._id, fact.revision, timing)) updated++;
    }
    if (updated) await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, { accounts: [WEB_SLUG] });
    await applyReservationEarningsChanges(ctx, changes);
    return { updated };
  },
});

export const upsertSiteBookingsBatch = internalMutation({
  // reconcile: when false, SKIP the "cancel anything missing from the feed"
  // sweep. The event-driven webhook pushes ONE booking, so reconciling against
  // it would cancel every other web reservation. Paged pulls also pass false; cancellations arrive as explicit records.
  args: { bookings: v.array(v.any()), reconcile: v.optional(v.boolean()) },
  handler: async (ctx, { bookings, reconcile }) => {
    // Both the full mirror and financial-only path share this account.
    await ensureWebsiteAccount(ctx);

    // Build product_id → item composition for the dbcinema account.
    //
    // listing_resolution_override is audit-authoritative and WINS over the
    // index everywhere else in the system; reading the index alone here made
    // website bookings resolve to gear the audit had already corrected (e.g.
    // "DJI Avata 2" → DJI Mavic 3 Pro). An override may expand to several
    // components with their own quantities, so this is a list, not one item.
    // An override with zero components means "nothing in master inventory
    // backs this listing" (DANIEL RULE 18) — it must hold nothing, and is
    // counted separately from a genuinely unmapped product.
    const productIds = new Set<number>();
    const itemIds = new Set<string>();
    for (const booking of bookings as SiteBooking[]) {
      for (const line of booking?.lineItems ?? []) {
        for (const unit of line.units ?? []) if (Number.isFinite(unit?.hyggloProductId)) productIds.add(unit.hyggloProductId);
      }
      for (const window of booking?.physicalReservations ?? []) if (window?.rmv2ItemId) itemIds.add(String(window.rmv2ItemId));
      for (const damage of booking?.damageCases ?? []) if (damage?.rmv2ItemId) itemIds.add(String(damage.rmv2ItemId));
    }
    const components = new Map<number, Array<{ item_id: Id<"items">; qty: number }>>();
    for (const productId of productIds) {
      const override = await ctx.db.query("listing_resolution_override")
        .withIndex("by_account_product", (q) => q.eq("account_slug", STOCK_ACCOUNT).eq("product_id", productId))
        .first();
      if (override) {
        components.set(productId, override.components.map((component) => ({ item_id: component.item_id, qty: component.qty })));
        for (const component of override.components) itemIds.add(String(component.item_id));
        continue;
      }
      const indexed = await ctx.db.query("hygglo_product_index")
        .withIndex("by_account_product", (q) => q.eq("account_slug", STOCK_ACCOUNT).eq("product_id", productId))
        .first();
      if (!indexed) continue;
      components.set(productId, [{ item_id: indexed.item_id, qty: 1 }]);
      itemIds.add(String(indexed.item_id));
    }
    const itemById = new Map<string, Doc<"items">>();
    for (const id of itemIds) {
      const item = await ctx.db.get(id as Id<"items">);
      if (item) itemById.set(String(item._id), item);
    }
    const describe = (item_id: Id<"items">, qty: number) => {
      const it = itemById.get(String(item_id));
      return {
        item_id,
        qty,
        name: it?.name_canonical ?? "item",
        image_url: it?.image_url ?? null,
      };
    };
    const pidToItems = new Map<number, Array<ReturnType<typeof describe>>>();
    for (const [productId, parts] of components) {
      pidToItems.set(productId, parts.map((part) => describe(part.item_id, part.qty)));
    }

    const receipts: Array<{
      bookingId: string; receivedRevision: number; appliedRevision: number | null;
      outcome: "applied" | "unchanged" | "stale" | "ignored" | "date_transfer_prepared" | "date_transfer_aborted";
      reason?: string; dateStockTransferAcknowledgement?: DateStockTransferAcknowledgement;
    }> = [];
    let upserted = 0;
    let skipped = 0;
    let mappedUnits = 0;
    let unmappedUnits = 0;
    // Units whose listing is deliberately backed by no inventory (RULE 18).
    let marketingUnits = 0;
    let revenueProjectionChanged = false;
    const earningsChanges: EarningsContributionChange[] = [];
    let handoverMethodsChanged = false;
    const incomingIds = new Set(
      (bookings as SiteBooking[]).map((b) => b?.id).filter(Boolean),
    );

    for (const raw of bookings as SiteBooking[]) {
      const b = raw;
      if (!b || !b.id || !Number.isFinite(b.start) || !Number.isFinite(b.end) || b.end < b.start) continue;
      if (b.revision !== undefined && (!Number.isSafeInteger(b.revision) || b.revision < 0)) throw Error("Invalid website rental revision");
      // Paid lifecycle + authenticated approval → RMv2 status and next action (so due-returns / Return Hub / the
      // ongoing-vs-upcoming split treat web rentals like Hygglo ones).
      // Unknown / non-actionable (pending_payment) → skip, never default.
      const sourceStatus = SITE_STATUS_MAP[b.status];
      if (!sourceStatus) {
        skipped++;
        if (b.status === "pending_payment") receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: null, outcome: "ignored", reason: "unpaid" });
        continue;
      }
      // Older pending rows can predate the authoritative checkout timestamp.
      // Report only that booking for reconciliation and keep its existing stock
      // and reservation intact, including when a full feed is reconciled.
      if (b.status === "pending_verification" && b.checkoutPaidAt == null &&
          b.paymentEvidence === undefined && b.paidPendingTimestampInvalid !== true) {
        skipped++;
        receipts.push({
          bookingId: b.id,
          receivedRevision: b.revision ?? 0,
          appliedRevision: null,
          outcome: "ignored",
          reason: "stock_reconciliation_needs_review",
        });
        continue;
      }
      const verification = parseWebsiteVerification(b.verification);
      // A pending-verification marker alone is not evidence of payment or
      // stock. Require the website's paid receipt and its exact stock ledger;
      // never invent an allocation from the current catalogue for this state.
      if (b.status === "pending_verification" && (!Number.isSafeInteger(b.checkoutPaidAt) || b.checkoutPaidAt! <= 0 || verification?.provider !== "didit" || !Array.isArray(b.physicalReservations) || (verification.status !== "rejected" && b.physicalReservations.length === 0))) {
        throw Error("Paid website verification hold requires a receipt and physical allocation ledger");
      }
      // Payment and document approval are separate. A scheduled pickup hold is
      // a collection requirement, not a reason to invent failed verification.
      const documentsApproved = verification?.documentsApproved ?? verification?.approved ?? false;
      const status = b.status === "confirmed" && !documentsApproved ? "pending_review" : sourceStatus;
      if (b.damageCases !== undefined) validateWebsiteCases(b.damageCases);
      const startISO = new Date(b.start).toISOString().slice(0, 10);
      const endISO = new Date(b.end).toISOString().slice(0, 10);
      let revenueReceipt = websiteRentalRevenue(b.rentalRevenue);
      const cashTiming = parseWebsiteCashTiming(b.rentalCashTiming, revenueReceipt.complete ? revenueReceipt.cashPence : undefined);
      const revenueDate = ["confirmed", "active", "returned", "pending_verification", "cancelled"].includes(b.status)
        ? websitePaymentDate(b.checkoutPaidAt) : undefined;
      const order_step =
        b.status === "active" ? "DELIVERED"
        : b.status === "returned" ? "REVIEWED"
        : b.status === "pending_verification" ? "VERIFIED"
        : b.status === "confirmed" ? documentsApproved ? "BOOKED_AFTER_VERIFIED" : "VERIFIED"
        : undefined;

      // Decompose to physical RMv2 items so availability/conflict count these.
      const byItem = new Map<string, { item_id: Id<"items">; name: string; qty: number; image_url: string | null }>();
      // Per Hygglo-product accumulation, so we can emit hygglo_items — the path
      // the dashboard's image resolver actually reads for per-rental thumbnails.
      const byProduct = new Map<number, { name: string; image_url: string | null; qty: number }>();
      const linePhotoByItem = new Map<string, string>();
      for (const li of b.lineItems ?? []) {
        for (const u of li.units ?? []) {
          const hits = pidToItems.get(u.hyggloProductId);
          if (!hits) {
            unmappedUnits++;
            continue;
          }
          if (hits.length === 0) {
            // Deliberately backed by nothing (marketing-only listing).
            marketingUnits++;
            continue;
          }
          mappedUnits++;
          for (const hit of hits) {
            const qty = u.qty * hit.qty;
            const cur = byItem.get(String(hit.item_id));
            if (cur) cur.qty += qty;
            else byItem.set(String(hit.item_id), { item_id: hit.item_id, name: hit.name, qty, image_url: hit.image_url });
          }
          // The per-product row keeps the listing's own identity for thumbnails;
          // it is named after the first component of the mapping.
          const head = hits[0];
          const pcur = byProduct.get(u.hyggloProductId);
          if (pcur) pcur.qty += u.qty;
          else byProduct.set(u.hyggloProductId, { name: head.name, image_url: head.image_url, qty: u.qty });
        }
      }
      let site_item_windows: Array<{item_id: Id<"items">; qty:number; start:number; end:number; pickupTime?:string|null; returnTime?:string|null; endExclusive?:boolean; stockWindowVersion?:number; turnaroundBufferMinutes?:number; pickupDate?:string; returnDate?:string}> | undefined;
      if (b.physicalReservations !== undefined) {
        if (!Array.isArray(b.physicalReservations)) throw Error("Invalid website physical reservation ledger");
        site_item_windows = b.physicalReservations.map(w => {
          if (!w.rmv2ItemId || !itemById.has(w.rmv2ItemId)) throw Error("Website equipment needs a canonical master inventory mapping");
          if (!Number.isSafeInteger(w.qty) || w.qty <= 0 || !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.end < w.start) throw Error("Invalid website equipment window");
          for (const time of [w.pickupTime, w.returnTime]) if (time != null && (typeof time !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))) throw Error("Invalid website equipment time");
          for(const date of [w.pickupDate,w.returnDate])if(date!==undefined&&(typeof date!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date+"T00:00:00Z"))||new Date(date+"T00:00:00Z").toISOString().slice(0,10)!==date))throw Error("Invalid website equipment date");
          if(w.pickupDate&&w.returnDate&&w.returnDate<w.pickupDate)throw Error("Invalid website equipment date order");
          if(w.turnaroundBufferMinutes!==undefined&&w.turnaroundBufferMinutes!==0&&w.turnaroundBufferMinutes!==60)throw Error("Invalid website turnaround buffer");
          if(w.endExclusive===true && (w.stockWindowVersion!==2 || w.end<=w.start))throw Error("Invalid exact website stock window");
          return { ...(w.endExclusive===true?{endExclusive:true,stockWindowVersion:2,...(w.turnaroundBufferMinutes!==undefined?{turnaroundBufferMinutes:w.turnaroundBufferMinutes}:{})}:{}), ...(w.pickupDate!==undefined?{pickupDate:w.pickupDate}:{}),...(w.returnDate!==undefined?{returnDate:w.returnDate}:{}), item_id: w.rmv2ItemId as Id<"items">, qty:w.qty, start:w.start, end:w.end, ...(w.pickupTime !== undefined ? {pickupTime:w.pickupTime} : {}), ...(w.returnTime !== undefined ? {returnTime:w.returnTime} : {}) };
        });
        byItem.clear();
        byProduct.clear();
        // A website line's own photo is item-specific only when its listing
        // backs exactly one physical item; kit shots never label a single item.
        const listingItems = new Map<string, Set<string>>();
        for (const w of b.physicalReservations) if (w.listingId && w.rmv2ItemId)
          listingItems.set(w.listingId, (listingItems.get(w.listingId) ?? new Set()).add(w.rmv2ItemId));
        for (const li of b.lineItems ?? []) {
          const ids = li.listingId ? listingItems.get(li.listingId) : undefined;
          if (ids?.size === 1 && typeof li.imageUrl === "string" && /^https:\/\/\S+$/.test(li.imageUrl) && li.imageUrl.length <= 2048) {
            const [id] = ids;
            if (!linePhotoByItem.has(id)) linePhotoByItem.set(id, li.imageUrl);
          }
        }
        for (const [id,qty] of websiteWindowUnits(site_item_windows,undefined,{pickupTime:b.pickupTime,returnTime:b.returnTime})) {
          const canonical = describe(id as Id<"items">,qty);
          byItem.set(id,{item_id:canonical.item_id,name:canonical.name,qty,image_url:canonical.image_url});
          const pid = b.physicalReservations.find(w => w.rmv2ItemId === id)?.hyggloProductId;
          if (typeof pid === "number") byProduct.set(pid,{name:canonical.name,qty,image_url:canonical.image_url});
        }
      }
      const hygglo_items = [...byProduct.entries()].map(([product_id, p]) => ({
        product_id,
        name: p.name,
        qty: p.qty,
        image_url: p.image_url,
        type: "item",
      }));
      const expanded_items = [...byItem.values()].map((e) => ({
        item_id: e.item_id,
        item_name_canonical: e.name,
        qty: e.qty,
      }));
      // Reservation photos = the mapped items' canonical images, so the cards +
      // calendar render real thumbnails (web bookings carry no Hygglo photos).
      // photos_urls feeds the simple mappers; image_hints feeds mapRental (which
      // ignores photos_urls and builds per-item tiles from hints keyed by the
      // normalised item name).
      const photos_urls = [
        ...new Set([...byItem.values()].map((e) => e.image_url).filter((u): u is string => !!u)),
      ];
      // Hints are keyed by physical item so each calendar tile gets its own
      // photo (the website line photo first, else the item's catalogue photo).
      const image_hints = [...byItem.values()]
        .map((e) => ({ e, url: linePhotoByItem.get(String(e.item_id)) ?? e.image_url }))
        .filter((h): h is { e: typeof h.e; url: string } => !!h.url)
        .map(({ e, url }) => ({
          captured_at: Date.now(),
          image_url: url,
          item_name: e.name,
          item_name_normalised: e.name.toLowerCase().replace(/[^a-z0-9]/g, ""),
          source: "manual_override" as const,
          item_id: e.item_id,
        }));
      const resolved_items = expanded_items.map((e) => ({
        item_id: e.item_id,
        item_name_canonical: e.item_name_canonical,
        confidence: 1,
        qty: e.qty,
      }));
      // Display the resolved canonical items (clean names + image matches);
      // fall back to the raw booking titles when nothing mapped.
      const itemsDisplay =
        expanded_items.length > 0
          ? expanded_items.map((e) => ({ item_name: e.item_name_canonical, qty: e.qty }))
          : (b.lineItems ?? []).map((li) => ({ item_name: li.title, qty: li.qty }));

      const pickupMethod = b.fulfilment === "delivery" ? "delivery" : "collection";
      const returnMethod = pickupMethod === "collection" || b.deliveryLegs === "one_way"
        ? "collection"
        : b.deliveryLegs === "round_trip" ? "delivery" : "unknown";
      let cash = revenueReceipt.complete ? revenueReceipt.cashPence / 100 : undefined;
      const durationDays = Math.max(1, Math.round((b.end - b.start) / 86_400_000) + 1);

      const fields: Record<string, unknown> = {
        account_slug: WEB_SLUG,
        hygglo_order_id: b.id, // storefront booking _id — globally unique dedup key
        status,
        start_date: startISO,
        end_date: endISO,
        pickup_date: startISO,
        revenue_date: revenueDate,
        return_date: endISO,
        pickup_method: pickupMethod,
        return_method: returnMethod,
        renter_name: b.customerName ?? b.customerEmail ?? "Website customer",
        items: itemsDisplay,
        resolved_items,
        expanded_items,
        photos_urls,
        hygglo_items,
        order_step,
        // The v1 receipt reports retained cash. It cannot prove the original gross.
        gross_paid_gbp: undefined,
        net_to_owner_gbp: cash,
        site_rental_revenue: revenueReceipt,
        platform_fee_gbp: 0,
        platform_fee_pct: 0,
        delivery_fee_gbp: b.deliveryFee ?? 0,
        currency: b.currency ?? "GBP",
        duration_days: durationDays,
        // A pushed cancellation must land in the SAME shape the reconciliation
        // sweep below produces, or the two paths would disagree about whether a
        // cancelled web rental is obsolete.
        is_obsolete: status === "cancelled",
        obsolete_reason: status === "cancelled" ? "renter_cancelled" : undefined,
        source_filter: "dbcinema_web_site",
        booking_status: b.status,
        site_stock_review: undefined,
        site_financial_only: undefined,
        site_review_financial_revision: undefined,
        platform_close_pending:false,
        site_projection_version: SITE_PROJECTION_VERSION,
        site_revision: b.revision ?? 0,
        site_verification: verification,
        site_item_windows,
      };
      fields.pickup_time = b.pickupTime || undefined;
      fields.return_time = b.returnTime || undefined;

      // ── Conditional write — same diff gate as hygglo.ts upsertOrderImpl ─────
      // This cron re-upserts every booking every 8 hours; a ctx.db.patch creates
      // a NEW document version even when the values are identical, re-firing
      // every reactive dashboard query subscribed to `reservations` (plus the
      // forced MV rebuild below). Hash the write-set — everything above;
      // image_hints is excluded because it's derived from items+photos (both
      // already in the hash) plus a volatile captured_at — and skip the row
      // entirely when unchanged. last_polled_at + poll_hash only advance when
      // the row is new or something actually changed (2026-07-12).
      const sourceMoneySnapshot = {
        checkoutPaidAt: b.checkoutPaidAt, subtotal: b.subtotal, discount: b.discount,
        total: b.total, depositAmount: b.depositAmount, receiptMissing: b.rentalRevenue === undefined,
      };
      const cases = b.damageCases === undefined ? {} : { damageCases: b.damageCases };
      const existing = await ctx.db
        .query("reservations")
        .withIndex("by_hygglo_order_id", (q) => q.eq("hygglo_order_id", b.id))
        .collect();
      const mine = existing.find((r) => r.account_slug === WEB_SLUG);
      const activeReview = await ctx.db.query("website_stock_review_alerts")
        .withIndex("by_booking", q => q.eq("bookingId", b.id)).unique();
      const reviewFloor = Math.max(mine?.site_review_financial_revision ?? 0, activeReview?.revision ?? 0);
      // The paid allocation ledger supersedes the money-only placeholder that
      // the poll feed wrote for this same revision.
      const replacesFinancialPlaceholder = b.status === "pending_verification" && (site_item_windows?.length ?? 0) > 0 &&
        (!mine || mine.site_financial_only === true) && (b.revision ?? 0) === reviewFloor;
      if (reviewFloor > 0 && (b.revision ?? 0) <= reviewFloor && !replacesFinancialPlaceholder) {
        receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: mine?.site_revision ?? null, outcome: "stale" });
        skipped++; continue;
      }
      let dateStockTransferAcknowledgement: DateStockTransferAcknowledgement | undefined;
      if (b.dateStockTransfer !== undefined) {
        const { dateStockTransfer, rentalCashTiming: _cashTiming, ...targetPayload } = b;
        const transfer = await processDateStockTransfer(ctx, {
          bookingId: b.id, bookingRevision: b.revision ?? 0, transfer: dateStockTransfer, original: mine,
          proposed: { site_item_windows, pickup_time: b.pickupTime || undefined, return_time: b.returnTime || undefined },
          targetPayload,
          sameRental: !!mine && existing.filter(row => row.account_slug === WEB_SLUG).length === 1 &&
            b.status === "confirmed" && mine.booking_status === b.status && mine.status === status &&
            b.stockReconciliation !== "needs_review" && b.stockApplicationReceipt === undefined &&
            mine.renter_name === fields.renter_name && mine.currency === fields.currency && mine.delivery_fee_gbp === fields.delivery_fee_gbp &&
            mine.pickup_method === pickupMethod && mine.return_method === returnMethod &&
            mine.net_to_owner_gbp === fields.net_to_owner_gbp && mine.site_rental_revenue?.complete === revenueReceipt.complete &&
            (!mine.site_rental_revenue?.complete || revenueReceipt.complete && mine.site_rental_revenue.creditPence === revenueReceipt.creditPence),
        });
        if ("reason" in transfer) {
          receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: mine?.site_revision ?? null, outcome: "ignored", reason: transfer.reason });
          skipped++;
          continue;
        }
        dateStockTransferAcknowledgement = transfer.acknowledgement;
        if (!transfer.apply) {
          const state = dateStockTransferAcknowledgement.state;
          receipts.push({
            bookingId: b.id, receivedRevision: dateStockTransferAcknowledgement.bookingRevision,
            appliedRevision: state === "committed" ? dateStockTransferAcknowledgement.bookingRevision : dateStockTransferAcknowledgement.sourceRevision,
            outcome: state === "prepared" ? "date_transfer_prepared" : state === "aborted" ? "date_transfer_aborted" : "unchanged",
            dateStockTransferAcknowledgement,
          });
          skipped++;
          continue;
        }
      } else if (mine && await dateTransferBlocksOrdinaryMirror(ctx, b.id, b.revision ?? 0, mine.site_revision ?? 0)) {
        receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: mine.site_revision ?? 0, outcome: "ignored", reason: "date_transfer_pending" });
        skipped++;
        continue;
      }
      if (b.rentalRevenue === undefined && mine?.site_rental_revenue?.complete &&
          mine.site_projection_version === SITE_PROJECTION_VERSION) {
        const previousCash = mine.site_rental_revenue.cashPence / 100;
        const originalFields = {
          ...fields, net_to_owner_gbp: previousCash,
          site_rental_revenue: mine.site_rental_revenue, site_revision: mine.site_revision ?? 0,
        };
        // An older sender may omit the receipt on a replay. Retain the proven
        // receipt only if every other authenticated field matches its write-set.
        const originalMoney = { ...sourceMoneySnapshot, receiptMissing: false };
        if (mine.poll_hash === computePollHash(JSON.stringify({ ...originalFields, ...cases, sourceMoneySnapshot: originalMoney }))) {
          revenueReceipt = originalFields.site_rental_revenue;
          cash = previousCash;
          sourceMoneySnapshot.receiptMissing = false;
          fields.net_to_owner_gbp = cash;
          fields.site_rental_revenue = revenueReceipt;
        }
      }
      const newPollHash = computePollHash(JSON.stringify({ ...fields, ...cases, sourceMoneySnapshot }));
      let reservationId = mine?._id;
      if (mine) {
        if (!dateStockTransferAcknowledgement && ((b.revision ?? 0) < (mine.site_revision ?? 0) ||
            mine.site_review_financial_revision !== undefined && (b.revision ?? 0) <= mine.site_review_financial_revision && !replacesFinancialPlaceholder)) {
          receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: mine.site_revision ?? 0, outcome: "stale" });
          skipped++; continue;
        }
        if (!dateStockTransferAcknowledgement && (mine as { poll_hash?: string }).poll_hash === newPollHash) {
          // image_hints sit outside the hash; refresh item-keyed photos alone.
          const hintKey = (rows?: Array<{ image_url?: string; item_id?: unknown }>) => JSON.stringify((rows ?? []).map(h => [h.image_url, h.item_id ?? null]));
          if (site_item_windows !== undefined && hintKey(mine.image_hints) !== hintKey(image_hints)) await patchRevenueReservation(ctx, mine._id, { image_hints });
          if (cashTiming && await syncWebsiteCashTiming(ctx, mine._id, b.revision ?? 0, cashTiming)) revenueProjectionChanged = true;
          receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: mine.site_revision ?? 0, outcome: "unchanged" });
          skipped++;
          continue;
        }
        if (!dateStockTransferAcknowledgement && (b.revision ?? 0) === (mine.site_revision ?? 0) && (b.revision ?? 0) > 0) {
          // Upgrade a prior receiver projection only when recomputing its exact
          // old write-set proves the authenticated source otherwise unchanged.
          const priorVersion = mine.site_projection_version;
          const legacyProjection = priorVersion === undefined || [2, 3, 4, 5, 6].includes(priorVersion);
          const addingDocumentsApproval = priorVersion === SITE_PROJECTION_VERSION &&
            mine.site_verification?.documentsApproved === undefined && verification?.documentsApproved !== undefined;
          const hydratingReceipt = priorVersion === SITE_PROJECTION_VERSION && revenueReceipt.complete && !mine.site_rental_revenue?.complete;
          if (!legacyProjection && !addingDocumentsApproval && !hydratingReceipt) throw Error("Conflicting website rental revision");
          const legacyFields = { ...fields };
          if (legacyProjection) {
            if (priorVersion !== 6) legacyFields.return_method = pickupMethod;
            delete legacyFields.site_rental_revenue;
            legacyFields.gross_paid_gbp = Math.max(0, (b.total ?? 0) - (b.depositAmount ?? 0));
            legacyFields.net_to_owner_gbp = Math.max(0, (b.subtotal ?? 0) - (b.discount ?? 0));
            const legacyPaidAt = Number.isFinite(b.checkoutPaidAt) && (b.checkoutPaidAt ?? 0) > 0 ? b.checkoutPaidAt : b.createdAt;
            legacyFields.revenue_date = priorVersion !== undefined && priorVersion >= 4 &&
              ["confirmed", "active", "returned"].includes(b.status) ? websitePaymentDate(legacyPaidAt) : undefined;
          }
          if (priorVersion === undefined) {
            delete legacyFields.site_projection_version;
            legacyFields.status = sourceStatus;
            legacyFields.order_step = b.status === "active" ? "DELIVERED" : b.status === "returned" ? "REVIEWED" : undefined;
          } else if (legacyProjection || addingDocumentsApproval) {
            legacyFields.site_projection_version = priorVersion;
            const legacyApproved = [3, 5, 6].includes(priorVersion)
              ? documentsApproved
              : (verification?.approved ?? false);
            legacyFields.status = b.status === "confirmed" && !legacyApproved ? "pending_review" : sourceStatus;
            legacyFields.order_step = b.status === "confirmed" ? legacyApproved ? "BOOKED_AFTER_VERIFIED" : "VERIFIED" : order_step;
          }
          if (verification && (addingDocumentsApproval || (legacyProjection && priorVersion !== 5 && priorVersion !== 6))) {
            const legacyVerification = { ...verification };
            delete legacyVerification.documentsApproved;
            legacyFields.site_verification = legacyVerification;
          }
          const legacyHash = computePollHash(JSON.stringify({
            ...legacyFields, ...cases, ...(legacyProjection ? {} : { sourceMoneySnapshot }),
          }));
          // Older cancelled mirrors could retain a provider session ID which
          // the website now redacts when no verified archive exists. Accept
          // only that one-way redaction when the entire old write-set hashes
          // exactly; the new write removes the stale session reference.
          const savedSession = mine.site_verification?.sessionId;
          const redactedLegacySession = priorVersion === 6 && b.status === "cancelled" &&
            verification?.sessionId === null && verification.archiveReady === false &&
            verification.approved === false && verification.documentsApproved === false &&
            typeof savedSession === "string" && !!savedSession && legacyFields.site_verification &&
            mine.poll_hash === computePollHash(JSON.stringify({ ...legacyFields,
              site_verification: { ...legacyFields.site_verification, sessionId: savedSession }, ...cases }));
          if (mine.poll_hash !== legacyHash && !redactedLegacySession) {
            if (!hydratingReceipt) throw Error("Conflicting website rental revision");
            const missingReceiptHash = computePollHash(JSON.stringify({
              ...legacyFields, gross_paid_gbp: undefined, net_to_owner_gbp: undefined,
              site_rental_revenue: websiteRentalRevenue(undefined), ...cases,
              sourceMoneySnapshot: { ...sourceMoneySnapshot, receiptMissing: true },
            }));
            if (mine.poll_hash !== missingReceiptHash) throw Error("Conflicting website rental revision");
          }
        }
        const revenueKeys = ["status", "booking_status", "start_date", "pickup_date", "revenue_date", "end_date", "account_slug", "is_obsolete", "order_step", "gross_paid_gbp", "net_to_owner_gbp"] as const;
        if (mine.site_rental_revenue?.complete !== revenueReceipt.complete ||
            revenueKeys.some((key) => (mine as Record<string, unknown>)[key] !== fields[key])) revenueProjectionChanged = true;
        if (mine.pickup_method !== pickupMethod || mine.return_method !== returnMethod) handoverMethodsChanged = true;
        await patchRevenueReservation(ctx, mine._id, {
          ...fields,
          image_hints,
          last_polled_at: Date.now(),
          poll_hash: newPollHash,
        });
      } else {
        revenueProjectionChanged = true;
        if (pickupMethod === "delivery") handoverMethodsChanged = true;
        reservationId = await insertRevenueReservation(ctx, {
          ...fields,
          image_hints,
          last_polled_at: Date.now(),
          poll_hash: newPollHash,
          created_at: Date.now(),
        } as never);
      }
      // Signed date-only snapshots deliberately omit financial timing. They
      // prove unchanged revenue and only the ordinary mirror updates its facts.
      if (!dateStockTransferAcknowledgement &&
          await syncWebsiteCashTiming(ctx, reservationId!, b.revision ?? 0, cashTiming)) revenueProjectionChanged = true;
      if (!dateStockTransferAcknowledgement && activeReview && ((b.revision ?? 0) > activeReview.revision || replacesFinancialPlaceholder)) await ctx.db.delete(activeReview._id);
      const before = mine ? getEarningsContribution(mine) : null;
      const after = getEarningsContribution({ ...mine, ...fields });
      if (before?.date !== after?.date || before?.revenue !== after?.revenue) {
        earningsChanges.push({ before, after });
      }
      await syncWebsiteCases(ctx, b, reservationId, itemById);
      await syncRentalReminders(ctx, { ...mine, ...fields, _id: reservationId! });
      if (mine) {
        const event = rentalTimeChangedEvent(mine, { ...mine, ...fields }, Date.now());
        if (event) await queueNotificationEvents(ctx, [event]);
      }
      // Notify new/upcoming confirmations, never a historical import or a repeat poll.
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      if (status === "confirmed" && startISO >= today && (!mine || mine.status !== "confirmed")) {
        const copy_data = { renter_name: b.customerName ?? undefined, item_name: itemsDisplay[0]?.item_name, net: cash, currency: b.currency ?? "GBP" };
        const copy = buildConfirmedBookingNotificationCopy({ renterName: copy_data.renter_name, itemName: copy_data.item_name, net: cash, currency: copy_data.currency, accountSlug: WEB_SLUG });
        const thread_id = `dbcinema:${b.id}`;
        await queueNotificationEvents(ctx, [{ type: "booking_confirmed", event_key: `dbcinema:paid:${b.id}`, thread_id, account_slug: WEB_SLUG, title: copy.title, body: `Website · ${copy.body}`, copy_data, url: `/?thread=${encodeURIComponent(thread_id)}&account=dbcinema_web` }]);
      }
      receipts.push({ bookingId: b.id, receivedRevision: b.revision ?? 0, appliedRevision: b.revision ?? 0, outcome: "applied",
        ...(dateStockTransferAcknowledgement ? { dateStockTransferAcknowledgement } : {}) });
      upserted++;
    }

    // Reconcile: a CONFIRMED dbcinema_web reservation that's no longer in the
    // paid feed was cancelled (or removed) upstream — flip it to cancelled so
    // the profile doesn't show a phantom upcoming rental forever. Completed
    // rows (from `returned` bookings) are historical revenue and left as-is.
    // reconcile === false ⇒ single-booking webhook push: the "feed" is one
    // booking, so absence from it means nothing. Skipping this is what stops a
    // push from cancelling every OTHER web reservation.
    let cancelled = 0;
    if (reconcile !== false && (incomingIds.size > 0 || bookings.length === 0)) {
      const confirmedRows = await ctx.db
        .query("reservations")
        .withIndex("by_status", (q) => q.eq("status", "confirmed"))
        .collect();
      for (const r of confirmedRows) {
        if (r.account_slug !== WEB_SLUG) continue;
        const oid = (r as { hygglo_order_id?: string }).hygglo_order_id;
        if (oid && incomingIds.has(oid)) continue;
        if (oid && await dateTransferBlocksOrdinaryMirror(ctx, oid, (r.site_revision ?? 0) + 1, r.site_revision ?? 0)) continue;
        revenueProjectionChanged = true;
        await patchRevenueReservation(ctx, r._id, {
          status: "cancelled",
          is_obsolete: true,
          obsolete_reason: "renter_cancelled",
          last_polled_at: Date.now(),
          // Clear the diff-gate hash: if the booking ever reappears in the paid
          // feed byte-identical, the upsert must flip it back to confirmed, not
          // skip it against the pre-cancellation hash.
          poll_hash: undefined,
        });
        const before = getEarningsContribution(r);
        if (before) earningsChanges.push({ before, after: null });
        cancelled++;
      }
    }

    // The live rental-headline query immediately reflects website bookings.
    // Avoid the broad stats-drawer rebuild here: it reads every account and
    // can exceed the Convex read cap before reaching this account's MV row.
    if (upserted > 0 || cancelled > 0) {
      // Website stock and verification changes must invalidate the reply tiles immediately.
      await ctx.scheduler.runAfter(0, internal.mv.reply_queue.requestRefresh, {});
    }
    if (revenueProjectionChanged) {
      await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, { accounts: [WEB_SLUG] });
    }
    await applyReservationEarningsChanges(ctx, earningsChanges);
    if (handoverMethodsChanged) {
      await ctx.scheduler.runAfter(0, internal.mv.calendar.requestRefresh, {});
    }

    return {
      receipts,
      upserted,
      skipped,
      mapped_units: mappedUnits,
      unmapped_units: unmappedUnits,
      marketing_units: marketingUnits,
      cancelled,
    };
  },
});

/**
 * Admin: hard-delete a synced website reservation by its storefront booking id
 * (e.g. to remove a test row). Reconciliation only soft-cancels; this purges.
 */
/**
 * Admin: purge ALL synced website data (reservations + weekly_metrics rows for
 * the web profile). Used to clear test data / reset the profile to empty.
 */
export const adminPurgeWebData = internalMutation({
  args: {},
  handler: async (ctx) => {
    let reservations = 0;
    const earningsChanges: EarningsContributionChange[] = [];
    for (const status of ["confirmed", "completed", "cancelled", "pending_review", "declined"]) {
      const rows = await ctx.db
        .query("reservations")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect();
      for (const r of rows) {
        if (r.account_slug !== WEB_SLUG) continue;
        await deleteWebsiteCashTiming(ctx, r._id);
        await deleteRevenueReservation(ctx, r._id);
        const before = getEarningsContribution(r);
        if (before) earningsChanges.push({ before, after: null });
        reservations++;
      }
    }
    let weekly_metrics = 0;
    for (const m of await ctx.db.query("weekly_metrics").collect()) {
      if ((m as { account_slug?: string }).account_slug !== WEB_SLUG) continue;
      await deleteWeeklyMetric(ctx, m._id, m);
      weekly_metrics++;
    }
    await applyReservationEarningsChanges(ctx, earningsChanges);
    return { reservations, weekly_metrics };
  },
});

export const adminDeleteSiteBooking = internalMutation({
  args: { externalId: v.string() },
  handler: async (ctx, { externalId }) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_hygglo_order_id", (q) => q.eq("hygglo_order_id", externalId))
      .collect();
    let deleted = 0;
    const earningsChanges: EarningsContributionChange[] = [];
    for (const r of rows) {
      if (r.account_slug !== WEB_SLUG) continue;
      await deleteWebsiteCashTiming(ctx, r._id);
      await deleteRevenueReservation(ctx, r._id);
      const before = getEarningsContribution(r);
      if (before) earningsChanges.push({ before, after: null });
      deleted++;
    }
    await applyReservationEarningsChanges(ctx, earningsChanges);
    return { deleted };
  },
});
