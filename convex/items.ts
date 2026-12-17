
import { startDateWindow, type ItemAnalyticsInputs, type PricingAnalyticsInputs } from "./lib/analytics_source_order";
import { ownerAnalyticsCovers, priceAnalyticsKey, readOwnerAnalytics } from "./lib/owner_analytics";
import { readFullInventory } from "./lib/inventory_read";
import { loadPricingRows } from "./lib/pricing_input_cache";
import { patchStockInput } from "./lib/stock_input_writes";
import { shortItemName } from "./lib/item_display_name";
import { mutation, query, internalQuery, internalQueryOf, requireOwner } from "./owner_functions";
import { isSelectableListingMappingItem } from "./lib/listing_mapping_review";
import { readSharedStock } from "./lib/shared_stock_cache";
import { isPaid } from "./order_step_semantics";
import { v } from "convex/values";

import { infoPoolEnabledAccounts } from "./lib/feature_flags_helper";
import {
  FAST_WIDGET_MAX_AGE_MS,
  SLOW_WIDGET_MAX_AGE_MS,
  readWidgetMv,
  widgetSlugKey,
} from "./lib/widget_mv";
import type { Doc, Id } from "./_generated/dataModel";
import { isConfirmedWithDates, isPaidWithV1Legacy } from "./lib/reservations/predicates";
import { hasOwnerPinnedDailyRate } from "./lib/pricing_recommendation_target";
// Attribution engine (was gated by `use_new_attribution_engine` — Phase 6 cutover).
import {
  attributeRevenue,
  type RentalForAttribution,
} from "./lib/revenue_attribution";
// Equivalence-class fallback: maps marketing-listing titles to the closest
// OWNED MASTER_INVENTORY SKU when direct resolution returns nothing. Powers
// the "circle item tracker" so e.g. denied GoPro listings still contribute
// activity to the GoPro 12 Hero (or Osmo Action) circle. See
// convex/lib/listing_equivalence.ts for the editable keyword map.
// EQ-A: load runtime-editable map from settings (override) → in-code default.
import {
  loadEquivalenceMap,
  resolveListingToInventoryWithMap,
} from "./lib/listing_equivalence";

// Re-export image-resolution helpers for backward compatibility — other widget
// files may import from `./items` or `./lib/imageResolution` directly.
// Per FIX-DESIGN §4.3 (Phase 7).
export {
  resolveImageForReservationItem,
  buildSharedImageBlacklist,
  normaliseItemName,
} from "./lib/imageResolution";

// ─── Shared resolver-output reader ─────────────────────────────────────
// Prefers expanded_items (bundle-decomposed, per-physical qty). Falls back
// to resolved_items + qty:1 when expansion has not run yet on the row.
// Strict id-only — no fuzzy substring matching.
type ResolverItem = { item_id: string; item_name_canonical: string; qty: number };
function readResolverItems(r: {
  expanded_items?: Array<{ item_id: string; item_name_canonical: string; qty: number }>;
  resolved_items?: Array<{ item_id: string; item_name_canonical: string; qty?: number }>;
}): ResolverItem[] {
  if (r.expanded_items && r.expanded_items.length > 0) {
    return r.expanded_items.map((x) => ({
      item_id: x.item_id,
      item_name_canonical: x.item_name_canonical,
      qty: x.qty,
    }));
  }
  return (r.resolved_items ?? []).map((x) => ({
    item_id: x.item_id,
    item_name_canonical: x.item_name_canonical,
    qty: x.qty ?? 1,
  }));
}

/**
 * W10 Item Revenue Panel - ranked list by revenue over a period.
 *
 * @deprecated for UI use (Phase 2.2, 2026-05-24). The dashboard panel now
 * reads from the cached MV via `api.mv.top_earners.getRanking` to avoid the
 * per-mount live `.collect()` over reservations + pricing_catalog + items.
 *
 * STILL IN USE by `src/trigger/snapshot-inventory-overview.ts`, which needs
 * fields the MV does not store (`totalRevenue`/`totalDays`/`avgValue`) and
 * runs on a Trigger.dev cron — not a hot UI path. Do NOT delete without
 * migrating that caller or expanding the MV row shape.
 */
export const getItemRevenueRanking = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
  },
  handler: async (ctx, { accountSlug, days }) => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    let reservations = await ctx.db
      .query("reservations")
      .withIndex("by_start_date", (q) => q.gte("start_date", cutoffStr))
      .collect();
    if (accountSlug) {
      reservations = reservations.filter((r) => r.account_slug === accountSlug);
    }
    // REVENUE-SUM CANON (order_step_semantics.ts): the by_start_date index
    // pulls everything from cutoff forward — including FUTURE-dated and
    // not-yet-paid rows. Item revenue must reflect realised cash only, so:
    //   • exclude cancelled / declined / obsolete,
    //   • exclude future-dated rows (haven't earned yet),
    //   • require isPaid(order_step) when order_step is set,
    //   • accept v1-imported rows (no order_step, status="completed").
    const todayIso = new Date().toISOString().slice(0, 10);
    reservations = reservations.filter((r) => {
      if (r.is_obsolete) return false;
      if (r.status === "cancelled" || r.status === "declined") return false;
      const sd = r.start_date as string | undefined;
      if (sd && sd > todayIso) return false;
      if (r.order_step) return isPaid(r.order_step);
      return r.status === "confirmed" || r.status === "completed";
    });

    // Fetch pricing for weighted split
    const pricingAll = await loadPricingRows(ctx);
    const priceByCanonical = new Map(pricingAll.map((p) => [p.item_name_canonical, p.daily_price_min]));

    // Phase 6 — attribution engine is the only path.
    const itemsAll = await ctx.db.query("items").collect();
    const itemById = new Map<typeof itemsAll[number]["_id"], typeof itemsAll[number]>();
    const itemByCanonical = new Map<string, typeof itemsAll[number]>();
    for (const it of itemsAll) {
      itemById.set(it._id, it);
      const nm = (it as { name_canonical?: string }).name_canonical;
      if (nm) itemByCanonical.set(nm, it);
    }

    // 2026-05-24: listing info pool override prep for attributeRevenue.
    // When a per-account flag is ON, build a (account#product_id) ->
    // [{item_id, item_name_canonical, qty}] map. Each rental passes
    // through this map keyed by its hygglo_items[i].product_id. When the
    // flag is OFF or no pool entry exists, attributeRevenue uses the
    // legacy expanded/resolved cascade verbatim.
    const candidateSlugsForPool = Array.from(new Set(
      reservations.map((r) => r.account_slug).filter((s): s is string => !!s)
    ));
    const poolEnabledAccountsAttrib = await infoPoolEnabledAccounts(ctx, candidateSlugsForPool);
    const poolOverrideByProduct = new Map<string, Array<{ item_id: typeof itemsAll[number]["_id"]; item_name_canonical: string; qty: number }>>();
    if (poolEnabledAccountsAttrib.size > 0) {
      const poolRows = await ctx.db.query("listing_info_pool").collect();
      for (const pr of poolRows) {
        if (!poolEnabledAccountsAttrib.has(pr.account_slug)) continue;
        const mo = pr.manual_override;
        const compsRaw = mo?.bundle_components && mo.bundle_components.length > 0
          ? mo.bundle_components.map((c) => ({ item_id: c.item_id, qty: c.qty }))
          : pr.bundle_components
              .filter((c) => c.source_kind !== "comparison_reference" && c.source_kind !== "standard_included")
              .map((c) => ({ item_id: c.item_id, qty: c.qty }));
        const out: Array<{ item_id: typeof itemsAll[number]["_id"]; item_name_canonical: string; qty: number }> = [];
        for (const c of compsRaw) {
          if (!c.item_id) continue;
          const inv = itemById.get(c.item_id);
          if (!inv) continue;
          out.push({ item_id: c.item_id, item_name_canonical: inv.name_canonical, qty: c.qty });
        }
        if (out.length > 0) poolOverrideByProduct.set(`${pr.account_slug}#${pr.product_id}`, out);
      }
    }

    // Phase C (2026-06-11): listing_resolution_override is audit-authoritative —
    // it WINS over the legacy pool + expanded/resolved cascade for income too, and
    // applies regardless of the listing-info-pool flag. Empty components =
    // marketing/not-owned → skipped (left to legacy; such listings are not rented).
    for (const o of await ctx.db.query("listing_resolution_override").collect()) {
      if (o.components.length === 0) continue;
      const out: Array<{ item_id: typeof itemsAll[number]["_id"]; item_name_canonical: string; qty: number }> = [];
      for (const c of o.components) {
        const inv = itemById.get(c.item_id);
        if (inv) out.push({ item_id: c.item_id, item_name_canonical: inv.name_canonical, qty: c.qty });
      }
      if (out.length > 0) poolOverrideByProduct.set(`${o.account_slug}#${o.product_id}`, out);
    }

    // LLM-resolved items: revenue attributed strictly to inventory items
    // returned by item_resolver, never substring matched. Multi-item bundles
    // split gross by pricing_catalog weights (equal split if no prices).
    //
    // EQUIVALENCE FALLBACK (circle item tracker): when resolved_items is
    // empty (resolver never ran or returned nothing for this listing), fall
    // back to mapping raw items[].item_name → owned MASTER_INVENTORY SKU via
    // listing_equivalence. So e.g. a paid GoPro Hero 11 rental still shows on
    // the GoPro 12 Hero circle. Direct match always wins (no double-attribution).
    const ownedSkus = new Set<string>(
      itemsAll.filter((it) => (it as { is_marketing_only?: boolean }).is_marketing_only !== true)
        .map((it) => (it as { name_canonical?: string }).name_canonical ?? "")
        .filter((n) => n.length > 0),
    );
    // EQ-A: load effective equivalence map (settings override → default).
    const equivMap = await loadEquivalenceMap(ctx);
    const itemMap = new Map<string, { totalRevenue: number; rentalCount: number; totalDays: number }>();
    for (const r of reservations) {
      const resolved = (r as { resolved_items?: Array<{ item_id?: string; item_name_canonical: string; qty?: number }> }).resolved_items ?? [];
      const days = r.duration_days ?? 0;

      // Equivalence fallback path — no direct resolution, try keyword-map.
      if (resolved.length === 0) {
        const rawItems = (r as { items?: Array<{ item_name: string }> }).items ?? [];
        const title = rawItems.map((it) => it.item_name).filter(Boolean).join(" | ");
        if (!title) continue;
        const eq = resolveListingToInventoryWithMap(title, null, ownedSkus, equivMap);
        if (eq.matchType !== "equivalence" || !eq.sku) continue;
        const gross = r.gross_paid_gbp ?? 0;
        if (gross === 0) continue;
        const cleanName = eq.sku.replace(/\s*\[[^\]]+\]\s*$/, "");
        const existing = itemMap.get(cleanName) ?? { totalRevenue: 0, rentalCount: 0, totalDays: 0 };
        existing.totalRevenue += gross;
        existing.rentalCount += 1;
        existing.totalDays += days;
        itemMap.set(cleanName, existing);
        continue;
      }

      // 2026-05-24: pool_override — sum per-position pool components when
      // the per-account flag is ON. Reservations may have multiple
      // hygglo_items[] with different product_ids; we union the components
      // (sum qty by item_id) and pass to attributeRevenue.
      let poolOverride: RentalForAttribution["pool_override"] = undefined;
      {
        const hItemsR = (r as { hygglo_items?: Array<{ product_id?: number; qty?: number }> }).hygglo_items ?? [];
        if (hItemsR.length > 0) {
          const agg = new Map<string, { item_id: typeof itemsAll[number]["_id"]; item_name_canonical: string; qty: number }>();
          for (const h of hItemsR) {
            if (typeof h.product_id !== "number") continue;
            const comps = poolOverrideByProduct.get(`${r.account_slug}#${h.product_id}`);
            if (!comps || comps.length === 0) continue;
            const lineQty = typeof h.qty === "number" && h.qty > 0 ? h.qty : 1;
            for (const c of comps) {
              const k = String(c.item_id);
              const cur = agg.get(k);
              if (cur) cur.qty += c.qty * lineQty;
              else agg.set(k, { item_id: c.item_id, item_name_canonical: c.item_name_canonical, qty: c.qty * lineQty });
            }
          }
          if (agg.size > 0) poolOverride = Array.from(agg.values());
        }
      }

      const rental: RentalForAttribution = {
        _id: r._id,
        gross_gbp: r.gross_paid_gbp ?? 0,
        duration_days: r.duration_days,
        expanded_items: (r as { expanded_items?: RentalForAttribution["expanded_items"] }).expanded_items,
        resolved_items: resolved as RentalForAttribution["resolved_items"],
        pool_override: poolOverride,
      };
      const lines = attributeRevenue(rental, {
        itemById,
        itemByCanonical,
        priceByName: priceByCanonical,
      });
      for (const line of lines) {
        // Strip " [kind]" tag that some LLM-resolved rows captured into the
        // canonical name (the model copied the inventory listing format).
        const cleanName = line.key.nameCanonical.replace(/\s*\[[^\]]+\]\s*$/, "");
        const existing = itemMap.get(cleanName) ?? { totalRevenue: 0, rentalCount: 0, totalDays: 0 };
        existing.totalRevenue += line.share;
        existing.rentalCount += 1;
        existing.totalDays += days;
        itemMap.set(cleanName, existing);
      }
    }

    return Array.from(itemMap.entries())
      .map(([name, stats]) => ({
        name,
        totalRevenue: Math.round(stats.totalRevenue * 100) / 100,
        rentalCount: stats.rentalCount,
        avgValue: stats.rentalCount > 0 ? Math.round((stats.totalRevenue / stats.rentalCount) * 100) / 100 : 0,
        totalDays: stats.totalDays,
      }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue);
  },
});

/**
 * W12 Item Cycle Tracker - utilization per item over a period
 */
export const getItemCycles = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    days: v.number(),
  },
  handler: async (ctx, { accountSlug, days }) => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffStr = cutoff.toISOString().slice(0, 10);

    let reservations = await ctx.db
      .query("reservations")
      .withIndex("by_start_date", (q) => q.gte("start_date", cutoffStr))
      .collect();
    if (accountSlug) {
      reservations = reservations.filter((r) => r.account_slug === accountSlug);
    }

    const allItems = await ctx.db.query("items").collect();
    const activeItems = allItems.filter((i) => i.status === "active" && !i.is_marketing_only);
    const activeCanonicals = activeItems.map((i) => i.name_canonical);

    // LLM-resolved items only — strict per-id match (no substring matching).
    const activeCanonSet = new Set<string>(activeCanonicals);
    // EQ-A: load effective equivalence map (settings override → default).
    const equivMap = await loadEquivalenceMap(ctx);
    // Join rentals → inventory by item_id (robust to canonical-name drift: a
    // renamed item used to silently drop its utilization when resolved_items
    // still carried the OLD canonical that no longer matched activeCanonSet).
    // readResolverItems prefers expanded_items (item_id + per-unit qty) — the
    // same primitive getSellRecommendations uses — and multiplies duration by
    // qty so multi-unit rentals are no longer undercounted (denominator is
    // qty*days). Falls back to the canonical→id map for older rows.
    const canonToId = new Map<string, string>();
    for (const i of activeItems) canonToId.set(i.name_canonical, i._id as string);

    const rentalDaysById = new Map<string, number>();
    for (const r of reservations) {
      const units = readResolverItems(r);
      if (units.length > 0) {
        for (const x of units) {
          const id = x.item_id || canonToId.get(x.item_name_canonical);
          if (!id) continue;
          rentalDaysById.set(
            id,
            (rentalDaysById.get(id) ?? 0) + (r.duration_days ?? 0) * (x.qty ?? 1),
          );
        }
        continue;
      }
      // EQUIVALENCE FALLBACK: fully-unresolved rentals — map the listing title
      // → owned SKU so denied/unresolved rentals still register utilization.
      const rawItems = (r as { items?: Array<{ item_name: string }> }).items ?? [];
      const title = rawItems.map((it) => it.item_name).filter(Boolean).join(" | ");
      if (!title) continue;
      const eq = resolveListingToInventoryWithMap(title, null, activeCanonSet, equivMap);
      if (eq.matchType === "equivalence" && eq.sku) {
        const id = canonToId.get(eq.sku);
        if (id) rentalDaysById.set(id, (rentalDaysById.get(id) ?? 0) + (r.duration_days ?? 0));
      }
    }

    return activeItems.map((item) => {
        const rentalDays = rentalDaysById.get(item._id) ?? 0;
        const qty = item.qty ?? 1;
        return {
          itemId: item._id,
          name: shortItemName(item),
          rentalDays,
          idleDays: Math.max(0, days - rentalDays),
          unavailDays: 0,
          utilizationPct: days > 0 && qty > 0 ? Math.min(100, (rentalDays / (qty * days)) * 100) : 0,
        };
      });
  },
});

/**
 * W13 Out-of-Stock Panel - items fully booked within look-ahead window
 */

/** The lookAheadDays the dashboard panel always passes (OutOfStockPanel.tsx). */
export const OOS_CANONICAL_LOOKAHEAD_DAYS = 14;

export type OosPanelRow = {
  itemId: string;
  name: string;
  image: string | null;
  nextAvailableDate: string | null;
  activeReservationCount: number;
};

export type SellRecoRow = {
  itemId: string;
  name: string;
  qty: number;
  utilizationPct: number;
  ageMonths: number;
  estResaleValue: number | null;
  reason: string;
};

export type PriceRecoRow = {
  pricingRowId: Id<"pricing_catalog">;
  itemId: string | undefined;
  accountSlug: string;
  name: string;
  currentRate: number;
  suggestedRate: number;
  pctChange: number;
  demandSignal: string;
  demandCount: number;
  demandSignature: string;
};

export type OosPoolComponents = Map<string, Array<{ item_id: string; qty: number }>>;

/**
 * Pool bundle-components per `${slug}#${product_id}` — extracted verbatim from
 * the live handler so the mv/widgets refresher shares one build across slugs.
 */
export function buildOosPoolComponents(
  poolRows: Array<Doc<"listing_info_pool">>,
  poolEnabledAccounts: Set<string>,
): OosPoolComponents {
  const poolComponentsByProduct: OosPoolComponents = new Map();
  for (const pr of poolRows) {
    if (!poolEnabledAccounts.has(pr.account_slug)) continue;
    const mo = pr.manual_override;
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
    if (comps.length > 0) poolComponentsByProduct.set(`${pr.account_slug}#${pr.product_id}`, comps);
  }
  return poolComponentsByProduct;
}

/**
 * Pure per-slug OOS counting — the exact hold-count loop from the live
 * handler, taking pre-collected inputs so the hourly mv/widgets refresher
 * computes all 5 slugs from ONE reservation read. `reservations` must
 * already be filtered to confirmed-with-dates ∩ start<=endStr ∩ end>=today
 * (cross-account); the slug filter happens here to mirror the live order.
 */
export function computeOosForSlug(opts: {
  reservations: Array<Doc<"reservations">>;
  activeItems: Array<Doc<"items">>;
  poolEnabledAccounts: Set<string>;
  poolComponentsByProduct: OosPoolComponents;
  accountSlug: string | null;
  endStr: string;
}): {
  oos: Array<Doc<"items">>;
  holdCounts: Map<string, number>;
  nextAvailMap: Map<string, string>;
} {
  const { activeItems, poolEnabledAccounts, poolComponentsByProduct, accountSlug, endStr } = opts;
  const reservations = accountSlug
    ? opts.reservations.filter((r) => r.account_slug === accountSlug)
    : opts.reservations;

  const itemIdToCanonical = new Map<string, string>();
  for (const i of activeItems) itemIdToCanonical.set(String(i._id), i.name_canonical);
  const canonSet = new Set<string>(activeItems.map((i) => i.name_canonical));

  const holdCounts = new Map<string, number>();
  const nextAvailMap = new Map<string, string>();
  for (const r of reservations) {
    // Pool path — when ANY hygglo_items[].product_id has a pool entry,
    // tally those components and skip the resolved_items fallback for
    // this reservation (the pool is authoritative). Listings without a
    // pool match still get the legacy path.
    const hItems = (r as { hygglo_items?: Array<{ product_id?: number; qty?: number }> }).hygglo_items ?? [];
    const slug = r.account_slug ?? "";
    let usedPool = false;
    if (hItems.length > 0 && poolEnabledAccounts.has(slug)) {
      for (const h of hItems) {
        if (typeof h.product_id !== "number") continue;
        const comps = poolComponentsByProduct.get(`${slug}#${h.product_id}`);
        if (!comps || comps.length === 0) continue;
        const lineQty = typeof h.qty === "number" && h.qty > 0 ? h.qty : 1;
        for (const c of comps) {
          const canon = itemIdToCanonical.get(c.item_id);
          if (!canon || !canonSet.has(canon)) continue;
          holdCounts.set(canon, (holdCounts.get(canon) ?? 0) + c.qty * lineQty);
          const existing = nextAvailMap.get(canon);
          if (!existing || (r.end_date && r.end_date > existing)) {
            nextAvailMap.set(canon, r.end_date ?? endStr);
          }
          usedPool = true;
        }
      }
    }
    if (usedPool) continue;
    // Legacy path (flag OFF, no pool row, or pool components all dropped).
    const resolved = (r as { resolved_items?: Array<{ item_name_canonical: string }> }).resolved_items ?? [];
    for (const x of resolved) {
      if (!canonSet.has(x.item_name_canonical)) continue;
      holdCounts.set(x.item_name_canonical, (holdCounts.get(x.item_name_canonical) ?? 0) + 1);
      const existing = nextAvailMap.get(x.item_name_canonical);
      if (!existing || (r.end_date && r.end_date > existing)) {
        nextAvailMap.set(x.item_name_canonical, r.end_date ?? endStr);
      }
    }
  }

  const oos = activeItems.filter(
    (i) =>
      holdCounts.has(i.name_canonical) &&
      (holdCounts.get(i.name_canonical) ?? 0) >= i.qty,
  );
  return { oos, holdCounts, nextAvailMap };
}

export const getOutOfStockItems = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    lookAheadDays: v.number(),
  },
  handler: async (ctx, { accountSlug, lookAheadDays }) => {
    // 2026-07-12 cost audit: MV fast path. The panel always asks for the
    // canonical 14-day window; serve the hourly mv_widgets row so the tab
    // subscribes to one small doc instead of re-scanning the reservations
    // window + full items table on every poller write. Non-canonical
    // windows (none in the UI today) fall through to live.
    if (lookAheadDays === OOS_CANONICAL_LOOKAHEAD_DAYS) {
      const cached = await readWidgetMv(
        ctx,
        `oos:${widgetSlugKey(accountSlug)}`,
        FAST_WIDGET_MAX_AGE_MS,
      );
      if (cached !== null) return cached as OosPanelRow[];
    }
    const today = new Date().toISOString().slice(0, 10);
    const endDate = new Date();
    endDate.setDate(endDate.getDate() + lookAheadDays);
    const endStr = endDate.toISOString().slice(0, 10);

    // Include ongoing (start<=today, end>=today) + upcoming (start<=endStr) confirmed reservations.
    // PERF: push the `start_date <= endStr` bound into the by_start_date index so we read only
    // the relevant prefix instead of the whole table. Result-equivalent: the full predicate
    // already requires start_date <= endStr, and rows with undefined start_date (excluded from
    // a lte index range) are also dropped by isConfirmedWithDates. The remaining JS filters
    // (isConfirmedWithDates, end_date >= today, account_slug) are applied verbatim afterwards.
    // PERF: also LOWER-bound the scan. `.lte(endStr)` alone matches ALL history
    // (every past row has start_date <= a future date) → the entire reservations
    // table was read on every reactive re-run. The only output is currently-active/
    // upcoming rentals (guarded by `end_date >= today` below), which cannot have
    // started more than one rental-length ago; 400d is beyond any real Hygglo rental,
    // so the row set is unchanged.
    const oosLookbackDate = new Date();
    oosLookbackDate.setDate(oosLookbackDate.getDate() - 400);
    const oosLookbackStr = oosLookbackDate.toISOString().slice(0, 10);
    let reservations = await ctx.db
      .query("reservations")
      .withIndex("by_start_date", (q) =>
        q.gte("start_date", oosLookbackStr).lte("start_date", endStr))
      .collect();
    reservations = reservations.filter(
      (r) =>
        isConfirmedWithDates(r as any) &&
        (r.start_date as string) <= endStr &&
        (r.end_date as string) >= today
    );
    if (accountSlug) {
      reservations = reservations.filter((r) => r.account_slug === accountSlug);
    }

    // Build hold counts using fuzzy canonical name matching
    // (Hygglo item_name is the full listing title; items table uses short canonical names)
    const allItems = await ctx.db.query("items").collect();
    const activeItems = allItems.filter((i) => i.status === "active" && !i.is_marketing_only);

    // 2026-05-24: listing info pool components — gated per-account.
    // When the flag is ON for an account, the pool's bundle_components
    // are summed per item_id (lens + body each count toward their own
    // capacity). When OFF, the legacy resolved_items strict-canonical-
    // name match runs verbatim. Components flagged as comparison_reference
    // or standard_included never contribute to OOS counts.
    const candidateSlugs = Array.from(new Set(
      reservations.map((r) => r.account_slug).filter((s): s is string => !!s)
    ));
    const poolEnabledAccounts = await infoPoolEnabledAccounts(ctx, candidateSlugs);
    let poolComponentsByProduct: OosPoolComponents = new Map();
    if (poolEnabledAccounts.size > 0) {
      const poolRows = await ctx.db.query("listing_info_pool").collect();
      poolComponentsByProduct = buildOosPoolComponents(poolRows, poolEnabledAccounts);
    }

    // accountSlug already applied above — pass null so the core doesn't re-filter.
    const { oos, holdCounts, nextAvailMap } = computeOosForSlug({
      reservations,
      activeItems,
      poolEnabledAccounts,
      poolComponentsByProduct,
      accountSlug: null,
      endStr,
    });
    // Listing thumbnail per OOS item (indexed by_master_item lookup, only the
    // few out-of-stock rows).
    const imageByItem = new Map<string, string>();
    for (const i of oos) {
      const prod = await ctx.db
        .query("hygglo_products")
        .withIndex("by_master_item", (q) => q.eq("masterItemId", i._id))
        .first();
      const img = prod?.images?.[0]?.fullSizeUrl ?? prod?.images?.[0]?.thumbnailUrl;
      if (img) imageByItem.set(String(i._id), img);
    }
    return oos.map((i) => ({
      itemId: i._id,
      name: shortItemName(i),
      image: imageByItem.get(String(i._id)) ?? null,
      nextAvailableDate: nextAvailMap.get(i.name_canonical) ?? null,
      activeReservationCount: holdCounts.get(i.name_canonical) ?? 0,
    }));
  },
});

/**
 * W16 Sell Recommender - low utilization items flagged for sale.
 * Groups by name_canonical so multiple units of the same model appear as ONE row
 * (mirrors v1 sell-recommender.service.ts which groups by item_name before scoring).
 */
export async function computeSellRecommendations(input: ItemAnalyticsInputs, accountSlug: string | null, priceFor: (name: string) => Promise<Doc<"pricing_catalog"> | null>, now = Date.now()) {
  const LOOKBACK_DAYS = 90;
  // utilizationPct below is a 0–100 percent, so the threshold is 25(%), NOT 0.25.
  // Was 0.25 → `utilizationPct > 0.25` was true for any item with >0.25% util,
  // so the low-demand filter never fired and young low-demand items were missed.
  const UTIL_THRESHOLD = 25;

  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - LOOKBACK_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  let reservations = startDateWindow(input.reservations, cutoffStr);
  if (accountSlug) {
    reservations = reservations.filter((r) => r.account_slug === accountSlug);
  }

  const allItems = input.items;
  const activeGroups = allItems.filter((i) => i.status === "active" && !i.is_marketing_only);
  const sellCanonSet = new Set<string>(activeGroups.map((i) => i.name_canonical));

  // Build rental-days per canonical name from LLM-resolved + bundle-expanded
  // items only. Strict id-based match (no substring fuzz, no A7-II↔A7-III
  // confusion). Qty multiplied through so 2× per reservation counts twice.
  const rentalDaysMap = new Map<string, number>();
  for (const r of reservations) {
    const items = readResolverItems(r);
    for (const x of items) {
      if (!sellCanonSet.has(x.item_name_canonical)) continue;
      rentalDaysMap.set(
        x.item_name_canonical,
        (rentalDaysMap.get(x.item_name_canonical) ?? 0) + (r.duration_days ?? 0) * x.qty,
      );
    }
  }

  // Group by name_canonical — multiple unit rows collapse to one recommendation
  type GroupEntry = {
    representative_id: string;
    name_canonical: string;
    total_qty: number;
    earliest_created_at: number;
  };
  const groups = new Map<string, GroupEntry>();
  for (const i of allItems) {
    if (i.status !== "active" || i.is_marketing_only) continue;
    const existing = groups.get(i.name_canonical);
    if (!existing) {
      groups.set(i.name_canonical, {
        representative_id: i._id,
        name_canonical: i.name_canonical,
        total_qty: i.qty,
        earliest_created_at: i.created_at,
      });
    } else {
      existing.total_qty += i.qty;
      if (i.created_at < existing.earliest_created_at) {
        existing.earliest_created_at = i.created_at;
      }
    }
  }

  const flagged = await Promise.all(
    Array.from(groups.values()).map(async (g) => {
      const rentalDays = rentalDaysMap.get(g.name_canonical) ?? 0;
      const qty = g.total_qty ?? 1;
      const utilizationPct = LOOKBACK_DAYS > 0 && qty > 0 ? Math.min(100, (rentalDays / (qty * LOOKBACK_DAYS)) * 100) : 0;
      const ageMonths =
        (now - g.earliest_created_at) / (1000 * 60 * 60 * 24 * 30);

      if (utilizationPct > UTIL_THRESHOLD && ageMonths < 24) return null;

      const priceRow = await priceFor(g.name_canonical);
      const estResaleValue = priceRow ? priceRow.daily_price_min * 30 : null;
      const reason = utilizationPct <= UTIL_THRESHOLD ? "Low demand" : "High age";

      return {
        itemId: g.representative_id,
        name: shortItemName(g),
        qty: g.total_qty,
        utilizationPct,
        ageMonths,
        estResaleValue,
        reason,
      };
    })
  );

  return flagged.filter((r) => r !== null);
}

export const getSellRecommendations = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, _bypassMv }) => {
    // 2026-07-12 cost audit: MV fast path (daily refresh via mv/widgets —
    // 90-day utilization moves slowly). Live path kept verbatim below for
    // the refresher (_bypassMv) and cold/stale-cache fallback.
    if (!_bypassMv) {
      const cached = await readWidgetMv(
        ctx,
        `sell:${widgetSlugKey(accountSlug)}`,
        SLOW_WIDGET_MAX_AGE_MS,
      );
      if (cached !== null) return cached as SellRecoRow[];
    }
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 90);
    const reservations = await ctx.db.query("reservations")
      .withIndex("by_start_date", q => q.gte("start_date", cutoff.toISOString().slice(0,10))).collect();
    const items = await ctx.db.query("items").collect();
    return computeSellRecommendations({ reservations, items }, accountSlug, name =>
      ctx.db.query("pricing_catalog").withIndex("by_name", q => q.eq("item_name_canonical", name)).first());

  },
});

/**
 * W17 Price Recommendations - demand-signal based price suggestions
 */
export function computePriceRecommendations(
  input: PricingAnalyticsInputs & { accountSlugById?: ReadonlyMap<string, string> },
  accountSlug: string | null,
  now = Date.now(),
) {
  const LOOKBACK_DAYS = 30;
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - LOOKBACK_DAYS);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  // Preserve the daily analytics snapshot contract for existing internal
  // consumers. The live dashboard passes the account map and uses the
  // account-exact path below.
  if (!input.accountSlugById) {
    let rows = startDateWindow(input.reservations, cutoffStr);
    if (accountSlug) rows = rows.filter((r) => r.account_slug === accountSlug);
    const counts = new Map<string, number>();
    for (const r of rows) {
      const seen = new Set<string>();
      for (const x of readResolverItems(r)) {
        if (seen.has(x.item_name_canonical)) continue;
        seen.add(x.item_name_canonical);
        counts.set(x.item_name_canonical, (counts.get(x.item_name_canonical) ?? 0) + 1);
      }
    }
    const bestByName = new Map<string, typeof input.pricing[number]>();
    for (const p of input.pricing) {
      if (p.is_bundle || p.marketing_only) continue;
      const old = bestByName.get(p.item_name_canonical);
      if (!old || p.created_at > old.created_at) bestByName.set(p.item_name_canonical, p);
    }
    return Array.from(bestByName.values()).map((p) => {
      const bookings = counts.get(p.item_name_canonical) ?? 0;
      const currentRate = p.daily_price_min;
      if (bookings >= 3) return { itemId: p.item_id, name: p.item_name_canonical, currentRate, suggestedRate: parseFloat((currentRate * 1.15).toFixed(2)), pctChange: 15, demandSignal: bookings + " bookings this month" };
      if (bookings <= 1) return { itemId: p.item_id, name: p.item_name_canonical, currentRate, suggestedRate: parseFloat((currentRate * 0.9).toFixed(2)), pctChange: -10, demandSignal: bookings === 0 ? "No bookings this month" : "Low demand" };
      return null;
    }).filter((r): r is NonNullable<typeof r> => r !== null);
  }

  const todayStr = new Date(now).toISOString().slice(0, 10);
  let reservations = startDateWindow(input.reservations, cutoffStr)
    .filter((r) => (r.start_date ?? "") <= todayStr && ["confirmed", "completed", "active"].includes(r.status));
  if (accountSlug) {
    reservations = reservations.filter((r) => r.account_slug === accountSlug);
  }

  // Count bookings per CANONICAL item name. Was keyed on the RAW Hygglo
  // item_name but looked up below by item_name_canonical → the lookup almost
  // always returned 0, so nearly every item was told to "cut price 10%".
  // readResolverItems resolves raw listings → canonical (bundle-expanded),
  // exactly like getSellRecommendations. One rental counts once per item.
  const freqMap = new Map<string, { count: number; ids: string[] }>();
  for (const r of reservations) {
    const seen = new Set<string>();
    for (const x of readResolverItems(r)) {
      if (seen.has(x.item_name_canonical)) continue;
      seen.add(x.item_name_canonical);
      const slug = r.account_slug ?? "";
      const key = `${slug}\u0000${x.item_name_canonical}`;
      const entry = freqMap.get(key) ?? { count: 0, ids: [] };
      entry.count += 1;
      entry.ids.push(String(r._id));
      freqMap.set(key, entry);
    }
  }

  const allPricingRows = input.pricing;

  const eligibleRows = allPricingRows.filter((p) =>
    !p.is_bundle && !p.marketing_only && p.account_id !== undefined && input.accountSlugById!.has(String(p.account_id)),
  );
  const scopedRows = accountSlug
    ? eligibleRows.filter((p) => input.accountSlugById?.get(String(p.account_id)) === accountSlug)
    : eligibleRows;

  return scopedRows.map((p) => {
    const rowAccountSlug = input.accountSlugById?.get(String(p.account_id));
    const demand = freqMap.get(`${rowAccountSlug ?? ""}\u0000${p.item_name_canonical}`) ?? { count: 0, ids: [] };
    const bookings = demand.count;
    const currentRate = p.daily_price_min;
    const common = {
      pricingRowId: p._id, itemId: p.item_id, accountSlug: rowAccountSlug!,
      name: p.item_name_canonical, currentRate, demandCount: bookings,
      demandSignature: demand.ids.sort().join(","),
    };
    if (bookings >= 3) {
      return {
        ...common,
        suggestedRate: parseFloat((currentRate * 1.15).toFixed(2)),
        pctChange: 15,
        demandSignal: bookings + " bookings this month",
      };
    } else if (bookings <= 1) {
      return {
        ...common,
        suggestedRate: parseFloat((currentRate * 0.9).toFixed(2)),
        pctChange: -10,
        demandSignal: bookings === 0 ? "No bookings this month" : "Low demand",
      };
    }
    return null;
  }).filter((r): r is NonNullable<typeof r> => r !== null);
}

export const getPriceRecommendations = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    _bypassMv: v.optional(v.boolean()),
  },
  handler: async (ctx, { accountSlug, _bypassMv }) => {
    if (!_bypassMv && ownerAnalyticsCovers(accountSlug)) {
      const cached = await readOwnerAnalytics<Array<PriceRecoRow & { listingTargetStatus: "ready" | "ambiguous" | "unmapped" }>>(ctx, priceAnalyticsKey(accountSlug));
      if (cached) return cached;
    }
    const now = Date.now();
    const cutoff = new Date(now); cutoff.setDate(cutoff.getDate() - 30);
    const start = cutoff.toISOString().slice(0, 10), end = new Date(now).toISOString().slice(0, 10);
    let reservations, pricing, accounts;
    if (accountSlug) {
      const account = await ctx.db.query("accounts").withIndex("by_slug", q => q.eq("slug", accountSlug)).unique();
      if (!account) return [];
      const statusRows = await Promise.all(["confirmed", "completed", "active"].map(status =>
        ctx.db.query("reservations").withIndex("by_account_status_start_date", q => q.eq("account_slug", accountSlug).eq("status", status).gte("start_date", start).lte("start_date", end)).collect(),
      ));
      reservations = statusRows.flat();
      pricing = await ctx.db.query("pricing_catalog").withIndex("by_account", q => q.eq("account_id", account._id)).collect();
      accounts = [account];
    } else {
      [reservations, pricing, accounts] = await Promise.all([
        ctx.db.query("reservations").withIndex("by_start_date", q => q.gte("start_date", start).lte("start_date", end)).collect(),
        ctx.db.query("pricing_catalog").collect(),
        ctx.db.query("accounts").collect(),
      ]);
    }
    const accountSlugById = new Map(accounts.map((a) => [String(a._id), a.slug]));
    const candidates = computePriceRecommendations({ reservations, pricing, accountSlugById }, accountSlug, now) as PriceRecoRow[];
    const dismissals = accountSlug
      ? await ctx.db.query("recommendation_dismissals").withIndex("by_account", q => q.eq("account_slug", accountSlug)).collect()
      : await ctx.db.query("recommendation_dismissals").collect();
    const dismissed = new Map(dismissals.filter(d => d.pricing_row_id).map(d => [String(d.pricing_row_id), d.demand_signature]));
    const visible = candidates.filter(row => dismissed.get(row.pricingRowId) !== row.demandSignature);
    // The Apply button is only actionable when the recommendation resolves to
    // one deterministic Hygglo product on the same account. A fallback needs
    // owner-pinned identity plus a unique matching published daily rate.
    // Similar titles and fuzzy masterItemId links are never sufficient.
    return Promise.all(visible.map(async row => {
      if (!row.itemId || !row.accountSlug) {
        return { ...row, listingTargetStatus: "unmapped" as const };
      }
      const mappings = await ctx.db.query("hygglo_product_index")
        .withIndex("by_item_id", q => q.eq("item_id", row.itemId as Id<"items">))
        .take(101);
      const overrides = await ctx.db.query("listing_resolution_override")
        .withIndex("by_stock_item", q => q.eq("stock_item_id", row.itemId as Id<"items">))
        .take(101);
      const productIds = [...new Set([
        ...mappings
        .filter(mapping => mapping.account_slug === row.accountSlug)
        .map(mapping => mapping.product_id),
        ...overrides
          .filter(mapping => mapping.account_slug === row.accountSlug && mapping.components.length === 1 && mapping.components[0].item_id === row.itemId && mapping.components[0].qty === 1)
          .map(mapping => mapping.product_id),
      ])];
      let ownerPinnedRateMatches: Doc<"hygglo_products">[] = [];
      let ownerPinnedCandidateOverflow = false;
      if (productIds.length === 0 && mappings.length <= 100 && overrides.length <= 100) {
        const candidates = await ctx.db.query("hygglo_products")
          .withIndex("by_master_item", q => q.eq("masterItemId", row.itemId as Id<"items">))
          .take(101);
        ownerPinnedCandidateOverflow = candidates.length > 100;
        if (!ownerPinnedCandidateOverflow) {
          ownerPinnedRateMatches = candidates.filter(product => product.accountSlug === row.accountSlug && hasOwnerPinnedDailyRate(product, row.itemId as Id<"items">, row.currentRate));
        }
      }
      const listingTargetStatus = mappings.length > 100 || overrides.length > 100 || ownerPinnedCandidateOverflow || productIds.length > 1 || ownerPinnedRateMatches.length > 1
        ? "ambiguous" as const
        : productIds.length === 1 || ownerPinnedRateMatches.length === 1
          ? "ready" as const
          : "unmapped" as const;
      return { ...row, listingTargetStatus };
    }));

  },
});

/** Bounded rentable inventory choices for the owner-only listing map editor. */
export const listForListingMapping = query({
  args: {},
  handler: async (ctx) => {
    await requireOwner(ctx, true);
    const items = await ctx.db.query("items").withIndex("by_status").take(1001);
    if (items.length > 1000) {
      throw new Error("Inventory exceeds the 1,000-item mapping review limit; paginate the resolver inventory before continuing.");
    }
    const resolverItems = items.map(item => ({
      _id: item._id,
      name_canonical: item.name_canonical,
      kind: item.kind,
      qty: item.qty,
      aliases: item.aliases,
      lens_mount: item.lens_mount,
      status: item.status,
      is_marketing_only: item.is_marketing_only,
      track_independent_stock: item.track_independent_stock,
      unit_kind: item.unit_kind,
      supplied_stock: item.supplied_stock,
      rental_facts: item.rental_facts,
      listing_stock_rules: item.listing_stock_rules,
      owner_verified_kit: item.owner_verified_kit,
      compatibility: item.compatibility ? { included_with_rental: item.compatibility.included_with_rental } : undefined,
    }));
    const selectableItems = items
      .filter(isSelectableListingMappingItem)
      .map(item => ({
        id: item._id,
        name: item.name_canonical,
        displayName: shortItemName(item),
        kind: item.kind,
        qty: item.qty,
        aliases: item.aliases ?? [],
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { resolverItems, selectableItems };
  },
});

/** Simple list of active item names for dropdown selects. */
export const listActive = query({
  args: {},
  handler: async (ctx) => {
    const items = await ctx.db.query("items").collect();
    return items
      .filter((i) => i.status === "active" && !i.is_marketing_only)
      .map((i) => ({ id: i._id, name: shortItemName(i) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

/**
 * Wave 2 Task 5: listForReconcile — item rows shaped for reconcile-holds.ts.
 * Items are not account-scoped; returns all items.
 * Maps name_canonical → name and includes aliases, qty.
 */
export const listForReconcile = query({
  args: {},
  handler: async (ctx) => {
    const all = await readFullInventory(ctx);
    return all.map((i) => ({
      _id: i._id as string,
      name: i.name_canonical,
      rental_name: i.rental_facts?.name ?? i.name_canonical,
      display_name: shortItemName(i),
      aliases: i.aliases ?? [],
      qty: i.qty,
      status: i.status,
      is_marketing_only: i.is_marketing_only,
    }));
  },
});

/**
 * Append aliases to an item, de-duplicated (case-insensitive). Used by the
 * listing_info_pool resolver-fix backfill — when the LLM's free-form guess
 * doesn't match name_canonical, we store the guess as an alias so future
 * guesses of the same variant resolve immediately. See item_matcher.ts
 * bug A fix (aliases are now scored against the query).
 */
export const admin_appendAliases = mutation({
  args: {
    item_id: v.id("items"),
    aliases: v.array(v.string()),
  },
  handler: async (ctx, { item_id, aliases }) => {
    const item = await ctx.db.get(item_id);
    if (!item) throw new Error(`item not found: ${item_id}`);
    const existing = (item.aliases ?? []).map((a) => a.trim()).filter(Boolean);
    const existingLower = new Set(existing.map((a) => a.toLowerCase()));
    const additions: string[] = [];
    for (const raw of aliases) {
      const a = raw.trim();
      if (!a) continue;
      const lower = a.toLowerCase();
      if (existingLower.has(lower)) continue;
      existingLower.add(lower);
      additions.push(lower);
    }
    if (additions.length === 0) {
      return { item_id, name_canonical: item.name_canonical, added: [], aliases: existing };
    }
    const merged = [...existing, ...additions];
    await patchStockInput(ctx, item_id, { aliases: merged, updated_at: Date.now() });
    return { item_id, name_canonical: item.name_canonical, added: additions, aliases: merged };
  },
});

/** Replace the aliases array on an item (deduplicated, lowercased). */
export const admin_setAliases = mutation({
  args: {
    item_id: v.id("items"),
    aliases: v.array(v.string()),
  },
  handler: async (ctx, { item_id, aliases }) => {
    const item = await ctx.db.get(item_id);
    if (!item) throw new Error(`item not found: ${item_id}`);
    const seen = new Set<string>();
    const cleaned: string[] = [];
    for (const raw of aliases) {
      const a = raw.trim().toLowerCase();
      if (!a || seen.has(a)) continue;
      seen.add(a);
      cleaned.push(a);
    }
    await patchStockInput(ctx, item_id, { aliases: cleaned, updated_at: Date.now() });
    return { item_id, name_canonical: item.name_canonical, aliases: cleaned };
  },
});

/**
 * Equipment value & resell tracker (qty-aware, time-depreciated).
 *
 * Resell value depreciates 1%/month on a declining-balance basis:
 *   resell = acquisition_cost × qty × 0.99 ^ monthsElapsed
 *
 * monthsElapsed is measured from a FIXED epoch (DEPRECIATION_EPOCH_MS), set to
 * 24 months before the 2026-06-02 launch so the fleet is treated as "already
 * 2 years old" today and the curve keeps dropping ~1%/month automatically on
 * every read — no cron, no stored mutation, no drift. Items are cross-account
 * (value is identical for every account); accountSlug is accepted only for
 * widget-call symmetry and is intentionally not used to filter.
 */
const DEPRECIATION_MONTHLY_RETENTION = 0.99; // 1% decline / month
const DEPRECIATION_EPOCH_MS = Date.UTC(2024, 5, 2); // 2024-06-02 = launch − 24mo
const AVG_MONTH_MS = (365.25 / 12) * 86_400_000;

export const getEquipmentValue = query({
  args: { accountSlug: v.union(v.string(), v.null()) },
  handler: async (ctx) => {
    const now = Date.now();
    const monthsElapsed = Math.max(0, (now - DEPRECIATION_EPOCH_MS) / AVG_MONTH_MS);
    const factor = Math.pow(DEPRECIATION_MONTHLY_RETENTION, monthsElapsed);

    const allItems = await ctx.db.query("items").collect();
    const priced = allItems.filter(
      (i) =>
        !i.is_marketing_only &&
        i.status !== "inactive" &&
        i.status !== "archived" &&
        i.acquisition_cost_gbp != null &&
        i.acquisition_cost_gbp > 0,
    );

    const byKind = new Map<
      string,
      { kind: string; units: number; acquisition_gbp: number; resell_gbp: number }
    >();
    const items = priced
      .map((i) => {
        const qty = i.qty ?? 1;
        const acqEach = i.acquisition_cost_gbp ?? 0;
        const acqTotal = acqEach * qty;
        const resellTotal = acqTotal * factor;
        const k = byKind.get(i.kind) ?? {
          kind: i.kind,
          units: 0,
          acquisition_gbp: 0,
          resell_gbp: 0,
        };
        k.units += qty;
        k.acquisition_gbp += acqTotal;
        k.resell_gbp += resellTotal;
        byKind.set(i.kind, k);
        return {
          name: shortItemName(i),
          kind: i.kind,
          units: qty,
          acquisition_each: Math.round(acqEach),
          resell_each: Math.round(acqEach * factor),
          acquisition_total: Math.round(acqTotal),
          resell_total: Math.round(resellTotal),
        };
      })
      .sort((a, b) => b.acquisition_total - a.acquisition_total);

    const acquisition_gbp = items.reduce((s, i) => s + i.acquisition_total, 0);
    const resell_gbp = Math.round(acquisition_gbp * factor);
    const units = items.reduce((s, i) => s + i.units, 0);

    return {
      as_of: now,
      monthly_depreciation_pct: 1,
      assumed_age_months: 24,
      months_elapsed: Math.round(monthsElapsed * 10) / 10,
      retained_pct: Math.round(factor * 1000) / 10,
      total: {
        sku_count: items.length,
        units,
        acquisition_gbp: Math.round(acquisition_gbp),
        resell_gbp,
        depreciation_gbp: Math.round(acquisition_gbp) - resell_gbp,
      },
      by_category: Array.from(byKind.values())
        .map((k) => ({
          kind: k.kind,
          units: k.units,
          acquisition_gbp: Math.round(k.acquisition_gbp),
          resell_gbp: Math.round(k.resell_gbp),
        }))
        .sort((a, b) => b.acquisition_gbp - a.acquisition_gbp),
      items,
    };
  },
});

/**
 * Adjust an owned item's inventory facts by canonical name. Patches only the
 * fields supplied — qty (units owned, drives capacity / overbooking / calendar
 * / utilization) and the cost fields (acquisition_cost_gbp drives the dashboard
 * "inventory worth" / equipment-value card). Call with just `name_canonical`
 * and no value fields to read the current row (no-op write skipped). Writes an
 * `audit_log` row for traceability, matching the seed-script convention.
 */
export const admin_setItemInventory = mutation({
  args: {
    name_canonical: v.string(),
    qty: v.optional(v.number()),
    acquisition_cost_gbp: v.optional(v.number()),
    replacement_cost_gbp: v.optional(v.number()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const item = await ctx.db
      .query("items")
      .withIndex("by_canonical_name", (q) => q.eq("name_canonical", args.name_canonical))
      .first();
    if (!item) throw new Error(`item not found: ${args.name_canonical}`);

    const before = {
      qty: item.qty,
      acquisition_cost_gbp: item.acquisition_cost_gbp,
      replacement_cost_gbp: item.replacement_cost_gbp,
    };

    const patch: Record<string, number> = {};
    if (args.qty !== undefined && args.qty !== item.qty) patch.qty = args.qty;
    if (
      args.acquisition_cost_gbp !== undefined &&
      args.acquisition_cost_gbp !== item.acquisition_cost_gbp
    )
      patch.acquisition_cost_gbp = args.acquisition_cost_gbp;
    if (
      args.replacement_cost_gbp !== undefined &&
      args.replacement_cost_gbp !== item.replacement_cost_gbp
    )
      patch.replacement_cost_gbp = args.replacement_cost_gbp;

    const changed = Object.keys(patch).length > 0;
    if (changed) {
      await patchStockInput(ctx, item._id, { ...patch, updated_at: Date.now() });
      await ctx.db.insert("audit_log", {
        table_name: "items",
        actor: "daniel",
        op: "update",
        count: 1,
        source_file: "items.admin_setItemInventory",
        note:
          args.note ??
          `${item.name_canonical}: ${Object.entries(patch)
            .map(([k, v]) => `${k} ${(before as Record<string, unknown>)[k]}→${v}`)
            .join(", ")}`,
        ts: Date.now(),
      });
    }

    return {
      item_id: item._id,
      name_canonical: item.name_canonical,
      changed,
      before,
      after: { ...before, ...patch },
    };
  },
});

/**
 * Retire (or restore) an item from the active MASTER inventory by flipping its
 * marketing-only flag — without deleting the row or its history. Use to clear
 * phantom/duplicate listing rows that shadow a real item: e.g. the duplicate
 * "Pioneer XDJ-RX2" row that sat alongside the real "DJ RX3 Pioneer
 * controller", making WallE report two DJ decks (2026-06-02). Keeps
 * is_marketing_only and status in sync so the item drops out of every
 * `status === "active" && !is_marketing_only` filter (the inventory index,
 * listActive, earnings/utilization, etc.). Reversible: pass false to restore.
 */
export const admin_setMarketingOnly = mutation({
  args: {
    name_canonical: v.string(),
    is_marketing_only: v.boolean(),
    note: v.optional(v.string()),
  },
  handler: async (ctx, { name_canonical, is_marketing_only, note }) => {
    const item = await ctx.db
      .query("items")
      .withIndex("by_canonical_name", (q) => q.eq("name_canonical", name_canonical))
      .first();
    if (!item) throw new Error(`item not found: ${name_canonical}`);

    const before = { is_marketing_only: item.is_marketing_only, status: item.status };
    const status = is_marketing_only ? "marketing_only" : "active";
    const changed =
      item.is_marketing_only !== is_marketing_only || item.status !== status;
    if (changed) {
      await patchStockInput(ctx, item._id, {
        is_marketing_only,
        status,
        updated_at: Date.now(),
      });
      await ctx.db.insert("audit_log", {
        table_name: "items",
        actor: "daniel",
        op: "update",
        count: 1,
        source_file: "items.admin_setMarketingOnly",
        note:
          note ??
          `${item.name_canonical}: marketing_only ${before.is_marketing_only}→${is_marketing_only}, status ${before.status}→${status}`,
        ts: Date.now(),
      });
    }
    return {
      item_id: item._id,
      name_canonical: item.name_canonical,
      changed,
      before,
      after: { is_marketing_only, status },
    };
  },
});

// `backfillImagesFuzzy` removed (Phase 7 / FIX-DESIGN §4.3): substring matching
// against unrelated reservations was the secondary cross-item-photo
// contamination path. Replaced by per-reservation `image_hints` written at
// poll time + `resolveImageForReservationItem` at read time.

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getSellRecommendations = internalQueryOf(getSellRecommendations);

// Privileged caller counterpart; shares the original handler and validators.
export const __service_getPriceRecommendations = internalQueryOf(getPriceRecommendations);

/** Privileged read used only after storefront service authentication. */
export const __service_listForStorefront = internalQueryOf(listForReconcile);

/** Authenticated storefront-only shared stock, with no renter/case details. */
export const __service_sharedStockForStorefront = internalQuery({
  args: {},
  handler: async ctx => [await readSharedStock(ctx)],
});
