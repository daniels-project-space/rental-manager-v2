import { useReservationReadModel } from "./lib/reservation_read_queries";
import { readFullInventory } from "./lib/inventory_read";
import { loadVisibleClosePending } from "./lib/current_close_pending";

import { patchRevenueReservation } from "./lib/reservation_revenue";
import { loadCanonicalListingAllocation, reservedListingKeys } from "./lib/canonical_listing_allocation";
import { reservationOuterHandover } from "./lib/website_handover";
import { withoutPrivateWebsiteData } from "./lib/websiteVerification";
import { action, internalAction, internalMutation, internalQuery, mutation, query, internalQueryOf, internalMutationOf } from "./owner_functions";
import { anyApi } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import { loadPagedFunnelSources } from "./lib/funnel_sources";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import {
  type FunnelPayload,
  buildThreadContacts,
  computeConversationFunnel,
  indexReservationsByOrderId,
} from "./lib/conversation_funnel";

const TODAY = () => new Date().toISOString().slice(0, 10);

/**
 * W05 Live Activity Feed — recent reservations ordered by creation time
 */
export const getRecentActivity = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    limit: v.number(),
  },
  handler: async (ctx, { accountSlug, limit }) => {
    // Newest-first ordering on _creationTime is Convex's default; take(N)
    // stops after N matching rows instead of scanning the full table.
    // When account-scoped, we over-fetch 4x and post-filter (cheap).
    const overFetch = accountSlug ? limit * 4 : limit;
    let rows = await ctx.db.query("reservations").order("desc").take(overFetch);
    if (accountSlug) {
      rows = rows.filter((r) => r.account_slug === accountSlug).slice(0, limit);
    }

    return rows.map((r) => ({
      id: r._id,
      accountSlug: r.account_slug,
      renterName: (r as { renter_name?: string }).renter_name,
      itemNames: (r.items ?? []).map((i) => i.item_name),
      status: r.status,
      // Phase 2: expose order_step + is_obsolete so dashboards/diagnostics
      // can verify the poller wired the field end-to-end.
      order_step: (r as { order_step?: string }).order_step,
      is_obsolete: (r as { is_obsolete?: boolean }).is_obsolete,
      startDate: r.start_date,
      endDate: r.end_date,
      createdAt: r._creationTime,
    }));
  },
});

/**
 * W07 Return Hub — active reservations due today or overdue
 *
 * Pass 12a (2026-05-26): wrap-and-cache via mv_due_returns. Live handler
 * reads ~250 confirmed rich rows + N+1 renter lookups; eager-subscribed by
 * WallESignals so every reservation mutation re-evaluates. Refresher runs
 * hourly. `_bypassMv:true` is set ONLY by mv/due_returns.ts:refreshAll.
 */
import { renterForReservation, renterMaps, renterMapsForReservations, trustOf } from "./lib/renters";
import { renderDiscountMessage, reviewOnlyMessageFor } from "./lib/return_messages";
import { resolveReturnDiscount } from "./lib/return_discounts";
import { reservationItemUnits, buildProductIndexMap, isStandardAccessory, type ResolvableRes } from "./lib/reservations/itemUnits";
import { groupLogicalRentals, displayReturnDate, displayPickupDate, renterPeriodGroupIds, type ReservationRow } from "./lib/reservations/predicates";
import {
  filterByCurrentOrderPresence,
  isInCurrentOrderPresence,
  isOutstandingReturnState,
  isPlatformClosePending,
} from "./lib/return_presence";
import { loadConfirmedReturnCandidates } from "./lib/due_return_candidates";

function returnDeadlineReached(date: string, time: string | null | undefined, nowLondon: string) {
  const clock = time && /^\d\d:\d\d/.test(time) ? time : "23:59";
  return `${date} ${clock}:00` <= nowLondon;
}

function websiteFinalReturn(row: Doc<"reservations">, nowLondon: string) {
  const { return_date, return_time } = reservationOuterHandover(row);
  if (!return_date || !returnDeadlineReached(return_date, return_time, nowLondon)) return null;
  return { endDate: return_date, returnTime: return_time, isOverdue: return_date < nowLondon.slice(0, 10) };
}

export const getDueReturns = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, _bypassMv }) => {
    useReservationReadModel(ctx);
    const today = TODAY();
    // London wall-clock "YYYY-MM-DD HH:MM:SS". Convex runs in UTC, so comparing
    // a London return time as a UTC Date was an hour off in summer (BST). Compare
    // wall-clock strings in Europe/London instead.
    const nowLondon = new Date().toLocaleString("sv-SE", { timeZone: "Europe/London" });
    const presenceRows = accountSlug
      ? await ctx.db
          .query("hygglo_current_order_presence")
          .withIndex("by_account", (q) => q.eq("account", accountSlug))
          .collect()
      : await ctx.db.query("hygglo_current_order_presence").collect();
    const newestPresenceAt = presenceRows.reduce((max, row) => Math.max(max, row.observedAt), 0);
    // Current-feed membership is required for completed close-pending returns.
    // Read those exact IDs, keeping the original indexed slice as a fallback.
    // Both the membership snapshot and matching reservations stay reactive.
    const visiblePendingCloseRows = await loadVisibleClosePending(ctx, accountSlug, today, presenceRows);

    if (!_bypassMv) {
      const accountKey = accountSlug ?? "all";
      const cached = await ctx.db
        .query("mv_due_returns")
        .withIndex("by_account", (q) => q.eq("account", accountKey))
        .first();
      // A newer presence snapshot can add unchanged outstanding rentals that
      // an older MV omitted. Recompute live once; the hourly refresh then
      // catches the MV up without leaving Return Hub stale in the meantime.
      if (cached && cached.generatedAt >= newestPresenceAt) {
        // Read-time overlay. mv_due_returns rebuilds only HOURLY, so a rental that
        // was just marked returned (status->completed) or had a case opened lingers
        // in the cached payload until the next rebuild — that was the "Return Hub
        // not updating" bug. Point-read each listed reservation (cheap — only the
        // handful currently in the Hub) and drop any that is no longer an open
        // return. Reading the live docs ALSO makes this query reactive to
        // markReturned / openCase, so Convex re-runs it instantly on close instead
        // of waiting for the hourly refresh.
        const payload = (cached.payload ?? []) as Array<
          Record<string, unknown> & {
            reservationId: Id<"reservations">;
            memberIds?: Id<"reservations">[];
          }
        >;
        const representedIds = new Set<string>();
        for (const row of payload) {
          representedIds.add(String(row.reservationId));
          for (const memberId of row.memberIds ?? []) representedIds.add(String(memberId));
        }
        // A close-pending row created before the current MV was built may never
        // have been in its payload. In that case bypass the cache and rebuild
        // live now; otherwise the hourly MV cadence would keep hiding it.
        const cacheMissesPendingClose = visiblePendingCloseRows.some(
          (row) => !representedIds.has(String(row._id)),
        );
        // The Website sync writes the latest signed equipment date as end_date.
        // Check the due Website slice so newly eligible periods are visible
        // even before the hourly materialized view is refreshed.
        const websiteCandidates = !accountSlug || accountSlug === "dbcinema_web"
          ? await ctx.db.query("reservations")
              .withIndex("by_account_status_end_date", (q) =>
                q.eq("account_slug", "dbcinema_web").eq("status", "confirmed").lte("end_date", nowLondon.slice(0, 10)))
              .collect()
          : [];
        const cacheMissesWebsiteReturn = filterByCurrentOrderPresence(websiteCandidates, presenceRows).some(
          (row) => row.site_item_windows !== undefined && !representedIds.has(String(row._id)) &&
            isOutstandingReturnState(row, today) && websiteFinalReturn(row, nowLondon) !== null,
        );
        if (!cacheMissesPendingClose && !cacheMissesWebsiteReturn) {
          const fresh: typeof payload = [];
          for (const row of payload) {
            const ids = Array.from(new Set([row.reservationId, ...(row.memberIds ?? [])]));
            const liveMembers = [];
            for (const id of ids) {
              const live = await ctx.db.get(id);
              if (live) liveMembers.push(live);
            }
            const outstandingMembers = liveMembers.filter((live) => {
              if (!isOutstandingReturnState(live, today)) return false;
              return isPlatformClosePending(live)
                ? isInCurrentOrderPresence(live, presenceRows)
                : filterByCurrentOrderPresence([live], presenceRows).length > 0;
            });
            if (outstandingMembers.length === 0) continue;
            const website = outstandingMembers.find((member) => member.account_slug === "dbcinema_web");
            const finalReturn = website ? websiteFinalReturn(website, nowLondon) : null;
            if (website && !finalReturn) continue;
            const retDate = row.endDate as string | undefined;
            const retTime = row.returnTime as string | null | undefined;
            if (!website && retDate && !returnDeadlineReached(retDate, retTime, nowLondon)) continue;
            const closePendingMembers = outstandingMembers.filter(isPlatformClosePending);
            fresh.push({
              ...row,
              ...finalReturn,
              platformClosePending: closePendingMembers.length > 0,
              platformCloseAttempts: Math.max(
                0,
                ...closePendingMembers.map((member) => member.auto_close_attempts ?? 0),
              ),
              platformCloseError:
                closePendingMembers.find((member) => member.auto_close_last_error)
                  ?.auto_close_last_error ?? null,
              platformReturnedAt:
                closePendingMembers.find((member) => member.platform_returned_at)
                  ?.platform_returned_at ?? null,
            });
          }
          return fresh.sort((a, b) => String(a.endDate).localeCompare(String(b.endDate)));
        }
      }
    }
    const confirmed = await loadConfirmedReturnCandidates(ctx, accountSlug, today);
    type CandRow = (typeof confirmed)[number];

    // Gear that is OUT per Hygglo: DELIVERED (picked up) or RETURNED (with the
    // renter, awaiting return). REVIEWED = already back. Legacy rows without an
    // order_step fall back to "end_date has passed". Obsolete excluded.
    const confirmedOutstanding = confirmed.filter((row) =>
      isOutstandingReturnState(row, today),
    );

    // Keep only orders Hygglo still returns in its authoritative `current`
    // bucket. Do not use last_polled_at: unchanged reservation writes are
    // intentionally skipped for Convex cost control, so that timestamp can be
    // old while the rental remains current. Accounts without a snapshot (for
    // example the separate web-import account) retain their existing rows.
    const candidates: CandRow[] = [
      ...filterByCurrentOrderPresence(confirmedOutstanding, presenceRows),
      ...visiblePendingCloseRows,
    ];

    // Merge contiguous same-renter / same-item bookings into ONE logical rental,
    // exactly like the calendar + active-rentals widget. An extension (e.g. Dan
    // Thorpe re-booking the same JBL kit to a later day) becomes a single rental
    // whose return is the LAST member's — so it isn't flagged overdue on the
    // earlier date.
    const groups = groupLogicalRentals(candidates as unknown as ReservationRow[]);

    // Item-name shortening — SAME source the Active Rentals tile uses
    // (listing_short_names keyed by account#product_id). No extra processing.
    const listingKeys = reservedListingKeys(candidates as ResolvableRes[]);
    const [unitInventory, overrideRows, shortRows, productIndexRows] = await Promise.all([
      readFullInventory(ctx),
      Promise.all(listingKeys.map(key => ctx.db.query("listing_resolution_override")
        .withIndex("by_account_product", q => q.eq("account_slug", key.account).eq("product_id", key.productId)).first()))
        .then(rows => rows.filter((row): row is NonNullable<typeof row> => row !== null)),
      Promise.all(listingKeys.map(key => ctx.db.query("listing_short_names")
        .withIndex("by_account_product", q => q.eq("account_slug", key.account).eq("product_id", key.productId)).collect()))
        .then(rows => rows.flat()),
      Promise.all(listingKeys.map(key => ctx.db.query("hygglo_product_index")
        .withIndex("by_account_product", q => q.eq("account_slug", key.account).eq("product_id", key.productId)).collect()))
        .then(rows => rows.flat()),
    ]);
    const shortByProduct = new Map<string, string>();
    for (const sn of shortRows) shortByProduct.set(`${sn.account_slug}#${sn.product_id}`, sn.short_name);

    // Reliable per-listing resolution (covers items the LLM bundle-resolver
    // dropped from expanded/resolved) + inventory names for the case checklist.
    const productIndex = buildProductIndexMap(productIndexRows);
    const overrideMap = await loadCanonicalListingAllocation(ctx, unitInventory, overrideRows, candidates);
    const itemNameById = new Map<string, string>();
    const stdAccIds = new Set<string>();
    for (const it of unitInventory) { itemNameById.set(String(it._id), it.name_canonical); if (isStandardAccessory((it as { kind?: string }).kind, it.name_canonical)) stdAccIds.add(String(it._id)); }

    const maps = await renterMapsForReservations(ctx, candidates);
    const results: Array<Record<string, unknown>> = [];
    for (const g of groups) {
      const members = (g.members as unknown as CandRow[])
        .slice()
        .sort((a, b) => displayReturnDate(a).localeCompare(displayReturnDate(b)));
      const last = members[members.length - 1];
      const base = members[0]; // earliest pickup — representative row
      const website = last.account_slug === "dbcinema_web";
      const finalReturn = website ? websiteFinalReturn(last, nowLondon) : null;
      if (website && !finalReturn) continue;
      const retDate = finalReturn?.endDate ?? displayReturnDate(last);
      const retTime = finalReturn ? finalReturn.returnTime : last.return_time;
      if (!website && !returnDeadlineReached(retDate, retTime, nowLondon)) continue;

      const renterDoc = await renterForReservation(ctx, base, maps);
      const t = trustOf(renterDoc);
      const hy = ((base as { hygglo_items?: Array<{ image_url?: string }> }).hygglo_items) ?? [];
      const imageUrl =
        hy.find((h) => h.image_url)?.image_url ??
        ((base as { photos_urls?: string[] }).photos_urls?.[0] ?? null);
      // Full listing gallery — every photo from the listing_images table for the
      // products in this rental, so the card shows all images, not just one.
      const images: string[] = [];
      const seenImg = new Set<string>();
      const pushImg = (u?: string | null) => {
        if (u && !seenImg.has(u)) { seenImg.add(u); images.push(u); }
      };
      pushImg(imageUrl);
      const galleryPids = new Set<number>();
      for (const m of members)
        for (const h of (((m as { hygglo_items?: Array<{ product_id?: number }> }).hygglo_items) ?? []))
          if (typeof h.product_id === "number") galleryPids.add(h.product_id);
      const gallerySlug = (base as { account_slug?: string }).account_slug;
      if (gallerySlug)
        for (const pid of galleryPids) {
          if (images.length >= 10) break;
          const rows = await ctx.db
            .query("listing_images")
            .withIndex("by_account_product", (q) => q.eq("account_slug", gallerySlug).eq("product_id", pid))
            .take(12);
          for (const r of rows) { pushImg(r.image_url); if (images.length >= 10) break; }
        }
      const itemNames = (() => {
        // Override-resolved component list (actual kit contents), not listing titles.
        const agg = new Map<string, number>();
        for (const m of members)
          for (const [id, qty] of reservationItemUnits(m as ResolvableRes, productIndex, overrideMap, unitInventory)) {
            if (stdAccIds.has(id)) continue;
            agg.set(id, (agg.get(id) ?? 0) + qty);
          }
        const out: string[] = [];
        for (const [id, qty] of agg) { const nm = itemNameById.get(id); if (nm) out.push(qty > 1 ? nm + " ×" + qty : nm); }
        if (out.length > 0) return out;
        // Fallback (marketing-only / unresolved): listing short-names then raw items.
        const names = new Set<string>();
        for (const m of members) {
          const hy = ((m as { hygglo_items?: Array<{ name?: string; product_id?: number }> }).hygglo_items) ?? [];
          let added = false;
          for (const h of hy) {
            const sn = h.product_id != null ? shortByProduct.get(`${m.account_slug}#${h.product_id}`) : undefined;
            if (sn) { names.add(sn); added = true; }
          }
          if (!added)
            for (const i of (m.items ?? []) as Array<{ item_name: string }>) names.add(i.item_name);
        }
        return Array.from(names);
      })();
      const assocItems = (() => {
        const m2 = new Map<string, { name: string; qty: number }>();
        for (const m of members) {
          for (const [id, qty] of reservationItemUnits(m as ResolvableRes, productIndex, overrideMap, unitInventory)) {
            const ex = m2.get(id);
            if (ex) ex.qty += qty;
            else m2.set(id, { name: itemNameById.get(id) ?? "item", qty });
          }
        }
        return Array.from(m2, ([item_id, v]) => ({ item_id, name: v.name, qty: v.qty }));
      })();
      results.push({
        reservationId: base._id,
        items: assocItems,
        memberIds: g.member_ids,
        memberCount: members.length,
        renterName: base.renter_name ?? "Unknown",
        itemNames,
        endDate: retDate,
        returnTime: retTime ?? null,
        isOverdue: finalReturn?.isOverdue ?? (retDate < today),
        accountSlug: base.account_slug,
        orderStep: (last as { order_step?: string }).order_step ?? null,
        imageUrl,
        images,
        platformClosePending: members.some(isPlatformClosePending),
        platformCloseAttempts: Math.max(
          0,
          ...members.map((member) => member.auto_close_attempts ?? 0),
        ),
        platformCloseError:
          members.find((member) => member.auto_close_last_error)?.auto_close_last_error ?? null,
        platformReturnedAt:
          members.find((member) => member.platform_returned_at)?.platform_returned_at ?? null,
        renter: {
          blacklisted: t.blacklisted,
          whitelisted: t.whitelisted,
          blacklist_reason: t.blacklist_reason,
          total_rentals: t.total_rentals,
          rating: t.rating,
          note_count: t.note_count,
          notes: t.notes,
        },
      });
    }
    results.sort((a, b) => String(a.endDate).localeCompare(String(b.endDate)));
    return results;
  },
});

/**
 * W09 Conversation Funnel — counts by stage derived from reservations + denials
 */
export const getConversionFunnel = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, days, _bypassMv }) => {
    if (_bypassMv) throw new Error("Use computeConversionFunnelMatrix action for a fresh paginated funnel");
    const cached = await ctx.db.query("mv_conversion_funnel").withIndex("by_account_days", q =>
      q.eq("account", accountSlug ?? "all").eq("days", days)).first();
    return cached?.payload ?? null;
  },
});

/** Whole-history matrix from bounded pages; publish only after the full pass. */
export const computeConversionFunnelMatrix = internalAction({
  args: { accounts: v.array(v.union(v.string(), v.null())), windows: v.array(v.number()) },
  handler: async (ctx, { accounts, windows }) => {
    const now = Date.now();
    const sources = await loadPagedFunnelSources(ctx, now);
    const threads = buildThreadContacts(sources.messages);
    const reservationsByOrderId = indexReservationsByOrderId(sources.reservations);
    const cells: Array<{ accountSlug: string | null; days: number; payload: FunnelPayload }> = [];
    for (const accountSlug of accounts) for (const days of windows) {
      cells.push({accountSlug,days,payload:computeConversationFunnel({threads,reservationsByOrderId,
        marketingOnlyRequestIds:sources.marketingOnlyRequestIds,now,days,accountSlug})});
    }
    console.info("Funnel paginated sources", sources.counts);
    return cells;
  },
});

/** Read-only fresh calculation for owner tools requesting an uncached window. */
export const getConversionFunnelFresh = action({
  args:{accountSlug:v.union(v.string(),v.null()),days:v.number()},
  handler:async(ctx,{accountSlug,days}):Promise<FunnelPayload>=>{
    if(!Number.isFinite(days)||days<1||days>365)throw new Error("Invalid funnel window");
    const cells=await ctx.runAction(anyApi.reservations.computeConversionFunnelMatrix,{accounts:[accountSlug],windows:[days]});
    return cells[0].payload;
  },
});

/** W06 Return Hub — mark a reservation as returned. */
export const markReturned = mutation({
  args: {
    reservationId: v.id("reservations"),
    condition: v.string(),
    notes: v.optional(v.string()),
    issueDetails: v.optional(v.string()),
    blacklistRenter: v.optional(v.boolean()),
    blacklistReason: v.optional(v.string()),
    flagOnRequest: v.optional(v.boolean()),
    whitelist: v.optional(v.boolean()),
    whitelistReason: v.optional(v.string()),
    outcome: v.optional(v.string()),
    sendReview: v.optional(v.boolean()),
    sendDiscount: v.optional(v.boolean()),
    goodTags: v.optional(v.array(v.string())),
    badTags: v.optional(v.array(v.string())),
    memberIds: v.optional(v.array(v.id("reservations"))),
  },
  handler: async (ctx, args) => {
    const { reservationId, condition, notes, issueDetails, blacklistRenter, blacklistReason, flagOnRequest, whitelist, whitelistReason, outcome, sendReview, sendDiscount, goodTags, badTags, memberIds } = args;
    const cleanGood = (goodTags ?? []).map((t) => t.trim()).filter(Boolean);
    const cleanBad = (badTags ?? []).map((t) => t.trim()).filter(Boolean);
    const tagsNote = cleanGood.length || cleanBad.length
      ? `Return tags: good[${cleanGood.join(", ")}] bad[${cleanBad.join(", ")}]`
      : null;
    const res = await ctx.db.get(reservationId);
    if (!res) throw new Error("Reservation not found");
    if (res.account_slug === "dbcinema_web") throw Error("Use the website item inspection and security settlement flow for this rental");
    for (const memberId of memberIds ?? []) {
      const member = await ctx.db.get(memberId);
      if (member?.account_slug === "dbcinema_web") throw Error("Website rentals require their own security settlement");
    }
    // Double-click / re-submit: the reservation is already completed. This is a
    // benign no-op, NOT an error — return early so the UI doesn't surface a
    // scary "Already returned" banner. Genuine bad-input/not-found throws below
    // stay intact so they DO surface.
    if (res.status === "completed") {
      return { ok: true, alreadyCompleted: true, blacklisted: false, whitelisted: false, flagged: false, reviewQueued: false, platformClosePending: !!res.platform_close_pending };
    }
    const detail = issueDetails ?? notes;
    const cn = detail ? `Condition: ${condition}. ${detail}` : `Condition: ${condition}`;
    const base = res.notes ?? "";

    // Renter CRM doc — fetched up-front because the discount/review message is
    // SUPPRESSED for anyone currently flagged or blacklisted (operator rule
    // 2026-06-15: flagged/blacklisted renters are only marked returned on the
    // platform, never rewarded with a discount or review ask).
    const maps = await renterMaps(ctx);
    const renterDoc = await renterForReservation(ctx, res, maps);
    const alreadyBadActor = !!(
      renterDoc && (renterDoc.blacklisted || renterDoc.blacklist || renterDoc.flag_on_request)
    );

    // Post-rental message. Two per-account variants, both PREPARED ONLY — the
    // actual send + platform close run through the gated hygglo-write
    // chokepoint (READ_ONLY by default), so nothing reaches a real renter yet:
    //   sendDiscount !== false  -> discount + review-request copy; the code and
    //                              percent come from the Settings drawer
    //                              (account_profiles) with hardcoded defaults
    //   sendDiscount === false  -> plain review-ask copy, no promo code (the
    //                              overlay's "don't send discount" choice)
    // Gated: good outcome only (sendReview), renter is NOT a current bad actor
    // and is NOT being flagged/blacklisted on THIS return, and the account has
    // defined copy (unknown account -> no message sent).
    const eligibleForMessage = !!sendReview && !alreadyBadActor && !blacklistRenter && !flagOnRequest;
    let reviewMessage: string | undefined;
    if (eligibleForMessage) {
      if (sendDiscount === false) {
        reviewMessage = reviewOnlyMessageFor(res.account_slug) ?? undefined;
      } else {
        const discount = await resolveReturnDiscount(ctx.db, res.account_slug);
        reviewMessage = discount
          ? (renderDiscountMessage(res.account_slug, discount.code, discount.percent) ?? undefined)
          : undefined;
      }
    }

    const resPatch: Record<string, unknown> = {
      status: "completed",
      notes: base ? `${base} | ${cn}` : cn,
      return_outcome: outcome ?? (condition === "good" ? "smooth" : "issues"),
      platform_close_pending: true,
    };
    if (cleanGood.length) resPatch.return_good_tags = cleanGood;
    if (cleanBad.length) resPatch.return_bad_tags = cleanBad;
    if (reviewMessage) resPatch.review_message = reviewMessage;
    await patchRevenueReservation(ctx, reservationId, resPatch);

    // Merged logical rental: complete every member booking too.
    for (const mid of memberIds ?? []) {
      if (mid === reservationId) continue;
      const m = await ctx.db.get(mid);
      if (m && m.status !== "completed") {
        const mb = m.notes ?? "";
        const mPatch: Record<string, unknown> = { status: "completed", notes: mb ? `${mb} | ${cn}` : cn, platform_close_pending: true };
        if (cleanGood.length) mPatch.return_good_tags = cleanGood;
        if (cleanBad.length) mPatch.return_bad_tags = cleanBad;
        await patchRevenueReservation(ctx, mid, mPatch);
      }
    }

    // Renter CRM — all REAL saves (blacklist / whitelist / flag / note log).
    const did = { blacklisted: false, whitelisted: false, flagged: false };
    if (renterDoc) {
      const log = [
        ...(renterDoc.note_log ?? []),
        { text: `Return (${condition})${detail ? ": " + detail : ""}`, at: Date.now(), source: "return-hub" },
      ];
      if (tagsNote) log.push({ text: tagsNote, at: Date.now(), source: "return-hub" });
      const patch: Record<string, unknown> = { note_log: log };
      if (blacklistRenter) {
        patch.blacklisted = true;
        patch.blacklist = true;
        patch.blacklist_reason = blacklistReason ?? `Damage on return (${condition})`;
        patch.blacklisted_at = Date.now();
        log.push({ text: `BLACKLISTED: ${blacklistReason ?? "damage on return"}`, at: Date.now(), source: "return-hub" });
        did.blacklisted = true;
      }
      if (flagOnRequest) {
        patch.flag_on_request = true;
        patch.flag_on_request_reason = detail ?? `Issue on return (${condition})`;
        patch.flag_on_request_at = Date.now();
        log.push({ text: `FLAGGED on next request: ${detail ?? "issue on return"}`, at: Date.now(), source: "return-hub" });
        did.flagged = true;
      }
      if (whitelist) {
        patch.whitelisted = true;
        patch.whitelist_reason = whitelistReason ?? "Fantastic rental";
        patch.whitelisted_at = Date.now();
        log.push({ text: `WHITELISTED${whitelistReason ? ": " + whitelistReason : ""}`, at: Date.now(), source: "return-hub" });
        did.whitelisted = true;
      }
      await ctx.db.patch(renterDoc._id, patch);
    }
    return { ok: true, ...did, reviewQueued: !!reviewMessage, platformClosePending: true };
  },
});

/**
 * Admin restore / undo of a return. Reverses `markReturned`: flips the
 * reservation (and any merged logical-group members) back from "completed" to
 * "confirmed" and CLEARS every return-side field so the rental re-appears in the
 * Return Hub (`getDueReturns`) and drops out of `pendingPlatformClose`.
 *
 * Use when a rental was marked returned but its Hygglo order was never actually
 * closed (platform_close_pending=true, platform_closed_at unset) and it now
 * needs to go back through the Return flow. This only mutates OUR Convex state —
 * it does NOT touch the Hygglo platform. Convex field-delete semantics: setting
 * an optional field to `undefined` removes it; `platform_close_pending` is set
 * to `false` so `pendingPlatformClose`'s truthiness filter excludes the row.
 */
export const adminMarkUnreturned = mutation({
  args: {
    reservationId: v.id("reservations"),
    memberIds: v.optional(v.array(v.id("reservations"))),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { reservationId, memberIds, reason }) => {
    const why = (reason ?? "manual restore").trim() || "manual restore";
    const restoreNote = `restored to return hub: ${why}`;

    const restoreOne = async (id: Id<"reservations">) => {
      const r = await ctx.db.get(id);
      if (!r) return false;
      if (r.account_slug === "dbcinema_web") throw Error("Website rental status must be managed in DB Cinema Rentals");
      // Only un-complete a completed row; leave anything else untouched so this
      // is a safe no-op on already-restored / never-completed members.
      if (r.status !== "completed") return false;
      const prev = r.notes ?? "";
      await patchRevenueReservation(ctx, id, {
        status: "confirmed",
        platform_close_pending: false,
        platform_closed_at: undefined,
        return_outcome: undefined,
        review_message: undefined,
        notes: prev ? `${prev} | ${restoreNote}` : restoreNote,
      });
      return true;
    };

    const restored: string[] = [];
    if (await restoreOne(reservationId)) restored.push(String(reservationId));
    for (const mid of memberIds ?? []) {
      if (mid === reservationId) continue;
      if (await restoreOne(mid)) restored.push(String(mid));
    }

    // Mirror the restore into the renter's note_log (the real audit trail), so
    // the CRM shows why this rental went back into the Hub.
    const res = await ctx.db.get(reservationId);
    if (res) {
      const maps = await renterMaps(ctx);
      const renterDoc = await renterForReservation(ctx, res, maps);
      if (renterDoc) {
        const log = [
          ...(renterDoc.note_log ?? []),
          { text: restoreNote, at: Date.now(), source: "return-hub" },
        ];
        await ctx.db.patch(renterDoc._id, { note_log: log });
      }
    }

    return { ok: true as const, restored, count: restored.length };
  },
});

/**
 * Reservations marked returned in our system but not yet closed on the Hygglo
 * platform. Read-only feed for the return-finalize CLI (which is gated by
 * READ_ONLY_MODE — see src/lib/hygglo-write.ts).
 */
export const pendingPlatformClose = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status_close_pending", (q) =>
        q.eq("status", "completed").eq("platform_close_pending", true),
      )
      .collect();
    return rows
      .filter((r) => {
        const rr = r as { platform_close_pending?: boolean; platform_closed_at?: number };
        return rr.platform_close_pending && !rr.platform_closed_at && !!r.hygglo_order_id;
      })
      .map((r) => ({
        reservationId: r._id,
        account_slug: r.account_slug,
        hygglo_order_id: r.hygglo_order_id,
        review_message: (r as { review_message?: string }).review_message ?? null,
      }));
  },
});




/**
 * Stamp a reservation as closed on the Hygglo platform (idempotency guard for
 * the return-finalize CLI). Called ONLY after `returnOrder` actually succeeds on
 * the platform, so the row drops out of `pendingPlatformClose` and is never
 * re-marked / re-messaged on a subsequent run. Until writes go live the CLI runs
 * READ-ONLY (returnOrder -> skipped) and never calls this, so rows stay pending.
 */
export const markPlatformClosed = mutation({
  args: { reservationId: v.id("reservations") },
  handler: async (ctx, { reservationId }) => {
    const r = await ctx.db.get(reservationId);
    if (!r) return { ok: false as const };
    await patchRevenueReservation(ctx, reservationId, {
      platform_close_pending: false,
      platform_closed_at: Date.now(),
      auto_close_last_error: undefined,
    });
    return { ok: true as const };
  },
});

/**
 * One-time normalization for rows closed before `markPlatformClosed` began
 * clearing the pending flag. Keeping the composite true-slice small is what
 * makes Return Hub and close retries cheap as completed history grows.
 */
export const normalizeClosedPlatformPending = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status_close_pending", (q) =>
        q.eq("status", "completed").eq("platform_close_pending", true),
      )
      .collect();
    let normalized = 0;
    for (const row of rows) {
      if (row.platform_closed_at == null) continue;
      await patchRevenueReservation(ctx, row._id, { platform_close_pending: false });
      normalized += 1;
    }
    return { scanned: rows.length, normalized };
  },
});

/**
 * Internal feed for the auto-close drain (convex/returns_autoclose.ts). Same
 * filter as `pendingPlatformClose` but returns the richer fields the drain needs
 * for eligibility (return_outcome, case_open, blacklist/flag trust) and partial-
 * failure idempotency (per-step stamps). Kept separate from the public
 * `pendingPlatformClose` so the existing CLI consumer's shape is untouched.
 */
export const pendingPlatformCloseInternal = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status_close_pending", (q) =>
        q.eq("status", "completed").eq("platform_close_pending", true),
      )
      .collect();
    const pending = rows.filter((r) => {
      const rr = r as { platform_close_pending?: boolean; platform_closed_at?: number };
      return rr.platform_close_pending && !rr.platform_closed_at && !!r.hygglo_order_id;
    });
    const maps = await renterMaps(ctx);
    const out: Array<{
      reservationId: Id<"reservations">;
      account_slug: string | undefined;
      hygglo_order_id: string | undefined;
      review_message: string | null;
      return_outcome: string | null;
      case_open: boolean;
      blacklisted: boolean;
      flagged: boolean;
      platform_returned_at: number | null;
      review_done_at: number | null;
      msg_done_at: number | null;
      auto_close_attempts: number;
    }> = [];
    for (const r of pending) {
      const rr = r as {
        return_outcome?: string;
        case_open?: boolean;
        review_message?: string;
        platform_returned_at?: number;
        review_done_at?: number;
        msg_done_at?: number;
        auto_close_attempts?: number;
      };
      const renterDoc = await renterForReservation(ctx, r, maps);
      const blacklisted = !!(
        renterDoc && (renterDoc.blacklisted || renterDoc.blacklist)
      );
      const flagged = !!(renterDoc && renterDoc.flag_on_request);
      out.push({
        reservationId: r._id,
        account_slug: r.account_slug,
        hygglo_order_id: r.hygglo_order_id,
        review_message: rr.review_message ?? null,
        return_outcome: rr.return_outcome ?? null,
        case_open: !!rr.case_open,
        blacklisted,
        flagged,
        platform_returned_at: rr.platform_returned_at ?? null,
        review_done_at: rr.review_done_at ?? null,
        msg_done_at: rr.msg_done_at ?? null,
        auto_close_attempts: rr.auto_close_attempts ?? 0,
      });
    }
    return out;
  },
});

/**
 * Per-step idempotency stamp for the auto-close drain. Patches only the supplied
 * stamp fields (each marks one Hygglo write as confirmed-sent) so a re-run never
 * repeats a completed step. `platform_closed_at` is set via `markPlatformClosed`
 * (the FINAL stamp that drops the row from the pending feed).
 */
export const stampAutoCloseStep = internalMutation({
  args: {
    reservationId: v.id("reservations"),
    platform_returned_at: v.optional(v.number()),
    review_done_at: v.optional(v.number()),
    msg_done_at: v.optional(v.number()),
  },
  handler: async (ctx, { reservationId, ...stamps }) => {
    const patch: Record<string, number> = {};
    if (stamps.platform_returned_at !== undefined) patch.platform_returned_at = stamps.platform_returned_at;
    if (stamps.review_done_at !== undefined) patch.review_done_at = stamps.review_done_at;
    if (stamps.msg_done_at !== undefined) patch.msg_done_at = stamps.msg_done_at;
    if (Object.keys(patch).length) await patchRevenueReservation(ctx, reservationId, patch);
    return { ok: true as const };
  },
});

/**
 * Record a failed auto-close pass: increment the attempt counter and store the
 * last error. Leaves the row pending so the drain retries it next cron tick.
 */
export const recordAutoCloseFailure = internalMutation({
  args: { reservationId: v.id("reservations"), error: v.string() },
  handler: async (ctx, { reservationId, error }) => {
    const r = await ctx.db.get(reservationId);
    if (!r) return { ok: false as const };
    const prev = (r as { auto_close_attempts?: number }).auto_close_attempts ?? 0;
    await patchRevenueReservation(ctx, reservationId, {
      auto_close_attempts: prev + 1,
      auto_close_last_error: error.slice(0, 500),
    });
    return { ok: true as const };
  },
});

/**
 * T4: listObsolete — cancelled/rejected orders (lost revenue / dead deals)
 */
export const listObsolete = internalQuery({
  args: {
    paginationOpts: paginationOptsValidator,
    sinceTs: v.optional(v.number()),
  },
  handler: async (ctx, { paginationOpts, sinceTs }) => {
    const page = await ctx.db
      .query("reservations")
      .filter((q) => q.eq(q.field("is_obsolete"), true))
      .paginate(paginationOpts);
    const filtered = page.page.filter(
      (r) => !sinceTs || (r.v1_updated_at ?? r._creationTime) >= sinceTs,
    );
    const rows = await Promise.all(
      filtered.map(async (r) => {
        // Use the denormalized renter_name instead of an N+1 renter doc
        // point-read — only the display name was used.
        const renterName: string | null = r.renter_name ?? null;
        return {
          order_id: r.hygglo_order_id ?? null,
          account: r.account_slug ?? null,
          order_step: r.order_step ?? null,
          obsolete_reason: r.obsolete_reason ?? "other",
          renter_name: renterName,
          start_date: r.start_date ?? null,
          end_date: r.end_date ?? null,
          items: r.items ?? [],
          last_seen_at: r.v1_updated_at ?? r._creationTime,
        };
      }),
    );
    return {
      page: rows,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

/**
 * T4: getPipelineCounts — aggregate active order counts per order_step
 */
export const getPipelineCounts = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("reservations").collect();
    const counts: Record<string, number> = {};
    for (const r of rows) {
      if (r.is_obsolete) continue;
      const step = r.order_step ?? "UNKNOWN";
      counts[step] = (counts[step] ?? 0) + 1;
    }
    const paidSteps = [
      "FUNDS_RESERVED",
      "VERIFIED",
      "BOOKED_AFTER_VERIFIED",
      "DELIVERED",
      "RETURNED",
    ];
    const paidCount = paidSteps.reduce((sum, s) => sum + (counts[s] ?? 0), 0);
    const requestedCount = (counts["REQUEST"] ?? 0) + (counts["APPROVED"] ?? 0);
    return {
      perStep: counts,
      summary: {
        requested_unpaid: requestedCount,
        paid_active: paidCount,
        unknown: counts["UNKNOWN"] ?? 0,
      },
    };
  },
});

/**
 * Wave 2 Task 5: listForReconcile — projection-trimmed reservation rows for
 * hold reconciliation. Returns only the ~15 fields that
 * src/lib/reconcile-holds.ts:ReservationInput actually reads, not the full
 * 50KB rich payload (which includes raw Hygglo `order` JSON, photos_urls,
 * ai_decision blobs, notes, etc.).
 *
 * Pass 13a (2026-05-26): replaced `.filter().collect()` full-table scan
 * with `withIndex("by_account_slug")` lookup and explicit projection. Was
 * the largest single Convex-bandwidth cost source (~729 MB/day) — invoked
 * every 5 min from poll-hygglo.ts × 2 accounts.
 *
 * 2026-07-12 cost audit: by_account_slug still read the account's ENTIRE
 * history (years of immutable past rows, ~700 fat docs/cycle) to derive
 * forward-looking holds (forwardCapDays=180). Holds can only come from
 * rows whose rental window touches [today, +180d]; no real Hygglo rental
 * runs 400 days, so rows with start_date older than 400d can produce no
 * hold — and their stale-hold deletions (obsolete/cancelled transitions)
 * happened in the cycles when they transitioned, on dates that are now in
 * the past. Composite by_account_start bounds the scan to the live tail.
 * Rows with undefined start_date are excluded by the index range; they
 * were already useless to reconcile (computeHoldsForReservations skips
 * date-less rows) and harmless to drop.
 */
export const listForReconcile = query({
  args: { account_slug: v.string() },
  handler: async (ctx, { account_slug }) => {
    useReservationReadModel(ctx);
    const lookback = new Date();
    lookback.setDate(lookback.getDate() - 400);
    const lookbackStr = lookback.toISOString().slice(0, 10);
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_account_start", (q) =>
        q.eq("account_slug", account_slug).gte("start_date", lookbackStr))
      .collect();
    return rows.map((r) => ({
      _id: r._id,
      hygglo_order_id: r.hygglo_order_id,
      account_slug: r.account_slug,
      start_date: r.start_date,
      end_date: r.end_date,
      pickup_date: (r as { pickup_date?: string }).pickup_date,
      return_date: (r as { return_date?: string }).return_date,
      order_step: r.order_step,
      status: r.status,
      is_obsolete: r.is_obsolete,
      items: r.items,
      resolved_items: (r as { resolved_items?: Array<{ item_id: string; qty?: number }> }).resolved_items,
      expanded_items: (r as { expanded_items?: Array<{ item_id: string; qty?: number }> }).expanded_items,
      renter_name: r.renter_name,
    }));
  },
});

/**
 * Lean storefront availability feed. DB Cinema refreshes availability every
 * 15 minutes, so it must not pull the 400-day reconciliation/demand window on
 * every cycle. Demand history continues to use listForReconcile once daily.
 */
export const listActiveForStorefront = query({
  args: { account_slug: v.string() },
  handler: async (ctx, { account_slug }) => {
    useReservationReadModel(ctx);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const dated = await ctx.db
      .query("reservations")
      .withIndex("by_account_end", (q) =>
        q.eq("account_slug", account_slug).gte("end_date", yesterday))
      .collect();
    // Custody does not end because a scheduled return date passed. Keep older
    // DELIVERED equipment in the stock feed until an actual return is recorded.
    const delivered = (await ctx.db.query("reservations")
      .withIndex("by_account_order_step", q => q.eq("account_slug", account_slug).eq("order_step", "DELIVERED")).collect())
      .filter(r => r.account_slug === account_slug && r.status === "confirmed" && !r.is_obsolete);
    const rows = [...new Map([...dated, ...delivered].map(r => [r._id, r])).values()];
    const [inventory, indexRows, overrideRows] = await Promise.all([
      ctx.db.query("items").collect(),ctx.db.query("hygglo_product_index").collect(),
      ctx.db.query("listing_resolution_override").withIndex("by_account_product", q => q.eq("account_slug", account_slug)).collect(),
    ]);
    const productIndex = buildProductIndexMap(indexRows), overrides = await loadCanonicalListingAllocation(ctx,inventory,overrideRows,rows);
    return rows.map((r) => ({
      _id: r._id,
      hygglo_order_id: r.hygglo_order_id,
      start_date: r.start_date,
      end_date: r.end_date,
      pickup_date: r.pickup_date,
      return_date: r.return_date,
      order_step: r.order_step,
      status: r.status,
      is_obsolete: r.is_obsolete,
      items: r.items,
      physical_items: [...reservationItemUnits(r,productIndex,overrides,inventory)].map(([item_id,qty]) => ({item_id,qty})),
      resolved_items: (r as { resolved_items?: Array<{ item_id: string; item_name_canonical?: string; qty?: number }> }).resolved_items,
    }));
  },
});

// Lookup by Hygglo order ID (used by backfill scripts and reconciliation tools)
export const getByHygglo = query({
  args: { hygglo_order_id: v.string() },
  handler: async (ctx, { hygglo_order_id }) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_hygglo_order_id", (q) =>
        q.eq("hygglo_order_id", hygglo_order_id)
      )
      .collect();
    return rows[0] ? withoutPrivateWebsiteData(rows[0]) : null;
  },
});

// Admin backfill mutation — direct status override with audit trail.
// Used for one-off corrections (e.g. v1-imported rows skipped by poller guard).
export const adminSetStatus = mutation({
  args: {
    reservation_id: v.id("reservations"),
    new_status: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, { reservation_id, new_status, reason }) => {
    const existing = await ctx.db.get(reservation_id);
    if (!existing) throw new Error(`Reservation ${reservation_id} not found`);
    if (existing.account_slug === "dbcinema_web") throw Error("Website rental status must be managed in DB Cinema Rentals");
    const prev = existing.status;
    if (prev === new_status) return { reservation_id, prev, new_status, reason, skipped: true };
    await patchRevenueReservation(ctx, reservation_id, { status: new_status });
    return { reservation_id, prev, new_status, reason, skipped: false };
  },
});

// B-3: list pending rentals for dashboard chat tool
// NOTE: Index-based filter replaced with full collect + permissive client-side filter
// because prod data has zero rows with status="pending_review". All 138 rows are
// legacy rows with order_step undefined. We must also match modern REQUEST/APPROVED
// order_step values and old "pending" status strings.
// Also match rows where booking_status === "pending_review" (captured from Hygglo since
// many "pending_review" orders have order_step=APPROVED already — renter approved by owner
// but renter hasn't paid yet).
export const listPending = internalQuery({
  args: {
    paginationOpts: paginationOptsValidator,
    accountSlug: v.optional(v.string()),
    // verified_only=true keeps the strict dashboard semantics (escrow paid +
    // verifying). Default false matches chat expectations: "what's pending"
    // means the whole pre-handover pipeline (REQUEST / APPROVED /
    // FUNDS_RESERVED / VERIFIED). v1 chat returned ~15 items here; v2 was
    // returning 0 because nothing happens to be in VERIFIED right now.
    verified_only: v.optional(v.boolean()),
  },
  handler: async (ctx, { paginationOpts, accountSlug, verified_only }) => {
    // See convex/order_step_semantics.ts for full semantics.
    const PIPELINE = new Set(["REQUEST", "APPROVED", "FUNDS_RESERVED", "VERIFIED"]);
    const page = await ctx.db
      .query("reservations")
      .order("desc")
      .paginate(paginationOpts);
    let rows = page.page.filter((r) => {
      if (r.is_obsolete === true) return false;
      if (verified_only === true) return r.order_step === "VERIFIED";
      return r.order_step !== undefined && PIPELINE.has(r.order_step);
    });
    if (accountSlug) {
      rows = rows.filter((r) => r.account_slug === accountSlug);
    }
    const rentals = await Promise.all(
      rows.map(async (r) => {
        // Use the denormalized renter_name instead of an N+1 renter doc
        // point-read — only the display name was used.
        const renterName = r.renter_name ?? '';
        return {
          id: r._id,
          accountSlug: r.account_slug,
          item: (r.items ?? []).map((i) => i.item_name).join(', '),
          renter: renterName,
          start_date: r.start_date,
          end_date: r.end_date,
          gross: r.gross_paid_gbp ?? 0,
          order_step: r.order_step ?? null,
        };
      })
    );
    return {
      count: rentals.length,
      rentals,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

/**
 * Fix D — Backfill: re-derive status from order_step for all existing rows.
 * Corrects ~10 rows wrongly tagged status=pending_review due to sourceFilter bug.
 */
export const adminFixStatusFromStep = mutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("reservations").collect();
    let fixed = 0;
    // v1 parity (app.service.ts:244): APPROVED-but-unpaid is a phantom. Only
    // FUNDS_RESERVED+ rows have money locked in and count as confirmed.
    const PENDING = new Set(["REQUEST", "APPROVED"]);
    const PAID = new Set(["FUNDS_RESERVED", "VERIFIED", "BOOKED_AFTER_VERIFIED", "DELIVERED"]);
    const COMPLETED = new Set(["RETURNED", "REVIEWED"]);
    const CANCELLED_STEPS = new Set(["CANCELED", "VERIFICATION_FAILED"]);
    for (const r of rows) {
      let newStatus: string | null = null;
      if (PENDING.has(r.order_step ?? "")) newStatus = "pending_review";
      else if (PAID.has(r.order_step ?? "")) newStatus = "confirmed";
      else if (COMPLETED.has(r.order_step ?? "")) newStatus = "completed";
      else if (CANCELLED_STEPS.has(r.order_step ?? "")) newStatus = "cancelled";
      if (newStatus && r.status !== newStatus) {
        await patchRevenueReservation(ctx, r._id, { status: newStatus });
        fixed++;
      }
    }
    return { total: rows.length, fixed };
  },
});

/**
 * Mark status=confirmed rows whose end_date passed more than 1 day ago as
 * completed. Hygglo drops these orders from all filters once they wrap up,
 * so the poller never sees them again — but our local copy keeps the old
 * "confirmed" status forever, inflating the Active widget's ongoing count.
 * Idempotent. Safe to run on every cron after the poll.
 */
/** Internal-cron variant of adminCompleteStaleConfirmed (same body). */
export const completeStaleConfirmedCron = internalMutation({
  args: {},
  handler: async (ctx) => {
    const dateCutoff = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const freshThreshold = Date.now() - 2 * 60 * 60 * 1000;
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", "confirmed"))
      .collect();
    let completed = 0;
    for (const r of rows) {
      if (r.status !== "confirmed") continue;
      if (r.is_obsolete) continue;
      if (!r.end_date) continue;
      if ((r.end_date as string) >= dateCutoff) continue;
      // Hygglo keeps rentals in `current` until owner verifies return. Skip rows
      // where gear is still with the renter (order_step ∈ {RETURNED, DELIVERED})
      // so we don't auto-demote them to `completed` and hide them from the
      // double-booking detector.
      if (r.order_step === "RETURNED" || r.order_step === "DELIVERED") continue;
      // 2026-05-20: don't auto-complete rows where the renter still has the gear.
      // Hygglo classifies DELIVERED/BOOKED_AFTER_VERIFIED rows as "current" until
      // marked returned/reviewed — they're not actually done.
      if (r.order_step === "BOOKED_AFTER_VERIFIED") continue;
      const lastPolled =
        (r as { last_polled_at?: number }).last_polled_at ??
        (r as { _creationTime?: number })._creationTime ??
        0;
      if (lastPolled >= freshThreshold) continue;
      await patchRevenueReservation(ctx, r._id, { status: "completed" });
      completed++;
    }
    return { total: rows.length, completed };
  },
});

/**
 * Sibling of completeStaleConfirmedCron for PENDING rows (2026-06-25).
 *
 * Root cause of "stale pending forever": Hygglo drops an order from every list
 * filter once it resolves, so the poller never re-sees it. completeStale*
 * handles dropped CONFIRMED rows (→ completed) but pending_review rows had no
 * handler — a request that expired/was cancelled (renter never paid) stayed
 * `pending_review` indefinitely (Peter O 4029860: CANCELED on Hygglo, stuck
 * pending_review for 6 days). A pending row whose rental END date has passed
 * can never reach payment, so once Hygglo has also dropped it from the filters
 * (stale last_polled_at), demote it to cancelled + obsolete and clear any
 * awaiting-approval flag. Live-polled rows (fresh last_polled_at) are left
 * alone — they're genuinely still pending.
 */
export const cancelStalePendingCron = internalMutation({
  args: {},
  handler: async (ctx) => {
    const dateCutoff = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const freshThreshold = Date.now() - 2 * 60 * 60 * 1000;
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", "pending_review"))
      .collect();
    let cancelled = 0;
    for (const r of rows) {
      if (r.status !== "pending_review") continue;
      if (r.is_obsolete) continue;
      if (!r.end_date) continue;
      if ((r.end_date as string) >= dateCutoff) continue; // rental not over yet
      const lastPolled =
        (r as { last_polled_at?: number }).last_polled_at ??
        (r as { _creationTime?: number })._creationTime ??
        0;
      if (lastPolled >= freshThreshold) continue; // still polled = genuinely pending
      await patchRevenueReservation(ctx, r._id, {
        status: "cancelled",
        is_obsolete: true,
        obsolete_reason: "renter_cancelled",
        ...(((r as { awaiting_owner_action?: boolean }).awaiting_owner_action) && {
          awaiting_owner_action: false,
        }),
      });
      cancelled++;
    }
    return { total: rows.length, cancelled };
  },
});

/**
 * Propagate confirmed handover times across a renter's grouped orders
 * (2026-06-25, Nartay). When someone books several listings as ONE rental, the
 * negotiated pickup/return time usually gets recorded on only ONE of the orders
 * (the chat where it was agreed) — the others stay timeless, so they don't sit
 * in the right calendar slot. Group confirmed reservations by renter + account +
 * overlapping period (same rule the calendar merges with) and copy the confirmed
 * pickup (date+time+method) and return (date+time+method) onto the members that
 * lack them. Only FILLS blanks — never overrides an order's own confirmed time.
 */
export const propagateGroupedTimesCron = internalMutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", "confirmed"))
      .collect();
    const live = all.filter(
      (r) => !r.is_obsolete && !!r.start_date && !!r.end_date,
    );
    const gids = renterPeriodGroupIds(live as unknown as ReservationRow[]);
    const groups = new Map<string, typeof live>();
    for (const r of live) {
      const g = gids.get(r._id) ?? r._id;
      const arr = groups.get(g);
      if (arr) arr.push(r);
      else groups.set(g, [r]);
    }
    type R = (typeof live)[number];
    const pt = (r: R) => (r as { pickup_time?: string | null }).pickup_time;
    const rt = (r: R) => (r as { return_time?: string | null }).return_time;
    let patched = 0;
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      // Source pickup: earliest-pickup member that HAS a confirmed time; source
      // return: latest-return member that HAS one.
      const pSrc = members
        .filter((m) => pt(m))
        .sort((a, b) => displayPickupDate(a).localeCompare(displayPickupDate(b)))[0];
      const rSrc = members
        .filter((m) => rt(m))
        .sort((a, b) => displayReturnDate(b).localeCompare(displayReturnDate(a)))[0];
      if (!pSrc && !rSrc) continue;
      // A grouped member whose pickup ends up AFTER its return is broken (a
      // time was filled against a mismatched date) — re-align it to the source.
      const invalidPickup = (m: R): boolean => {
        const p = pt(m);
        const r = rt(m);
        if (!p || !r) return false;
        const pd = displayPickupDate(m);
        const rd = displayReturnDate(m);
        return pd !== rd ? pd > rd : p > r;
      };
      for (const m of members) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const patch: Record<string, any> = {};
        const mm = m as {
          pickup_date?: string | null;
          pickup_method?: string | null;
          return_date?: string | null;
          return_method?: string | null;
        };
        const ps = pSrc as typeof mm | undefined;
        const rs = rSrc as typeof mm | undefined;
        // It's ONE physical handover for the whole rental, so align the date to
        // the source too (not just when blank) — otherwise a member that had a
        // bare pickup_date but no time ends up with pickup-after-return.
        if (ps && (!pt(m) || (m._id !== pSrc!._id && invalidPickup(m)))) {
          patch.pickup_time = pt(pSrc!);
          if (ps.pickup_date) patch.pickup_date = ps.pickup_date;
          if (ps.pickup_method && !mm.pickup_method) patch.pickup_method = ps.pickup_method;
        }
        if (rs && !rt(m)) {
          patch.return_time = rt(rSrc!);
          if (rs.return_date) patch.return_date = rs.return_date;
          if (rs.return_method && !mm.return_method) patch.return_method = rs.return_method;
        }
        if (Object.keys(patch).length > 0) {
          await patchRevenueReservation(ctx, m._id, patch);
          patched++;
        }
      }
    }
    return { groups: groups.size, patched };
  },
});

export const adminCompleteStaleConfirmed = mutation({
  args: {},
  handler: async (ctx) => {
    const dateCutoff = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    // last_polled_at older than 2 hours → Hygglo dropped the row from every
    // filter and the poller stopped refreshing it. Two hours is roughly four
    // poll cycles, giving plenty of buffer for a single missed run.
    const freshThreshold = Date.now() - 2 * 60 * 60 * 1000;
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", "confirmed"))
      .collect();
    let completed = 0;
    for (const r of rows) {
      if (r.status !== "confirmed") continue;
      if (r.is_obsolete) continue;
      if (!r.end_date) continue;
      if ((r.end_date as string) >= dateCutoff) continue;
      // Hygglo keeps rentals in `current` until owner verifies return. Skip rows
      // where gear is still with the renter (order_step ∈ {RETURNED, DELIVERED})
      // so we don't auto-demote them to `completed` and hide them from the
      // double-booking detector.
      if (r.order_step === "RETURNED" || r.order_step === "DELIVERED") continue;
      // 2026-05-20: don't auto-complete rows where the renter still has the gear.
      // Hygglo classifies DELIVERED/BOOKED_AFTER_VERIFIED rows as "current" until
      // marked returned/reviewed — they're not actually done.
      if (r.order_step === "BOOKED_AFTER_VERIFIED") continue;
      const lastPolled =
        (r as { last_polled_at?: number }).last_polled_at ??
        (r as { _creationTime?: number })._creationTime ??
        0;
      if (lastPolled >= freshThreshold) continue; // poller saw it recently
      await patchRevenueReservation(ctx, r._id, { status: "completed" });
      completed++;
    }
    return { total: rows.length, completed, dateCutoff, freshThreshold };
  },
});

/**
 * Patch missing rich fields (renter_name, order_step, photos_urls, etc.) on
 * an existing reservation, keyed by hygglo_order_id. Used by the
 * sync-from-exciting-lion-29 backfill script to repair rows the Trigger.dev
 * poller wrote to the wrong Convex deployment.
 *
 * Only fills BLANK fields — never overwrites already-populated values, so the
 * script is idempotent and safe to re-run.
 */
export const adminPatchRichFieldsByHyggloId = mutation({
  args: {
    hygglo_order_id: v.string(),
    renter_name: v.optional(v.string()),
    order_step: v.optional(v.string()),
    booking_status: v.optional(v.string()),
    pickup_time: v.optional(v.string()),
    return_time: v.optional(v.string()),
    pickup_date: v.optional(v.string()),
    photos_urls: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_hygglo_order_id", (q) =>
        q.eq("hygglo_order_id", args.hygglo_order_id),
      )
      .collect();
    if (rows.some(r => r.account_slug === "dbcinema_web") && (args.order_step !== undefined || args.booking_status !== undefined)) throw Error("Website approval and collection must be managed in DB Cinema Rentals");
    let patched = 0;
    for (const r of rows) {
      const patch: Record<string, unknown> = {};
      if (args.renter_name && !r.renter_name) patch.renter_name = args.renter_name;
      if (args.order_step && !r.order_step) {
        const allowed = new Set([
          "REQUEST", "APPROVED", "FUNDS_RESERVED", "VERIFIED",
          "BOOKED_AFTER_VERIFIED", "DELIVERED", "RETURNED", "REVIEWED",
          "CANCELED", "VERIFICATION_FAILED",
        ]);
        if (allowed.has(args.order_step)) patch.order_step = args.order_step;
      }
      if (args.booking_status && !r.booking_status) patch.booking_status = args.booking_status;
      if (args.pickup_time && !r.pickup_time) patch.pickup_time = args.pickup_time;
      if (args.return_time && !r.return_time) patch.return_time = args.return_time;
      if (args.pickup_date && !r.pickup_date) patch.pickup_date = args.pickup_date;
      if (
        args.photos_urls &&
        args.photos_urls.length > 0 &&
        (!r.photos_urls || r.photos_urls.length === 0)
      ) {
        patch.photos_urls = args.photos_urls;
      }
      if (Object.keys(patch).length > 0) {
        await patchRevenueReservation(ctx, r._id, patch);
        patched++;
      }
    }
    return { rows: rows.length, patched };
  },
});

/**
 * Lightweight list of reservations missing rich fields, capped to the
 * dashboard window. Used by the backfill script to know which orders
 * to fetch from the source-of-truth deployment.
 */
export const adminListNeedsRichBackfill = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("reservations").collect();
    const missing: Array<{ hygglo_order_id: string; account_slug: string }> = [];
    for (const r of rows) {
      if (!r.hygglo_order_id) continue;
      const needs =
        !r.renter_name ||
        !r.order_step ||
        !r.photos_urls ||
        r.photos_urls.length === 0;
      if (needs) {
        missing.push({
          hygglo_order_id: r.hygglo_order_id,
          account_slug: r.account_slug ?? "",
        });
      }
    }
    return missing;
  },
});

/**
 * Wave 4 — Internal query consumed by the `hygglo_poll` Mastra workflow.
 *
 * Returns pending reservations that do NOT yet have a corresponding
 * `ai_decision` row (regardless of decision status). This is the net-new
 * surface for the AI decision step.
 */
export const listPendingWithoutDecision = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const pending = await ctx.db
      .query("reservations")
      .withIndex("by_status", (q) => q.eq("status", "pending_review"))
      .order("desc")
      .take(limit ?? 50);

    const out: typeof pending = [];
    for (const r of pending) {
      const decided = await ctx.db
        .query("ai_decision")
        .withIndex("by_reservation", (q) => q.eq("reservation_id", r._id))
        .first();
      if (!decided) out.push(r);
    }
    return out.map(withoutPrivateWebsiteData);
  },
});

/**
 * Phase 12.4 — patch hygglo_items[] / image_hints[] / photos_urls on an
 * existing reservation row by hygglo_order_id. Repopulates stuck rows
 * without going through upsertOrderAsReservation (which re-writes
 * `items: args.items` and trips the strict schema validator when the items
 * carry the PASS-10 `image` / `type` / `product_id` / `slug` shape).
 *
 * Also fires the listing_images write-through so the dashboard image bank
 * picks up product_ids on the same beat.
 */
export const patchHyggloItemsByOrderId = internalMutation({
  args: {
    account_slug: v.string(),
    hygglo_order_id: v.string(),
    hygglo_items: v.array(
      v.object({
        name: v.string(),
        image_url: v.union(v.string(), v.null()),
        type: v.string(),
        qty: v.optional(v.number()),
        product_id: v.optional(v.number()),
        slug: v.optional(v.string()),
      }),
    ),
    image_hints: v.optional(
      v.array(
        v.object({
          item_name: v.string(),
          item_name_normalised: v.string(),
          image_url: v.string(),
          source: v.union(
            v.literal("hygglo_per_item"),
            v.literal("hygglo_order"),
            v.literal("manual_override"),
          ),
          captured_at: v.number(),
        }),
      ),
    ),
    photos_urls: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("reservations")
      .withIndex("by_hygglo_order_id", (q) =>
        q.eq("hygglo_order_id", args.hygglo_order_id),
      )
      .collect();
    let patched = 0;
    for (const r of rows) {
      if (r.account_slug && r.account_slug !== args.account_slug) continue;
      const patch: Record<string, unknown> = {
        hygglo_items: args.hygglo_items,
        last_polled_at: Date.now(),
      };
      if (args.image_hints && args.image_hints.length > 0)
        patch.image_hints = args.image_hints;
      if (args.photos_urls && args.photos_urls.length > 0)
        patch.photos_urls = args.photos_urls;
      await patchRevenueReservation(ctx, r._id, patch);
      patched++;
    }
    return { rows: rows.length, patched };
  },
});

/**
 * Phase 12.4 — list ACTIVE reservations whose hygglo_items[] are missing
 * product_id (i.e. rows polled before PASS-10 landed).
 */
export const listStuckActive = internalQuery({
  args: {},
  handler: async (ctx) => {
    const today = new Date().toISOString().slice(0, 10);
    const rows = await ctx.db.query("reservations").collect();
    return rows
      .filter((r) => {
        if (r.status !== "confirmed") return false;
        if (r.is_obsolete === true) return false;
        if (!r.end_date || (r.end_date as string) < today) return false;
        if (!r.hygglo_order_id || !r.account_slug) return false;
        const hi = (r as any).hygglo_items as Array<any> | undefined;
        if (!Array.isArray(hi) || hi.length === 0) return false;
        return hi.some(
          (h) => h == null || h.product_id == null || h.image_url == null,
        );
      })
      .map((r) => ({
        _id: r._id,
        hygglo_order_id: r.hygglo_order_id as string,
        account_slug: r.account_slug as string,
      }));
  },
});

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getDueReturns = internalQueryOf(getDueReturns);

// Privileged caller counterpart; shares the original handler and validators.
export const __service_markPlatformClosed = internalMutationOf(markPlatformClosed);

// Privileged caller counterpart; shares the original handler and validators.
export const __service_markReturned = internalMutationOf(markReturned);

/** Privileged reads used only after storefront service authentication. */
export const __service_listActiveForStorefront = internalQueryOf(listActiveForStorefront);
export const __service_listDemandForStorefront = internalQueryOf(listForReconcile);
