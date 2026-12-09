import { v, type Infer } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { extractComponents } from "./bundle_description_parse";
import { resolveBundleMapping } from "./bundle_mapping";
import type { resolveListingComponents } from "./listing_components";

export const MAX_STOREFRONT_SUBSTITUTIONS = 25;
export const MAX_STOREFRONT_REVIEW_INPUT_BYTES = 8 * 1024;

export const storefrontSubstitutionInput = v.object({
  original: v.union(
    v.object({ masterItemId: v.id("items") }),
    v.object({ sellerExcerpt: v.string() }),
  ),
  replacementMasterItemId: v.id("items"),
  quantityPerKit: v.number(),
  priceAdjustmentPence: v.number(),
  extensionAdjustmentPence: v.optional(v.array(v.number())),
  replacementSizeScore: v.number(),
  weights: v.array(v.object({ masterItemId: v.id("items"), weightGrams: v.number() })),
});

export const storedStorefrontSubstitution = v.object({
  input: storefrontSubstitutionInput,
  inventoryFingerprint: v.string(),
});

type SubstitutionInput = Infer<typeof storefrontSubstitutionInput>;
type StoredSubstitution = Infer<typeof storedStorefrontSubstitution>;
type StorefrontComponent = {
  masterItemId: string;
  qty: number;
  quantityOwned: number;
  active: boolean;
  replacementCost: number;
};
type Offering = {
  productId: number;
  isPublished?: boolean;
  isMarketingOnly: boolean;
  sourceFingerprint: string;
  description?: string | null;
  publicUrl?: string;
  complete: boolean;
  components: StorefrontComponent[];
  resolved: ReturnType<typeof resolveListingComponents>;
};

const positiveInt = (value: number) => Number.isSafeInteger(value) && value > 0;
const moneyPence = (value: number) => Number.isSafeInteger(value) && Math.abs(value) <= 100_000_000;
const stockValue = (value: number | undefined): value is number =>
  value !== undefined && positiveInt(Math.round(value * 100));

export function reviewedPublicListingUrl(url: string | undefined) {
  if (!url || url.length > 1000) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && /(^|\.)hygglo\.(com|se)$/i.test(parsed.hostname) &&
        !parsed.username && !parsed.password && !parsed.search && !parsed.hash && !parsed.port && parsed.pathname !== "/")
      return parsed.href;
  } catch { /* An unsupported source never becomes storefront evidence. */ }
}

export async function storefrontReviewDigest(value: unknown) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return "v1:" + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function storefrontReviewFingerprint(offer: Offering) {
  return storefrontReviewDigest([
    offer.sourceFingerprint, offer.publicUrl, offer.isPublished, offer.isMarketingOnly, offer.complete,
    offer.resolved.coverage, offer.resolved.unresolved_default_adapters, offer.resolved.ownership_blockers,
    offer.resolved.applied_stock_rules, offer.components.map(({ masterItemId, qty }) => [masterItemId, qty]),
  ]);
}

function declaredOriginal(offer: Offering, inventory: Map<string, Doc<"items">>, excerpt: string, quantityPerKit: number) {
  const coverage = offer.resolved.coverage;
  // Only a single identified missing component is covered by one replacement.
  if (!coverage?.structured || coverage.missing.length + coverage.unresolved.length !== 1 ||
      excerpt.length < 10 || excerpt.length > 200 || /[\r\n]/.test(excerpt) ||
      !offer.publicUrl || !offer.description?.includes(excerpt)) return undefined;
  const parsed = extractComponents(`Contents: • ${excerpt}`).components;
  if (parsed.length !== 1) return undefined;
  const [{ name: label, qty }] = parsed;
  if (qty !== quantityPerKit || label.length < 2 ||
      /[<>@]|https?:|\(\s*or\b|\b(?:or|alternatively)\b/i.test(label) || /^\d{1,2}\s*x\s+/i.test(label)) return undefined;
  const knownMissing = coverage.missing[0];
  if (knownMissing) {
    // A retired catalogued pool describes the advertised missing model but
    // cannot count as supplied inventory. Match the public excerpt to that
    // exact master identity and require its absence from the actual kit.
    const mapped = resolveBundleMapping(`Contents: • ${excerpt}`, [...inventory.values()]);
    if (knownMissing.qty !== qty || mapped.unmatched.length || mapped.components.length !== 1 ||
        mapped.components[0].item_id !== knownMissing.item_id || mapped.components[0].qty !== qty ||
        offer.components.some(component => component.masterItemId === knownMissing.item_id) ||
        !offer.resolved.ownership_blockers.some(blocker => blocker.item_id === knownMissing.item_id)) return undefined;
  } else if (`${qty}x ${label}` !== coverage.unresolved[0]) return undefined;
  // Export only the exact reviewed equipment line from an identified public listing.
  return {
    knownMissingMasterItemId: knownMissing?.item_id,
    evidence: {
      descriptorId: `declared:product-${offer.productId}`,
      label,
      quantityPerKit,
      sourceUrl: offer.publicUrl,
      sourceExcerpt: excerpt,
    },
  };
}

function effectiveRule(offer: Offering, inventory: Map<string, Doc<"items">>, input: SubstitutionInput, reviewedAt: number) {
  const { quantityPerKit, replacementMasterItemId, priceAdjustmentPence, extensionAdjustmentPence, replacementSizeScore } = input;
  if (offer.isPublished !== true || offer.isMarketingOnly || !offer.resolved.valid_quantity ||
      !offer.components.length || offer.resolved.unresolved_default_adapters.length ||
      offer.resolved.applied_stock_rules.some(rule => rule.stock_review_required || rule.packing_review_required) ||
      !positiveInt(quantityPerKit) || !moneyPence(priceAdjustmentPence) || !positiveInt(reviewedAt) ||
      !positiveInt(replacementSizeScore) || replacementSizeScore > 5 ||
      (extensionAdjustmentPence !== undefined && (extensionAdjustmentPence.length !== 30 || !extensionAdjustmentPence.every(moneyPence)))) return undefined;

  const byId = new Map(offer.components.map(component => [component.masterItemId, component]));
  if (byId.size !== offer.components.length || offer.components.some(component => !positiveInt(component.qty))) return undefined;
  const declared = "sellerExcerpt" in input.original
    ? declaredOriginal(offer, inventory, input.original.sellerExcerpt, quantityPerKit) : undefined;
  const declaredMissingOriginal = declared?.evidence;
  const originalMasterItemId = "masterItemId" in input.original ? String(input.original.masterItemId) : declaredMissingOriginal?.descriptorId;
  if (!originalMasterItemId || originalMasterItemId === replacementMasterItemId ||
      (!declaredMissingOriginal && (!offer.complete || offer.resolved.owned !== true ||
        quantityPerKit > (byId.get(originalMasterItemId)?.qty ?? 0)))) return undefined;
  if (offer.resolved.ownership_blockers.some(blocker => blocker.item_id !== declared?.knownMissingMasterItemId &&
      (blocker.item_id !== originalMasterItemId || byId.get(originalMasterItemId)?.qty !== quantityPerKit))) return undefined;

  const replacement = inventory.get(replacementMasterItemId);
  const replacementName = replacement?.name_canonical.trim();
  const requiredReplacementUnits = (byId.get(replacementMasterItemId)?.qty ?? 0) + quantityPerKit;
  const replacementCost = replacement?.replacement_cost_gbp;
  if (!replacement || replacement.status !== "active" || replacement.is_marketing_only !== false ||
      !replacementName || replacementName.length > 200 || !positiveInt(replacement.qty) ||
      replacement.qty < requiredReplacementUnits || !stockValue(replacementCost)) return undefined;

  for (const component of offer.components) {
    const retained = component.qty - (component.masterItemId === originalMasterItemId ? quantityPerKit : 0);
    if (retained > 0 && (!component.active || component.quantityOwned < retained || !stockValue(component.replacementCost))) return undefined;
  }
  const requiredWeights = new Set([...byId.keys(), String(replacementMasterItemId)]);
  const weightIds = new Set(input.weights.map(weight => String(weight.masterItemId)));
  if (input.weights.length !== requiredWeights.size || weightIds.size !== requiredWeights.size ||
      input.weights.some(weight => !requiredWeights.has(weight.masterItemId) || !positiveInt(weight.weightGrams))) return undefined;

  return {
    originalMasterItemId, replacementMasterItemId: String(replacementMasterItemId),
    ...(declaredMissingOriginal ? { declaredMissingOriginal } : {}),
    quantityPerKit, priceAdjustmentPence, replacementSizeScore, reviewedAt,
    ...(extensionAdjustmentPence ? { extensionAdjustmentPence } : {}),
    weights: input.weights.map(({ masterItemId, weightGrams }) => ({ masterItemId: String(masterItemId), weightGrams })),
    replacementInventory: {
      masterItemId: String(replacementMasterItemId), name: replacementName, active: true as const,
      quantityOwned: replacement.qty, replacementCost,
    },
  };
}

function inventoryFingerprint(inventory: Map<string, Doc<"items">>, input: SubstitutionInput) {
  return storefrontReviewDigest(input.weights.map(({ masterItemId }) => {
    const item = inventory.get(masterItemId);
    return [masterItemId, item?.name_canonical, item?.kind, item?.lens_mount, item?.unit_kind,
      item?.replacement_cost_gbp, item?.weight_kg, item?.size_score];
  }));
}

export async function approveStorefrontSubstitutions(offer: Offering, inventory: Map<string, Doc<"items">>, inputs: SubstitutionInput[], reviewedAt: number) {
  const identities = new Set<string>();
  const stored: StoredSubstitution[] = [];
  for (const input of inputs) {
    const rule = effectiveRule(offer, inventory, input, reviewedAt);
    if (!rule) throw Error("The substitution no longer matches the reviewed listing, stock or delivery facts.");
    const identity = JSON.stringify([rule.originalMasterItemId, rule.replacementMasterItemId]);
    if (identities.has(identity)) throw Error("Each original and replacement pair must be distinct.");
    identities.add(identity);
    stored.push({ input, inventoryFingerprint: await inventoryFingerprint(inventory, input) });
  }
  return stored;
}

export async function storefrontSubstitutionEvidence(offer: Offering, inventory: Map<string, Doc<"items">>, review: Doc<"storefront_substitution_reviews"> | undefined) {
  if (!review?.active || !review.rules.length || review.rules.length > MAX_STOREFRONT_SUBSTITUTIONS || review.reviewedAt > Date.now() ||
      review.snapshotFingerprint !== await storefrontReviewFingerprint(offer)) return undefined;
  const reviewedSubstitutions: NonNullable<ReturnType<typeof effectiveRule>>[] = [];
  for (const stored of review.rules) {
    const rule = effectiveRule(offer, inventory, stored.input, review.reviewedAt);
    if (rule && stored.inventoryFingerprint === await inventoryFingerprint(inventory, stored.input))
      reviewedSubstitutions.push(rule);
  }
  return reviewedSubstitutions.length ? { version: 1 as const, checkoutAvailable: false as const, reviewedSubstitutions } : undefined;
}
