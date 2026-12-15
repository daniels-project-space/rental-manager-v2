import { action, query, internalQuery, requireOwner } from "./owner_functions";
import { internal } from "./_generated/api";
import { v } from "convex/values";

const args = { reservationId: v.id("reservations") };
/** Small owner-only queue, including paid rentals that could not safely create a stock mirror. */
export const stockReviews = query({ args: {}, handler: async ctx => {
  await requireOwner(ctx, true);
  const rows = await ctx.db.query("website_stock_review_alerts").withIndex("by_updated").order("desc").take(21);
  return { rows: rows.slice(0, 20).map(row => ({ bookingId: row.bookingId, updatedAt: row.updatedAt })), hasMore: rows.length > 20 };
} });
export const context = query({ args, handler: async (ctx, { reservationId }) => {
  await requireOwner(ctx, true);
  const row = await ctx.db.get(reservationId);
  if (!row || row.account_slug !== "dbcinema_web" || !row.hygglo_order_id) throw Error("Select a DB Cinema website rental");
  const rentalUrl = `https://dbcinemarentals.com/admin?rental=${encodeURIComponent(row.hygglo_order_id)}`;
  const handoverLabel = row.pickup_method === "delivery" || row.return_method === "delivery"
    ? "Open delivery handover"
    : row.pickup_method === "collection" ? "Open collection handover" : "Open handover plan";
  return { bookingId: row.hygglo_order_id, bookingStatus: row.booking_status ?? null, verification: row.site_verification ?? null, stockReview: row.site_stock_review === true,
    sourceRevision: row.site_revision ?? 0, syncedAt: row.last_polled_at ?? null,
    websiteUrl: `${rentalUrl}#messages`, handoverUrl: `${rentalUrl}&action=handover`, handoverLabel };
} });
export const binding = internalQuery({ args, handler: async (ctx, { reservationId }) => {
  const row = await ctx.db.get(reservationId);
  if (!row || row.account_slug !== "dbcinema_web" || !row.hygglo_order_id) throw Error("Select a DB Cinema website rental");
  return { bookingId: row.hygglo_order_id };
} });
type SourceBooking = {
  id?: string;
  status?: string;
  fulfilment?: string;
  deliveryLegs?: unknown;
  deliveryAddress?: unknown;
  deliveryPostcode?: unknown;
};

async function readWebsiteBooking(bookingId: string, unavailable: string, notConfigured = unavailable): Promise<SourceBooking> {
  const url = process.env.DBCINEMA_CONVEX_URL, token = process.env.DBCINEMA_ADMIN_TOKEN;
  if (!url || !token) throw Error(notConfigured);
  try {
    const response = await fetch(`${url.replace(/\/$/, "")}/api/query`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "rmv2_sync:forRmv2SyncBooking", args: { token, bookingId }, format: "json" }), signal: AbortSignal.timeout(12000) });
    const result = await response.json() as { status?: string; value?: SourceBooking };
    if (response.ok && result.status === "success" && result.value?.id === bookingId) return result.value;
  } catch {
    // Provider errors can contain private connection or booking data.
  }
  throw Error(unavailable);
}

/** Delivery details stay in the Website source; no booking fields are saved here. */
export const deliveryDetails = action({ args, handler: async (ctx, { reservationId }) => {
  await requireOwner(ctx, true);
  const { bookingId } = await ctx.runQuery(internal.websiteVerification.binding, { reservationId });
  const booking = await readWebsiteBooking(bookingId, "Could not load website delivery details. Check the website or retry.");
  if (!["pending_verification", "confirmed", "active", "returned"].includes(booking.status ?? "")) return { kind: "unavailable" as const };
  if (booking.fulfilment === "pickup") return { kind: "pickup" as const };
  if (booking.fulfilment !== "delivery") return { kind: "unavailable" as const };
  return {
    kind: "delivery" as const,
    legs: booking.deliveryLegs === "one_way" || booking.deliveryLegs === "round_trip" ? booking.deliveryLegs : null,
    address: typeof booking.deliveryAddress === "string" ? booking.deliveryAddress.trim() || null : null,
    postcode: typeof booking.deliveryPostcode === "string" ? booking.deliveryPostcode.trim() || null : null,
  };
} });

/** Owner-only bounded refresh of one rental. Approval remains authoritative on the website. */
export const refresh = action({ args, handler: async (ctx, { reservationId }): Promise<{ ok: boolean }> => {
  await requireOwner(ctx, true);
  const { bookingId } = await ctx.runQuery(internal.websiteVerification.binding, { reservationId });
  const booking = await readWebsiteBooking(bookingId, "Website verification could not be refreshed. Try again.", "Website verification connection is not configured");
  const receipt = await ctx.runMutation(internal.sync_dbcinema_web.upsertSiteBookingsBatch, { bookings: [booking], reconcile: false });
  if (receipt.receipts?.some((r: { outcome: string }) => r.outcome === "stale" || r.outcome === "ignored")) throw Error("Website verification has not supplied a current paid rental. Check the website.");
  return { ok: true };
} });
