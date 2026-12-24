import type { QueryCtx } from "./_generated/server";
import { resolvedMarketingOnly } from "./lib/power_listing_identity";
import { CATALOGUE_KEY, loadCatalogueProducts, type CatalogueProduct } from "./lib/catalogue_read_cache";
import { loadProductReadRecords } from "./lib/product_read_model";
import { canonicalKitContents } from "./lib/canonical_kit_contents";
import { listingKitItem, ownerConfirmedContentsForListing } from "./lib/listing_kit_context";
import { createBundleMappingContext } from "./lib/bundle_mapping";
import {
  approveStorefrontSubstitutions, MAX_STOREFRONT_REVIEW_INPUT_BYTES, MAX_STOREFRONT_SUBSTITUTIONS, reviewedPublicListingUrl,
  storefrontReviewDigest, storefrontReviewFingerprint, storefrontSubstitutionEvidence, storefrontSubstitutionInput,
} from "./lib/storefront_substitution_review";
/**
 * convex/hygglo_products — the marketing-listings layer (Phase 3, ADDITIVE).
 *
 * Mutations + queries over the `hygglo_products` table: a read-only mirror of
 * the Hygglo catalog (GET /v2/my/products), synced by the `catalog-sync`
 * Trigger task. This layer is data-ingest ONLY — nothing here is wired into a
 * dashboard widget yet, and nothing here touches `items`, `bundles` or the
 * poll path.
 *
 *   - upsertProductsBatch : idempotent by (accountSlug, productId).
 *   - list                : read rows (optionally scoped to one account).
 *   - getByMasterItem     : read rows linked to a given master `items` row.
 *
 * Rows carry `masterItemId` when the catalog product fuzzy-matched a master
 * inventory row; otherwise `isMarketingOnly: true`.
 */

import { paginationOptsValidator } from "convex/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";
import { action, mutation, query, internalAction, internalMutation, internalQuery, internalQueryOf, requireOwner } from "./owner_functions";
import { insertProduct, patchProduct, productSyncUnchanged, refreshProductContext, touchProductSyncedAt } from "./lib/product_context";
import { v } from "convex/values";
import { resolveListingComponents } from "./lib/listing_inventory";

// ── Shared arg validators (mirror the schema field shapes) ────────────────

const priceArg = v.object({
  id: v.optional(v.number()),
  productId: v.optional(v.number()),
  pricePerDay: v.optional(v.number()),
  days: v.optional(v.number()),
  price: v.optional(v.number()),
});

const imageArg = v.object({
  id: v.optional(v.number()),
  thumbnailUrl: v.optional(v.string()),
  fullSizeUrl: v.optional(v.string()),
  filename: v.optional(v.string()),
  rotation: v.optional(v.number()),
  productId: v.optional(v.number()),
});

const listingArg = v.object({
  id: v.optional(v.number()),
  slug: v.optional(v.string()),
  productId: v.optional(v.number()),
  publicUrl: v.optional(v.string()),
  location: v.optional(v.any()),
});

const productArg = v.object({
  accountSlug: v.string(),
  productId: v.number(),
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  isPublished: v.optional(v.boolean()),
  valuation: v.optional(v.number()),
  minimumRentalDays: v.optional(v.number()),
  prices: v.optional(v.array(priceArg)),
  images: v.optional(v.array(imageArg)),
  unavailableDates: v.optional(v.array(v.any())),
  listings: v.optional(v.array(listingArg)),
  publicUrl: v.optional(v.string()),
  masterItemId: v.optional(v.id("items")),
  isMarketingOnly: v.boolean(),
  matchScore: v.optional(v.number()),
});

const productContextArg = v.object({
  account_slug: v.string(),
  product_id: v.number(),
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  master_item_id: v.optional(v.id("items")),
  source_last_synced_at: v.number(),
});

export async function upsertProductContext(
  ctx: MutationCtx,
  row: { account_slug: string; product_id: number; name?: string; description?: string; master_item_id?: Id<"items">; source_last_synced_at: number },
): Promise<"inserted" | "updated" | "unchanged"> {
  // A page may be stale or describe a later duplicate. Read the actual indexed
  // .first() source in this mutation instead of trusting its payload.
  return refreshProductContext(ctx, row.account_slug, row.product_id);
}

/** Page the rich source table for the bounded one-time projection backfill. */
export const __productContextBackfillPage = internalQuery({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) =>
    await ctx.db.query("hygglo_products").paginate(paginationOpts),
});

/** Idempotent compact-row writer shared by catalog sync and the backfill. */
export const __upsertProductContextRows = internalMutation({
  args: { rows: v.array(productContextArg) },
  handler: async (ctx, { rows }) => {
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    for (const row of rows) {
      const result = await upsertProductContext(ctx, row);
      if (result === "inserted") inserted++;
      else if (result === "updated") updated++;
      else unchanged++;
    }
    return { inserted, updated, unchanged };
  },
});

/** One-shot, restart-safe backfill for existing catalog products. */
export const __backfillProductContext = internalAction({
  args: {},
  handler: async (ctx) => {
    type ProductContextBackfillPage = {
      page: Doc<"hygglo_products">[];
      continueCursor: string;
      isDone: boolean;
    };
    let cursor: string | null = null;
    let pages = 0;
    let scanned = 0;
    let inserted = 0;
    let updated = 0;
    do {
      const page: ProductContextBackfillPage = await ctx.runQuery(internal.hygglo_products.__productContextBackfillPage, {
        paginationOpts: { cursor, numItems: 50 },
      });
      const result = await ctx.runMutation(internal.hygglo_products.__upsertProductContextRows, {
        rows: page.page.map((product: Doc<"hygglo_products">) => ({
          account_slug: product.accountSlug,
          product_id: product.productId,
          name: product.name,
          description: product.description,
          master_item_id: product.masterItemId,
          source_last_synced_at: product.lastSyncedAt,
        })),
      });
      pages++;
      scanned += page.page.length;
      inserted += result.inserted;
      updated += result.updated;
      cursor = page.continueCursor;
      if (page.isDone) break;
    } while (true);
    return { pages, scanned, inserted, updated };
  },
});

// ── Mutations ─────────────────────────────────────────────────────────────

/**
 * Idempotent batch upsert keyed by (accountSlug, productId). Existing rows are
 * patched in place (preserving _id and _creationTime); new rows are inserted.
 * `lastSyncedAt` is stamped server-side so callers can't skew it. Returns
 * per-batch insert/update counts.
 *
 * Convex cost rule (CLAUDE.md): one mutation per sync run per chunk, not one
 * mutation per product. The catalog-sync task chunks at 50.
 */
export const upsertProductsBatch = mutation({
  args: { products: v.array(productArg) },
  handler: async (ctx, { products }): Promise<{ inserted: number; updated: number }> => {
    let inserted = 0;
    let updated = 0;
    const now = Date.now();

    for (const p of products) {
      const existing = await ctx.db
        .query("hygglo_products")
        .withIndex("by_account_product", (q) =>
          q.eq("accountSlug", p.accountSlug).eq("productId", p.productId),
        )
        .first();

      const confirmedIdentity=existing?.stockIdentityOverride;
      const row = {
        accountSlug: p.accountSlug,
        productId: p.productId,
        name: p.name,
        // A failed detail read must not erase the last verified contents.
        // An explicitly empty provider description does clear older text.
        ...(p.description !== undefined ? {description:p.description,descriptionSyncedAt:now} : {}),
        isPublished: p.isPublished,
        valuation: p.valuation,
        minimumRentalDays: p.minimumRentalDays,
        prices: p.prices,
        images: p.images,
        unavailableDates: p.unavailableDates,
        listings: p.listings,
        publicUrl: p.publicUrl,
        masterItemId: confirmedIdentity && confirmedIdentity.title === p.name ? confirmedIdentity.itemId : p.masterItemId,
        // A confirmed physical identity survives fuzzy re-imports of the same
        // offer, but cannot migrate to a renamed/replaced configuration.
        stockIdentityOverride: confirmedIdentity && confirmedIdentity.title === p.name ? confirmedIdentity : undefined,
        isMarketingOnly: p.isMarketingOnly,
        // Keep a manual choice stable when the Hygglo catalogue refreshes.
        isMarketingOnlyOverride: existing?.isMarketingOnlyOverride,
        marketingOnlyUpdatedAt: existing?.marketingOnlyUpdatedAt,
        matchScore: p.matchScore,
        lastSyncedAt: now,
      };

      if (existing && productSyncUnchanged(existing, row)) {
        const stamp: { lastSyncedAt: number; descriptionSyncedAt?: number } = { lastSyncedAt: now };
        if (row.descriptionSyncedAt !== undefined) stamp.descriptionSyncedAt = row.descriptionSyncedAt;
        await touchProductSyncedAt(ctx, existing, stamp);
        updated++;
      } else if (existing) {
        await patchProduct(ctx, existing._id, row, existing);
        updated++;
      } else {
        await insertProduct(ctx, row);
        inserted++;
      }
    }

    return { inserted, updated };
  },
});

// ── Queries ───────────────────────────────────────────────────────────────

/**
 * List marketing-listing rows. Optionally scope to a single account slug
 * (indexed). With no arg, returns every row (collect — the catalog is ~220
 * rows total, well within a single read).
 */
export const list = query({
  args: { accountSlug: v.optional(v.string()) },
  handler: async (ctx, { accountSlug }) => {
    return loadProductReadRecords(ctx, accountSlug);
  },
});

/**
 * Return all marketing-listing rows linked to a given master `items` row.
 * Indexed by masterItemId.
 */
export const getByMasterItem = query({
  args: { masterItemId: v.id("items") },
  handler: async (ctx, { masterItemId }) => {
    return await ctx.db
      .query("hygglo_products")
      .withIndex("by_master_item", (q) => q.eq("masterItemId", masterItemId))
      .collect();
  },
});

/** Privileged read used only after storefront service authentication.
 * The DB Cinema list is the catalogue snapshot when that snapshot is current. */
export const __service_listForStorefront = internalQuery({
  args: { accountSlug: v.optional(v.string()) },
  handler: async (ctx, { accountSlug }) => {
    if (accountSlug === "dbcinema") return loadCatalogueProducts(ctx);
    return loadProductReadRecords(ctx, accountSlug);
  },
});

/** Revision of the published catalogue. Callers compare it without loading rows. */
export const storefrontCacheFingerprint = internalQuery({
  args: { path: v.string() },
  handler: async (ctx, { path }) => {
    if (path !== "hygglo_products:list") return null;
    const state = await ctx.db.query("catalogue_cache_state").withIndex("by_key", (q) => q.eq("key", CATALOGUE_KEY)).unique();
    if (!state?.enabled || state.ready_revision === undefined || state.ready_revision !== state.revision) return null;
    return `catalogue:${state.revision}`;
  },
});

const storefrontAccount = "dbcinema" as const;
// One indexed read over the small set of active owner-reviewed offers. The
// catalogue currently has fewer than 500 products. An oversized result never
// truncates or changes the independent physical catalogue.
const MAX_ACTIVE_STOREFRONT_REVIEWS = 1000;

async function storefrontListingSnapshot(
  product: CatalogueProduct,
  inventory: Doc<"items">[],
  byId: Map<string, Doc<"items">>,
  context: ReturnType<typeof createBundleMappingContext>,
  override?: Doc<"listing_resolution_override"> | null,
  fallbackDescription?: string,
) {
  const resolved = resolveListingComponents(inventory,
    override?.components.map(component => ({ item_id: String(component.item_id), qty: component.qty })),
    product.masterItemId ? String(product.masterItemId) : undefined, 1,
    product.description ?? fallbackDescription, context, product.name);
  const components = resolved.components.filter(component => component.stock_required && byId.has(component.item_id)).map(component => {
    const item = byId.get(component.item_id)!;
    const active = item.status === "active" && item.is_marketing_only === false;
    const quantityOwned = active && Number.isSafeInteger(item.qty) && item.qty >= 0 ? item.qty : 0;
    const value = item.replacement_cost_gbp;
    return {
      masterItemId: component.item_id, name: item.name_canonical, qty: component.units_per_listing,
      quantityOwned, active, replacementCost: typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0,
    };
  });
  const classifiedMarketing = resolvedMarketingOnly(product, resolved, inventory);
  const complete = resolved.complete && components.length > 0 && components.every(component => Number.isSafeInteger(component.qty) && component.qty > 0);
  const primary = listingKitItem(resolved, inventory);
  const ownerConfirmedContents = primary && override
    ? ownerConfirmedContentsForListing([override], storefrontAccount, product.productId, String(primary._id), resolved.components)
    : undefined;
  const kit = canonicalKitContents(
    resolved.components,
    inventory,
    ownerConfirmedContents?.lines ?? primary?.compatibility?.included_with_rental ?? [],
    primary ? String(primary._id) : undefined,
    ownerConfirmedContents?.lines,
  );
  const verifiedContents = complete && resolved.owned === true && !classifiedMarketing;
  const inventoryFacts = {
    version: 1 as const, contents: verifiedContents ? kit.contents : [], optionalContents: verifiedContents ? kit.optional_contents : [],
    reviewRequired: !verifiedContents || kit.unreconciled_contents.length > 0 || resolved.applied_stock_rules.some(rule => rule.packing_review_required),
    owned: classifiedMarketing ? false : resolved.owned,
  };
  const { productId, name, isPublished, valuation, minimumRentalDays, prices, images, unavailableDates, listings, masterItemId } = product;
  // Copy identity follows actual seller wording. The raw description stays on
  // the Manager except for an exact, owner-reviewed public equipment excerpt.
  const description = product.description ?? fallbackDescription ?? null;
  const copySourceFingerprint = await storefrontReviewDigest([1, storefrontAccount, productId, name ?? "", description]);
  const publicUrl = reviewedPublicListingUrl(listings?.[0]?.publicUrl);
  return {
    row: {
      productId, name, isPublished, copySourceFingerprint, isMarketingOnly: classifiedMarketing,
      marketingOnlyMode: product.isMarketingOnlyOverride === undefined ? "automatic" as const : "manual" as const,
      marketingOnlyUpdatedAt: product.marketingOnlyUpdatedAt ?? 0,
      valuation, minimumRentalDays, prices, images, unavailableDates, listings, masterItemId,
      stockMapping: { version: 1, complete, owned: classifiedMarketing ? false : resolved.owned, components, inventoryFacts },
    },
    offer: { productId, isPublished, isMarketingOnly: classifiedMarketing, sourceFingerprint: copySourceFingerprint, description, publicUrl, complete, resolved, components },
  };
}

/** One source snapshot for catalogue identity, declared kit coverage and exact
 * physical pools. Recommendations never mutate those pools. */
export async function catalogueForStorefrontRows(ctx: QueryCtx, allowPrepared = false) {
  const [products, inventory, overrides, reviews] = await Promise.all([
    loadCatalogueProducts(ctx, allowPrepared),
    ctx.db.query("items").collect(),
    ctx.db.query("listing_resolution_override").withIndex("by_account_product", q => q.eq("account_slug", storefrontAccount)).collect(),
    ctx.db.query("storefront_substitution_reviews").withIndex("by_account_active", q =>
      q.eq("accountSlug", storefrontAccount).eq("active", true)).take(MAX_ACTIVE_STOREFRONT_REVIEWS + 1),
  ]);
  const mapping = new Map<number, typeof overrides[number]>();
  const missingDescriptionIds = [...new Set(products.filter(product => product.description == null).map(product => product.productId))];
  const descriptions = new Map(await Promise.all(missingDescriptionIds.map(async productId => {
    const first = await ctx.db.query("online_listings").withIndex("by_account_product", q =>
      q.eq("account_slug", storefrontAccount).eq("product_id", productId)).first();
    return [productId, first?.description] as const;
  })));
  // Preserve the first indexed row selected by loadListingInventory. A
  // duplicate review has no authoritative approval and exports none.
  for (const row of overrides) if (!mapping.has(row.product_id)) mapping.set(row.product_id, row);
  const reviewByProduct = new Map<number, (typeof reviews)[number] | undefined>();
  if (reviews.length <= MAX_ACTIVE_STOREFRONT_REVIEWS)
    for (const review of reviews)
      reviewByProduct.set(review.productId, reviewByProduct.has(review.productId) ? undefined : review);
  const byId = new Map(inventory.map(item => [String(item._id), item]));
  const context = createBundleMappingContext(inventory);
  return Promise.all(products.map(async product => {
    const { row, offer } = await storefrontListingSnapshot(product, inventory, byId, context, mapping.get(product.productId), descriptions.get(product.productId));
    const evidence = await storefrontSubstitutionEvidence(offer, byId, reviewByProduct.get(product.productId));
    return evidence ? { ...row, componentReplacementEvidence: evidence } : row;
  }));
}

export const __service_catalogueForStorefront = internalQuery({
  args: { accountSlug: v.literal("dbcinema") },
  handler: async (ctx) => catalogueForStorefrontRows(ctx),
});

async function ownerStorefrontReviewSnapshot(ctx: QueryCtx, productId: number) {
  const [product, override, inventory] = await Promise.all([
    ctx.db.query("hygglo_products").withIndex("by_account_product", q =>
      q.eq("accountSlug", storefrontAccount).eq("productId", productId)).unique(),
    ctx.db.query("listing_resolution_override").withIndex("by_account_product", q =>
      q.eq("account_slug", storefrontAccount).eq("product_id", productId)).first(),
    ctx.db.query("items").collect(),
  ]);
  if (!product) throw Error("The listing is absent from the source catalogue.");
  const fallback = product.description == null
    ? await ctx.db.query("online_listings").withIndex("by_account_product", q =>
        q.eq("account_slug", storefrontAccount).eq("product_id", productId)).first()
    : null;
  const byId = new Map(inventory.map(item => [String(item._id), item]));
  const { offer } = await storefrontListingSnapshot(product, inventory, byId, createBundleMappingContext(inventory), override, fallback?.description);
  return { offer, byId };
}

function storefrontReviewRow(ctx: QueryCtx, productId: number) {
  if (!Number.isSafeInteger(productId) || productId < 1) throw Error("Invalid source product ID.");
  return ctx.db.query("storefront_substitution_reviews").withIndex("by_account_product", q =>
    q.eq("accountSlug", storefrontAccount).eq("productId", productId)).unique();
}

function substitutionStockFact(item?: Doc<"items"> | null) {
  if (!item) return null;
  const grams = Math.round((item.weight_kg ?? 0) * 1000);
  return {
    masterItemId: item._id, name: item.name_canonical, kind: item.kind, mount: item.lens_mount ?? null,
    active: item.status === "active" && item.is_marketing_only === false, quantityOwned: item.qty,
    replacementCost: item.replacement_cost_gbp ?? null,
    weightGrams: Number.isSafeInteger(grams) && grams > 0 ? grams : null,
    sizeScore: item.size_score ?? null,
  };
}

export const storefrontSubstitutionStock = query({
  args: { search: v.optional(v.string()), masterItemId: v.optional(v.id("items")) },
  handler: async (ctx, { search, masterItemId }) => {
    await requireOwner(ctx, true);
    if (masterItemId) return { matches: [], selected: substitutionStockFact(await ctx.db.get(masterItemId)) };
    const text = search?.trim() ?? "";
    if (text.length < 2) return { matches: [], selected: null };
    if (text.length > 80) throw Error("Use a shorter model name.");
    const rows = await ctx.db.query("items").withSearchIndex("search_substitution_stock", q =>
      q.search("name_canonical", text).eq("status", "active").eq("is_marketing_only", false)).take(24);
    return { matches: rows.filter(item => Number.isSafeInteger(item.qty) && item.qty > 0)
      .flatMap(item => substitutionStockFact(item) ?? []), selected: null };
  },
});

/** Private owner evidence for approving or revoking a rule on one listing. */
export const storefrontSubstitutionReview = query({
  args: { productId: v.number() },
  handler: async (ctx, { productId }) => {
    await requireOwner(ctx, true);
    const [existing, snapshot] = await Promise.all([storefrontReviewRow(ctx, productId), ownerStorefrontReviewSnapshot(ctx, productId)]);
    const { offer } = snapshot;
    const snapshotFingerprint = await storefrontReviewFingerprint(offer);
    const currentEvidence = await storefrontSubstitutionEvidence(offer, snapshot.byId, existing ?? undefined);
    return {
      revision: existing?.revision ?? 0, snapshotFingerprint,
      sourceDescription: offer.description, publicUrl: offer.publicUrl ?? null,
      published: offer.isPublished === true, marketingOnly: offer.isMarketingOnly,
      originalMappingComplete: offer.complete, components: offer.components, coverage: offer.resolved.coverage,
      reviewedRules: existing?.rules.map(rule => rule.input) ?? [],
      stockFacts: [...new Set([...offer.components.map(component => component.masterItemId),
        ...(existing?.rules.map(rule => String(rule.input.replacementMasterItemId)) ?? [])])]
        .flatMap(id => substitutionStockFact(snapshot.byId.get(id)) ?? []),
      reviewMatchesSource: existing?.snapshotFingerprint === snapshotFingerprint,
      exportableOptions: currentEvidence?.reviewedSubstitutions.map(rule => ({
        originalMasterItemId: rule.originalMasterItemId, replacementMasterItemId: rule.replacementMasterItemId,
      })) ?? [],
    };
  },
});

/** Review-only mutation: it neither allocates stock nor runs a checkout. An
 * empty rule list revokes the approval even if the original snapshot is gone. */
export const saveStorefrontSubstitutionReview = mutation({
  args: {
    productId: v.number(), expectedRevision: v.number(), expectedSnapshotFingerprint: v.optional(v.string()),
    rules: v.array(storefrontSubstitutionInput),
  },
  handler: async (ctx, { productId, expectedRevision, expectedSnapshotFingerprint, rules }) => {
    await requireOwner(ctx, true);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || rules.length > MAX_STOREFRONT_SUBSTITUTIONS)
      throw Error("Invalid substitution review revision or rule count.");
    if (new TextEncoder().encode(JSON.stringify(rules)).length > MAX_STOREFRONT_REVIEW_INPUT_BYTES)
      throw Error("The substitution review is too large for this listing.");
    const existing = await storefrontReviewRow(ctx, productId);
    if (!rules.length && !existing?.active) return { revision: existing?.revision ?? 0, active: false };
    const reviewedAt = Date.now();
    let snapshotFingerprint = existing?.snapshotFingerprint ?? "";
    let approved: Doc<"storefront_substitution_reviews">["rules"] = [];
    if (rules.length) {
      const { offer, byId } = await ownerStorefrontReviewSnapshot(ctx, productId);
      snapshotFingerprint = await storefrontReviewFingerprint(offer);
      if (snapshotFingerprint !== expectedSnapshotFingerprint)
        throw Error("The source listing changed. Refresh its evidence before approving a replacement.");
      approved = await approveStorefrontSubstitutions(offer, byId, rules, reviewedAt);
    }
    const active = approved.length > 0;
    if (existing?.active === active && existing.snapshotFingerprint === snapshotFingerprint &&
        JSON.stringify(existing.rules) === JSON.stringify(approved)) return { revision: existing.revision, active };
    if ((existing?.revision ?? 0) !== expectedRevision)
      throw Error("Another review changed this listing. Refresh before saving.");
    const revision = expectedRevision + 1;
    const review = { accountSlug: storefrontAccount, productId, active, revision, snapshotFingerprint, reviewedAt, rules: approved };
    if (existing) await ctx.db.patch(existing._id, review);
    else await ctx.db.insert("storefront_substitution_reviews", review);
    await ctx.db.insert("audit_log", {
      table_name: "storefront_substitution_reviews", actor: "owner-storefront-substitution-review",
      op: active ? "approve" : "revoke", count: approved.length, source_file: "convex/hygglo_products.ts:saveStorefrontSubstitutionReview",
      note: `product=${productId}; revision=${revision}`, ts: reviewedAt,
    });
    return { revision, active };
  },
});

export const revokeStorefrontSubstitutionRule = mutation({
  args: { productId: v.number(), expectedRevision: v.number(), ruleIndex: v.number() },
  handler: async (ctx, { productId, expectedRevision, ruleIndex }) => {
    await requireOwner(ctx, true);
    const existing = await storefrontReviewRow(ctx, productId);
    if (!existing || existing.revision !== expectedRevision)
      throw Error("Another review changed this listing. Refresh before revoking.");
    if (!Number.isSafeInteger(ruleIndex) || ruleIndex < 0 || ruleIndex >= existing.rules.length)
      throw Error("The substitution rule is no longer available.");
    const rules = existing.rules.filter((_, index) => index !== ruleIndex);
    const active = rules.length > 0;
    const revision = existing.revision + 1;
    await ctx.db.patch(existing._id, { rules, active, revision });
    await ctx.db.insert("audit_log", {
      table_name: "storefront_substitution_reviews", actor: "owner-storefront-substitution-review",
      op: "revoke", count: 1, source_file: "convex/hygglo_products.ts:revokeStorefrontSubstitutionRule",
      note: `product=${productId}; revision=${revision}`, ts: Date.now(),
    });
    return { revision, active };
  },
});

const HYGGLO_MARKETING_ACCOUNTS = ["dbcinema", "diogo", "leo"] as const;
type HyggloMarketingAccount = (typeof HYGGLO_MARKETING_ACCOUNTS)[number];
const marketingAccount = v.union(
  v.literal(HYGGLO_MARKETING_ACCOUNTS[0]),
  v.literal(HYGGLO_MARKETING_ACCOUNTS[1]),
  v.literal(HYGGLO_MARKETING_ACCOUNTS[2]),
);

const marketingChange = v.object({
  productId: v.number(),
  marketingOnly: v.union(v.boolean(), v.null()),
  expectedUpdatedAt: v.optional(v.number()),
});

/** Owner-only, paginated view of every imported DB Cinema listing. */
export const adminMarketingListings = query({
  args: {
    accountSlug: v.literal("dbcinema"),
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
  },
  handler: async (ctx, { accountSlug, paginationOpts, search }) => {
    await requireOwner(ctx, true);
    if (paginationOpts.numItems < 1 || paginationOpts.numItems > 50) {
      throw new Error("Listing pages are limited to 50 rows.");
    }
    const text = search?.trim();
    const page = text
      ? await ctx.db.query("hygglo_products")
          .withSearchIndex("search_name", (q) => q.search("name", text).eq("accountSlug", accountSlug))
          .paginate(paginationOpts)
      : await ctx.db.query("hygglo_products")
          .withIndex("by_account", (q) => q.eq("accountSlug", accountSlug))
          .order("desc")
          .paginate(paginationOpts);
    return {
      ...page,
      page: page.page.map((product) => ({
        productId: product.productId,
        name: product.name ?? `Hygglo listing ${product.productId}`,
        isPublished: product.isPublished ?? false,
        marketingOnly: product.isMarketingOnlyOverride ?? product.isMarketingOnly,
        source: product.isMarketingOnlyOverride === undefined ? "automatic" as const : "manual" as const,
        updatedAt: product.marketingOnlyUpdatedAt ?? 0,
        masterItemId: product.masterItemId ? String(product.masterItemId) : null,
        matchScore: product.matchScore ?? null,
        image: product.images?.find((entry) => entry.fullSizeUrl || entry.thumbnailUrl)?.fullSizeUrl
          ?? product.images?.find((entry) => entry.thumbnailUrl)?.thumbnailUrl ?? null,
        publicUrl: product.publicUrl ?? product.listings?.find((entry) => entry.publicUrl)?.publicUrl ?? null,
      })),
    };
  },
});

/** Atomic, conflict-checked edit of per-listing marketing-only tags.
 * Every Hygglo seller account can be corrected here. The public catalogue
 * action stays DB Cinema-only because it also pushes the customer-site webhook. */
type MarketingChange = { productId: number; marketingOnly: boolean | null; expectedUpdatedAt?: number };
function assertMarketingChanges(changes: MarketingChange[], limit: number) {
  if (!changes.length || changes.length > limit || new Set(changes.map(change => change.productId)).size !== changes.length)
    throw new Error(`Save between 1 and ${limit} distinct listings at a time.`);
  if (changes.some(change => !Number.isSafeInteger(change.productId) || change.productId < 1 ||
      (change.expectedUpdatedAt !== undefined && (!Number.isSafeInteger(change.expectedUpdatedAt) || change.expectedUpdatedAt < 0))))
    throw new Error("Invalid listing ID or revision.");
}
function assertMarketingRequestId(requestId: string | undefined): asserts requestId is string {
  if (!requestId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
    throw Error("A valid request identifier is required for customer-site updates.");
}
async function saveMarketingOverrides(ctx: MutationCtx, accountSlug: HyggloMarketingAccount, changes: Array<{productId:number;marketingOnly:boolean|null;expectedUpdatedAt?:number}>, limit: number) {
    if (!(HYGGLO_MARKETING_ACCOUNTS as readonly string[]).includes(accountSlug)) {
      throw new Error("Marketing tags can only be saved for a Hygglo account.");
    }
    assertMarketingChanges(changes, limit);
    const rows = await Promise.all(changes.map(async (change) => {
      const product = await ctx.db.query("hygglo_products")
        .withIndex("by_account_product", (q) => q.eq("accountSlug", accountSlug).eq("productId", change.productId))
        .first();
      if (!product) throw new Error(`Listing ${change.productId} is no longer in the imported catalogue.`);
      if ((product.marketingOnlyUpdatedAt ?? 0) !== (change.expectedUpdatedAt ?? 0)) {
        throw new Error("A listing tag changed in another session. Refresh the page and review it again.");
      }
      return { product, change };
    }));
    const at = rows.reduce((value, row) => Math.max(value, (row.product.marketingOnlyUpdatedAt ?? 0) + 1), Date.now());
    for (const { product, change } of rows) {
      await patchProduct(ctx, product._id, {
        isMarketingOnlyOverride: change.marketingOnly === null ? undefined : change.marketingOnly,
        marketingOnlyUpdatedAt: at,
      }, product);
    }
    // Existing caches must not retain an Available badge after an operator changes a tag.
    if(rows.length)for(const account of ["all","all:pending"]){
      const cache=await ctx.db.query("mv_reply_queue").withIndex("by_account",q=>q.eq("account",account)).first();
      if(cache)await ctx.db.delete(cache._id);
    }
    return rows.map(({ product, change }) => ({
      productId: product.productId,
      marketingOnly: change.marketingOnly ?? product.isMarketingOnly,
      mode: change.marketingOnly === null ? "automatic" as const : "manual" as const,
      updatedAt: at,
    }));
}

export const __saveMarketingOverrides = internalMutation({
  args: { accountSlug: marketingAccount, changes: v.array(marketingChange), requestId: v.optional(v.string()) },
  handler: async (ctx, { accountSlug, changes, requestId }) => {
    if (accountSlug !== "dbcinema") return saveMarketingOverrides(ctx, accountSlug, changes, 50);
    assertMarketingRequestId(requestId);
    const requestBody = JSON.stringify(changes);
    const existing = await ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    if (existing) {
      if (existing.requestBody !== requestBody) throw Error("Request identifier was already used with different changes.");
      for (const result of existing.results) {
        const current = await ctx.db.query("hygglo_products").withIndex("by_account_product", q => q.eq("accountSlug", "dbcinema").eq("productId", result.productId)).first();
        if (!current || current.marketingOnlyUpdatedAt !== result.updatedAt || (current.isMarketingOnlyOverride ?? current.isMarketingOnly) !== result.marketingOnly || (current.isMarketingOnlyOverride === undefined ? "automatic" : "manual") !== result.mode)
          throw Error("A listing changed after this save. Review its current manager state.");
      }
      return existing.results;
    }
    const results = await saveMarketingOverrides(ctx, accountSlug, changes, 50);
    const batchId = await ctx.db.insert("owner_marketing_batches", { requestId, requestBody, changes, results, createdAt: Date.now(), status: "pending", reviewState: "unreviewed", cursor: 0, attempts: 0, generation: 0, supersededCount: 0 });
    await ctx.scheduler.runAfter(0, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId });
    return results;
  },
});

/** Record the exact owner request before saving any of its bounded groups. */
export const __startOwnerMarketingBatch = internalMutation({
  args: { requestId: v.string(), changes: v.array(marketingChange) },
  handler: async (ctx, { requestId, changes }) => {
    assertMarketingRequestId(requestId);
    assertMarketingChanges(changes, 500);
    const requestBody = JSON.stringify(changes);
    const existing = await ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    if (existing) {
      if (existing.requestBody !== requestBody) throw Error("Request identifier was already used with different changes.");
      return existing._id;
    }
    const batchId = await ctx.db.insert("owner_marketing_batches", { requestId, requestBody, changes, results: [], createdAt: Date.now(), status: "pending", reviewState: "unreviewed", cursor: 0, attempts: 0, generation: 0, supersededCount: 0 });
    await ctx.scheduler.runAfter(0, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId });
    return batchId;
  },
});

export const __saveStorefrontMarketing = internalMutation({
  args: { requestId: v.string(), changes: v.array(marketingChange) },
  handler: async (ctx, { requestId, changes }) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) throw Error("Invalid request identifier.");
    const requestBody = JSON.stringify(changes);
    const existing = await ctx.db.query("storefront_marketing_requests").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    if (existing) {
      if (existing.requestBody !== requestBody) throw Error("Request identifier was already used with different changes.");
      for (const result of existing.results) {
        const current = await ctx.db.query("hygglo_products").withIndex("by_account_product", q => q.eq("accountSlug", "dbcinema").eq("productId", result.productId)).first();
        if (!current || current.marketingOnlyUpdatedAt !== result.updatedAt || (current.isMarketingOnlyOverride ?? current.isMarketingOnly) !== result.marketingOnly || (current.isMarketingOnlyOverride === undefined ? "automatic" : "manual") !== result.mode)
          throw Error("A listing changed after this save. Review its current manager state.");
      }
      return existing.results;
    }
    const results = await saveMarketingOverrides(ctx, "dbcinema", changes, 500);
    const request = await ctx.db.insert("storefront_marketing_requests", { requestId, requestBody, results, createdAt: Date.now() });
    await ctx.scheduler.runAfter(30 * 86400000, internal.hygglo_products.__expireStorefrontMarketingReceipt, { request });
    return results;
  },
});

export const __expireStorefrontMarketingReceipt = internalMutation({
  args: { request: v.id("storefront_marketing_requests") },
  handler: async (ctx, { request }) => {
    const receipt = await ctx.db.get(request);
    if (receipt && receipt.createdAt <= Date.now() - 30 * 86400000) await ctx.db.delete(request);
  },
});

const OWNER_MARKETING_CHUNK_SIZE = 50;
const OWNER_MARKETING_MAX_ATTEMPTS = 5;
const OWNER_MARKETING_LEASE_MS = 55_000;
const OWNER_MARKETING_NEXT_CHUNK_DELAY_MS = 1_000;
const OWNER_MARKETING_RECEIPT_RETENTION_MS = 30 * 86_400_000;
type OwnerMarketingResult = { productId: number; marketingOnly: boolean; mode: "automatic" | "manual"; updatedAt: number };

async function ownerMarketingResultIsCurrent(ctx: MutationCtx, result: OwnerMarketingResult): Promise<boolean> {
  const row = await ctx.db.query("hygglo_products").withIndex("by_account_product", q => q.eq("accountSlug", "dbcinema").eq("productId", result.productId)).first();
  return !!row && row.marketingOnlyUpdatedAt === result.updatedAt &&
    (row.isMarketingOnlyOverride ?? row.isMarketingOnly) === result.marketingOnly &&
    (row.isMarketingOnlyOverride === undefined ? "automatic" : "manual") === result.mode;
}

/** A claim and its watchdog are committed together before any network request. */
export const __claimOwnerMarketingBatch = internalMutation({
  args: { batchId: v.id("owner_marketing_batches") },
  handler: async (ctx, { batchId }) => {
    const batch = await ctx.db.get(batchId);
    if (!batch || ["synced", "needs_review", "superseded"].includes(batch.status)) return null;
    const now = Date.now();
    if (batch.status === "running" && (batch.leaseUntil ?? 0) > now) return null;
    if (batch.status === "pending" && (batch.nextAttemptAt ?? 0) > now) return null;
    if (batch.attempts >= OWNER_MARKETING_MAX_ATTEMPTS) {
      await ctx.db.patch(batchId, { status: "needs_review", leaseUntil: undefined, nextAttemptAt: undefined, errorKind: "delivery", error: "This batch could not be completed. Review before retrying." });
      return null;
    }
    if (batch.cursor >= batch.changes.length || batch.results.length < batch.cursor || batch.results.length > batch.cursor + OWNER_MARKETING_CHUNK_SIZE)
      throw Error("Marketing batch cursor is invalid.");
    const generation = batch.generation + 1;
    await ctx.db.patch(batchId, { status: "running", generation, attempts: batch.attempts + 1, leaseUntil: now + OWNER_MARKETING_LEASE_MS, nextAttemptAt: undefined, error: undefined, errorKind: undefined });
    await ctx.scheduler.runAfter(OWNER_MARKETING_LEASE_MS + 5_000, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId });
    return { generation };
  },
});

/** Save one group transactionally, or reuse its prior saved values after a lost response. */
export const __prepareOwnerMarketingChunk = internalMutation({
  args: { batchId: v.id("owner_marketing_batches"), generation: v.number() },
  handler: async (ctx, { batchId, generation }) => {
    const batch = await ctx.db.get(batchId);
    if (!batch || batch.status !== "running" || batch.generation !== generation) return null;
    if (batch.results.length < batch.cursor || batch.results.length > batch.cursor + OWNER_MARKETING_CHUNK_SIZE || batch.cursor >= batch.changes.length)
      throw Error("Marketing batch cursor is invalid.");
    let chunk = batch.results.slice(batch.cursor, batch.cursor + OWNER_MARKETING_CHUNK_SIZE);
    if (!chunk.length) {
      const next = batch.changes.slice(batch.cursor, batch.cursor + OWNER_MARKETING_CHUNK_SIZE);
      const rows = await Promise.all(next.map(change => ctx.db.query("hygglo_products").withIndex("by_account_product", q => q.eq("accountSlug", "dbcinema").eq("productId", change.productId)).first()));
      if (rows.some((row, index) => !row || (row.marketingOnlyUpdatedAt ?? 0) !== (next[index].expectedUpdatedAt ?? 0))) {
        await ctx.db.patch(batchId, { status: "needs_review", leaseUntil: undefined, errorKind: "conflict", error: "A listing changed or disappeared. Review the remaining changes." });
        return null;
      }
      chunk = await saveMarketingOverrides(ctx, "dbcinema", next, OWNER_MARKETING_CHUNK_SIZE);
      await ctx.db.patch(batchId, { results: [...batch.results, ...chunk] });
    }
    const expected = batch.changes.slice(batch.cursor, batch.cursor + OWNER_MARKETING_CHUNK_SIZE);
    if (chunk.length !== expected.length || chunk.some((result, index) => result.productId !== expected[index].productId))
      throw Error("Marketing batch contents are inconsistent.");
    const current = await Promise.all(chunk.map(result => ownerMarketingResultIsCurrent(ctx, result)));
    return { changes: chunk.filter((_result, index) => current[index]) };
  },
});

/** Completion rechecks each local row; a later edit is never reported as this batch's success. */
export const __finishOwnerMarketingChunk = internalMutation({
  args: { batchId: v.id("owner_marketing_batches"), generation: v.number() },
  handler: async (ctx, { batchId, generation }) => {
    const batch = await ctx.db.get(batchId);
    if (!batch || batch.status !== "running" || batch.generation !== generation) return false;
    const chunk = batch.results.slice(batch.cursor, batch.cursor + OWNER_MARKETING_CHUNK_SIZE);
    const expected = batch.changes.slice(batch.cursor, batch.cursor + OWNER_MARKETING_CHUNK_SIZE);
    if (!chunk.length || chunk.length !== expected.length || chunk.some((result, index) => result.productId !== expected[index].productId))
      throw Error("Marketing batch contents are inconsistent.");
    const current = await Promise.all(chunk.map(result => ownerMarketingResultIsCurrent(ctx, result)));
    const supersededCount = batch.supersededCount + current.filter(value => !value).length;
    const cursor = batch.cursor + chunk.length;
    const done = cursor === batch.changes.length;
    await ctx.db.patch(batchId, { status: done ? (supersededCount ? "superseded" : "synced") : "pending", cursor, supersededCount, attempts: 0, leaseUntil: undefined, nextAttemptAt: done ? undefined : Date.now() + OWNER_MARKETING_NEXT_CHUNK_DELAY_MS, error: undefined, errorKind: undefined });
    if (done) await ctx.scheduler.runAfter(OWNER_MARKETING_RECEIPT_RETENTION_MS, (internal as any).hygglo_products.__expireOwnerMarketingBatch, { batchId });
    else await ctx.scheduler.runAfter(OWNER_MARKETING_NEXT_CHUNK_DELAY_MS, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId });
    return true;
  },
});

export const __failOwnerMarketingChunk = internalMutation({
  args: { batchId: v.id("owner_marketing_batches"), generation: v.number(), retryable: v.boolean() },
  handler: async (ctx, { batchId, generation, retryable }) => {
    const batch = await ctx.db.get(batchId);
    if (!batch || batch.status !== "running" || batch.generation !== generation) return false;
    if (!retryable || batch.attempts >= OWNER_MARKETING_MAX_ATTEMPTS) {
      await ctx.db.patch(batchId, { status: "needs_review", leaseUntil: undefined, nextAttemptAt: undefined, errorKind: "delivery", error: "This batch could not be completed. Review before retrying." });
      return true;
    }
    const delay = Math.min(2_000 * 2 ** (batch.attempts - 1), 30_000);
    await ctx.db.patch(batchId, { status: "pending", leaseUntil: undefined, nextAttemptAt: Date.now() + delay, error: "Waiting to retry the customer-site update." });
    await ctx.scheduler.runAfter(delay, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId });
    return true;
  },
});

export const __expireOwnerMarketingBatch = internalMutation({
  args: { batchId: v.id("owner_marketing_batches") },
  handler: async (ctx, { batchId }) => {
    const batch = await ctx.db.get(batchId);
    if (batch && (batch.status === "synced" || batch.status === "superseded") && batch.createdAt <= Date.now() - OWNER_MARKETING_RECEIPT_RETENTION_MS)
      await ctx.db.delete(batchId);
  },
});

type MarketingPushOutcome = { ok: true; updated: number } | { ok: false; retryable: boolean; message: string };
async function pushMarketingOverrides(changes: OwnerMarketingResult[]): Promise<MarketingPushOutcome> {
    if (!changes.length) return { ok: true, updated: 0 };
    if (changes.length > OWNER_MARKETING_CHUNK_SIZE || new Set(changes.map(change => change.productId)).size !== changes.length)
      return { ok: false, retryable: false, message: "Live DB Cinema tag sync batch is invalid." };
    const secret = process.env.DBCINEMA_WEBHOOK_SECRET;
    const endpoint = process.env.DBCINEMA_MARKETING_SYNC_URL;
    if (!secret || !endpoint) return { ok: false, retryable: false, message: "Live DB Cinema tag sync is not configured." };
    let url: URL;
    try { url = new URL(endpoint); } catch { return { ok: false, retryable: false, message: "Live DB Cinema tag sync URL is invalid." }; }
    if (url.protocol !== "https:" || !/^[a-z0-9-]+\.convex\.site$/.test(url.hostname) ||
        url.username || url.password || url.port || url.search || url.hash ||
        url.pathname !== "/dbcinema/manager-marketing-tags") {
      return { ok: false, retryable: false, message: "Live DB Cinema tag sync URL is invalid." };
    }
    let response: Response;
    try { response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: { "content-type": "application/json", "x-dbcinema-sync-token": secret },
      body: JSON.stringify({ protocolVersion: 1, changes }),
    }); } catch { return { ok: false, retryable: true, message: "Live DB Cinema tag sync could not be confirmed." }; }
    if (!response.ok) return { ok: false, retryable: response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500, message: "Live DB Cinema tag sync could not be confirmed." };
    let receipt: { protocolVersion?: number; acknowledged?: number; missing?: number; stale?: number };
    try { receipt = await response.json(); } catch { return { ok: false, retryable: true, message: "Live DB Cinema tag sync could not be confirmed." }; }
    if (!receipt || typeof receipt !== "object" || receipt.protocolVersion !== 1 || receipt.acknowledged !== changes.length ||
        receipt.missing !== 0 || receipt.stale !== 0) {
      return { ok: false, retryable: false, message: "Live DB Cinema tag sync returned an incomplete receipt." };
    }
    return { ok: true, updated: receipt.acknowledged };
}

const ownerMarketingResultValidator = v.object({ productId: v.number(), marketingOnly: v.boolean(), mode: v.union(v.literal("automatic"), v.literal("manual")), updatedAt: v.number() });

/** Pushes a saved owner change to the customer site's reactive listing records. */
export const __pushMarketingOverrides = internalAction({
  args: { changes: v.array(ownerMarketingResultValidator) },
  handler: async (_ctx, { changes }) => {
    const outcome = await pushMarketingOverrides(changes);
    if (!outcome.ok) throw new Error(outcome.message);
    return { updated: outcome.updated, missing: 0 };
  },
});

export const __pushOwnerMarketingChunk = internalAction({
  args: { changes: v.array(ownerMarketingResultValidator) },
  handler: async (_ctx, { changes }) => pushMarketingOverrides(changes),
});

/** A watchdog scheduled by the claim recovers a worker lost at any await. */
export const __deliverOwnerMarketingBatch = internalAction({
  args: { batchId: v.id("owner_marketing_batches") },
  handler: async (ctx, { batchId }) => {
    const claim: { generation: number } | null = await ctx.runMutation((internal as any).hygglo_products.__claimOwnerMarketingBatch, { batchId });
    if (!claim) return;
    let prepared: { changes: OwnerMarketingResult[] } | null;
    try { prepared = await ctx.runMutation((internal as any).hygglo_products.__prepareOwnerMarketingChunk, { batchId, generation: claim.generation }); }
    catch {
      await ctx.runMutation((internal as any).hygglo_products.__failOwnerMarketingChunk, { batchId, generation: claim.generation, retryable: true });
      return;
    }
    if (!prepared) return;
    let outcome: MarketingPushOutcome;
    try {
      outcome = prepared.changes.length
        ? await ctx.runAction((internal as any).hygglo_products.__pushOwnerMarketingChunk, { changes: prepared.changes })
        : { ok: true, updated: 0 };
    } catch { outcome = { ok: false, retryable: true, message: "Live DB Cinema tag sync could not be confirmed." }; }
    if (outcome.ok) await ctx.runMutation((internal as any).hygglo_products.__finishOwnerMarketingChunk, { batchId, generation: claim.generation });
    else await ctx.runMutation((internal as any).hygglo_products.__failOwnerMarketingChunk, { batchId, generation: claim.generation, retryable: outcome.retryable });
  },
});

export const __ownerMarketingBatch = internalQuery({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique(),
});

/** Only owner sessions may inspect progress or request a bounded retry. */
export const ownerMarketingBatchStatus = query({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    await requireOwner(ctx, true);
    const batch = await ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    return batch ? { requestId: batch.requestId, status: batch.status, total: batch.changes.length, saved: batch.results.length, processed: batch.cursor, superseded: batch.supersededCount, error: batch.error ?? null, errorKind: batch.errorKind ?? null } : null;
  },
});

/** Recover outstanding requests after a browser session is lost. */
export const outstandingOwnerMarketingBatches = query({
  args: { status: v.union(v.literal("pending"), v.literal("running"), v.literal("needs_review"), v.literal("superseded")), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { status, paginationOpts }) => {
    await requireOwner(ctx, true);
    if (paginationOpts.numItems < 1 || paginationOpts.numItems > 20) throw Error("Choose between 1 and 20 requests per page.");
    const results = await ctx.db.query("owner_marketing_batches")
      .withIndex("by_status_review_created", q => q.eq("status", status).eq("reviewState", "unreviewed"))
      .order("desc").paginate(paginationOpts);
    return { ...results, page: results.page.map(batch => ({
      requestId: batch.requestId, changes: batch.changes, status: batch.status, createdAt: batch.createdAt,
      total: batch.changes.length, saved: batch.results.length,
    })) };
  },
});

export const acknowledgeOwnerMarketingReview = mutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    await requireOwner(ctx, true);
    const batch = await ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    if (!batch || !(batch.status === "superseded" || (batch.status === "needs_review" && batch.errorKind === "conflict"))) return false;
    await ctx.db.patch(batch._id, { reviewState: "reviewed" });
    return true;
  },
});

export const __retryOwnerMarketingBatch = internalMutation({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }) => {
    const batch = await ctx.db.query("owner_marketing_batches").withIndex("by_request", q => q.eq("requestId", requestId)).unique();
    if (!batch) throw Error("Marketing batch was not found. Review the current listings before saving again.");
    if (batch.status !== "needs_review" || batch.errorKind !== "delivery") return false;
    await ctx.db.patch(batch._id, { status: "pending", attempts: 0, leaseUntil: undefined, nextAttemptAt: undefined, error: undefined, errorKind: undefined });
    await ctx.scheduler.runAfter(0, (internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId: batch._id });
    return true;
  },
});

/** New clients can queue up to 500 changes without a single oversized transaction. */
export const startOwnerMarketingBatch = action({
  args: { requestId: v.string(), changes: v.array(marketingChange) },
  handler: async (ctx, { requestId, changes }): Promise<{ requestId: string }> => {
    await requireOwner(ctx, true);
    await ctx.runMutation((internal as any).hygglo_products.__startOwnerMarketingBatch, { requestId, changes });
    return { requestId };
  },
});

export const retryOwnerMarketingBatch = action({
  args: { requestId: v.string() },
  handler: async (ctx, { requestId }): Promise<boolean> => {
    await requireOwner(ctx, true);
    return ctx.runMutation((internal as any).hygglo_products.__retryOwnerMarketingBatch, { requestId });
  },
});

/** Save and queue atomically; old clients may omit the new request identifier. */
export const adminSaveMarketingTags = action({
  args: { changes: v.array(marketingChange), requestId: v.optional(v.string()) },
  handler: async (ctx, { changes, requestId: suppliedRequestId }): Promise<
    { saved: number; requestId: string; storefrontSynced: true; storefrontUpdated: number } |
    { saved: number; requestId: string; storefrontSynced: false; message: string }
  > => {
    await requireOwner(ctx, true);
    const requestId = suppliedRequestId ?? crypto.randomUUID();
    const saved: Array<{ productId: number; marketingOnly: boolean; mode: "automatic" | "manual"; updatedAt: number }> = await ctx.runMutation(internal.hygglo_products.__saveMarketingOverrides, {
      accountSlug: "dbcinema",
      changes,
      requestId,
    });
    const batch = await ctx.runQuery((internal as any).hygglo_products.__ownerMarketingBatch, { requestId });
    if (!batch) throw Error("Saved marketing batch could not be found. Review the current listings before retrying.");
    try {
      await ctx.runAction((internal as any).hygglo_products.__deliverOwnerMarketingBatch, { batchId: batch._id });
    } catch { /* The atomically scheduled delivery/watchdog retains recovery ownership. */ }
    const current = await ctx.runQuery((internal as any).hygglo_products.__ownerMarketingBatch, { requestId });
    if (current?.status === "synced") return { saved: saved.length, requestId, storefrontSynced: true, storefrontUpdated: saved.length };
    return { saved: saved.length, requestId, storefrontSynced: false,
      message: current?.status === "superseded" ? "Some listings changed again; review their current state." :
        current?.status === "needs_review" ? "The customer site did not confirm the update; review and retry the saved batch." :
          "Customer-site synchronization is queued; check its status before relying on the change." };
  },
});
