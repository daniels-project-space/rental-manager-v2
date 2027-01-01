import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { loadAccountPricingRows, loadPricingRows } from "./pricing_input_cache";
import { hasOwnerPinnedDailyRate } from "./pricing_recommendation_target";
import { computePriceRecommendations, type PriceRecoRow } from "./price_reco_compute";

export type PriceRecoResult = PriceRecoRow & { listingTargetStatus: "ready" | "ambiguous" | "unmapped" };

type ListingReadCache = {
  mappings: Map<string, Promise<Doc<"hygglo_product_index">[]>>;
  overrides: Map<string, Promise<Doc<"listing_resolution_override">[]>>;
  products: Map<string, Promise<Doc<"hygglo_products">[]>>;
};

/** Memoize raw item-scoped reads only for this invocation's consistent snapshot. */
function readOnce<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let value = cache.get(key);
  if (!value) { value = load(); cache.set(key, value); }
  return value;
}

async function listingTargetStatus(
  ctx: QueryCtx,
  row: PriceRecoRow,
  reads: ListingReadCache,
): Promise<PriceRecoResult["listingTargetStatus"]> {
  if (!row.itemId || !row.accountSlug) return "unmapped";
  const itemId = row.itemId as Id<"items">;
  const mappings = await readOnce(reads.mappings, itemId, () => ctx.db.query("hygglo_product_index")
    .withIndex("by_item_id", (q) => q.eq("item_id", itemId))
    .take(101));
  const overrides = await readOnce(reads.overrides, itemId, () => ctx.db.query("listing_resolution_override")
    .withIndex("by_stock_item", (q) => q.eq("stock_item_id", itemId))
    .take(101));
  const productIds = [...new Set([
    ...mappings.filter((mapping) => mapping.account_slug === row.accountSlug).map((mapping) => mapping.product_id),
    ...overrides
      .filter((mapping) => mapping.account_slug === row.accountSlug && mapping.components.length === 1 && mapping.components[0].item_id === row.itemId && mapping.components[0].qty === 1)
      .map((mapping) => mapping.product_id),
  ])];
  let ownerPinnedRateMatches: Doc<"hygglo_products">[] = [];
  let ownerPinnedCandidateOverflow = false;
  if (productIds.length === 0 && mappings.length <= 100 && overrides.length <= 100) {
    const candidates = await readOnce(reads.products, itemId, () => ctx.db.query("hygglo_products")
      .withIndex("by_master_item", (q) => q.eq("masterItemId", itemId))
      .take(101));
    ownerPinnedCandidateOverflow = candidates.length > 100;
    if (!ownerPinnedCandidateOverflow) {
      ownerPinnedRateMatches = candidates.filter((product) => product.accountSlug === row.accountSlug && hasOwnerPinnedDailyRate(product, row.itemId as Id<"items">, row.currentRate));
    }
  }
  if (mappings.length > 100 || overrides.length > 100 || ownerPinnedCandidateOverflow || productIds.length > 1 || ownerPinnedRateMatches.length > 1) {
    return "ambiguous";
  }
  return productIds.length === 1 || ownerPinnedRateMatches.length === 1 ? "ready" : "unmapped";
}

async function visibleAfterDismissals<T extends PriceRecoRow>(ctx: QueryCtx, accountSlug: string | null, candidates: T[]) {
  const dismissals = accountSlug
    ? await ctx.db.query("recommendation_dismissals").withIndex("by_account", (q) => q.eq("account_slug", accountSlug)).collect()
    : await ctx.db.query("recommendation_dismissals").collect();
  const dismissed = new Map(dismissals.filter((d) => d.pricing_row_id).map((d) => [String(d.pricing_row_id), d.demand_signature]));
  return candidates.filter((row) => dismissed.get(row.pricingRowId) !== row.demandSignature);
}

/** Cached rows stay current for dismiss and apply without rebuilding demand. */
export async function overlayCachedPriceRecommendations(
  ctx: QueryCtx,
  accountSlug: string | null,
  cached: PriceRecoResult[],
): Promise<PriceRecoResult[]> {
  const visible = await visibleAfterDismissals(ctx, accountSlug, cached);
  const kept: PriceRecoResult[] = [];
  for (const row of visible) {
    const pricing = await ctx.db.get(row.pricingRowId);
    if (!pricing || pricing.daily_price_min !== row.currentRate) continue;
    kept.push(row);
  }
  return kept;
}

export async function computeLivePriceRecommendations(
  ctx: QueryCtx,
  accountSlug: string | null,
): Promise<PriceRecoResult[]> {
  const now = Date.now();
  const cutoff = new Date(now); cutoff.setDate(cutoff.getDate() - 30);
  const start = cutoff.toISOString().slice(0, 10), end = new Date(now).toISOString().slice(0, 10);
  let reservations, pricing, accounts;
  if (accountSlug) {
    const account = await ctx.db.query("accounts").withIndex("by_slug", (q) => q.eq("slug", accountSlug)).unique();
    if (!account) return [];
    const statusRows = await Promise.all(["confirmed", "completed", "active"].map((status) =>
      ctx.db.query("reservations").withIndex("by_account_status_start_date", (q) => q.eq("account_slug", accountSlug).eq("status", status).gte("start_date", start).lte("start_date", end)).collect(),
    ));
    reservations = statusRows.flat();
    pricing = await loadAccountPricingRows(ctx, account._id);
    accounts = [account];
  } else {
    const [reservationRows, pricingRows, accountRows] = await Promise.all([
      // The reducer only counts these statuses. The three index partitions are
      // disjoint; its counts and sorted demand signatures do not depend on the
      // order in which the reservation groups arrive.
      Promise.all(["confirmed", "completed", "active"].map((status) =>
        ctx.db.query("reservations").withIndex("by_status_start_date", (q) =>
          q.eq("status", status).gte("start_date", start).lte("start_date", end)).collect(),
      )).then((groups) => groups.flat()),
      loadPricingRows(ctx),
      ctx.db.query("accounts").collect(),
    ]);
    reservations = reservationRows;
    pricing = pricingRows;
    accounts = accountRows;
  }
  const accountSlugById = new Map(accounts.map((a) => [String(a._id), a.slug]));
  const candidates = computePriceRecommendations({ reservations, pricing, accountSlugById }, accountSlug, now) as PriceRecoRow[];
  const visible = await visibleAfterDismissals(ctx, accountSlug, candidates);
  const reads: ListingReadCache = { mappings: new Map(), overrides: new Map(), products: new Map() };
  return Promise.all(visible.map(async (row) => ({ ...row, listingTargetStatus: await listingTargetStatus(ctx, row, reads) })));
}
