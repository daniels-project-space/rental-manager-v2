import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { infoPoolEnabledAccounts } from "./feature_flags_helper";
import { readFullInventory } from "./inventory_read";
import { shortItemName } from "./item_display_name";
import { isConfirmedWithDates } from "./reservations/predicates";
import {
  buildOosPoolComponents,
  computeOosForSlug,
  type OosPanelRow,
  type OosPoolComponents,
} from "./oos_compute";

/**
 * Live Out-of-Stock fallback. Reads confirmed rows whose end is still ahead,
 * the prepared inventory artifact, and only the listing-pool rows for accounts
 * that have the pool flag on. Same panel rows as the previous 400-day scan.
 */
export async function computeLiveOutOfStockItems(
  ctx: QueryCtx,
  accountSlug: string | null,
  lookAheadDays: number,
): Promise<OosPanelRow[]> {
  const today = new Date().toISOString().slice(0, 10);
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + lookAheadDays);
  const endStr = endDate.toISOString().slice(0, 10);

  let reservations = await ctx.db
    .query("reservations")
    .withIndex("by_status_end_date", (q) => q.eq("status", "confirmed").gte("end_date", today))
    .collect();
  reservations = reservations.filter(
    (r) =>
      isConfirmedWithDates(r as never) &&
      (r.start_date as string) <= endStr &&
      (r.end_date as string) >= today,
  );
  if (accountSlug) {
    reservations = reservations.filter((r) => r.account_slug === accountSlug);
  }

  const allItems = await readFullInventory(ctx);
  const activeItems = allItems.filter((i) => i.status === "active" && !i.is_marketing_only);

  const candidateSlugs = Array.from(new Set(
    reservations.map((r) => r.account_slug).filter((s): s is string => !!s),
  ));
  const poolEnabledAccounts = await infoPoolEnabledAccounts(ctx, candidateSlugs);
  let poolComponentsByProduct: OosPoolComponents = new Map();
  if (poolEnabledAccounts.size > 0) {
    const poolRows: Doc<"listing_info_pool">[] = [];
    for (const slug of poolEnabledAccounts) {
      poolRows.push(
        ...(await ctx.db.query("listing_info_pool").withIndex("by_account_product", (q) => q.eq("account_slug", slug)).collect()),
      );
    }
    poolComponentsByProduct = buildOosPoolComponents(poolRows, poolEnabledAccounts);
  }

  const { oos, holdCounts, nextAvailMap } = computeOosForSlug({
    reservations,
    activeItems,
    poolEnabledAccounts,
    poolComponentsByProduct,
    accountSlug: null,
    endStr,
  });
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
}
