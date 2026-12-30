/**
 * One-shot home bundle for slow dashboard panels.
 * Each field uses the same reader the panel already called, so the
 * rendered numbers stay identical while the client stops holding a
 * reactive subscription per panel.
 */
import { query } from "./owner_functions";
import { v } from "convex/values";
import { loadEarningsByPeriod, loadLifetimeByMonth, loadMissedAndDeniedByCategory, loadMissedRevenue } from "./revenue";
import { loadOutOfStockItems, loadPriceRecommendations, loadSellRecommendations } from "./items";
import { loadRentalVolumeByCategory } from "./dashboard";
import { loadMonthlyVerificationLosses } from "./lib/monthly_verification";

export const getHome = query({
  args: {
    accountSlug: v.union(v.string(), v.null()),
    month: v.string(),
  },
  handler: async (ctx, { accountSlug, month }) => {
    const [
      missedRevenue,
      priceRecommendations,
      sellRecommendations,
      outOfStock,
      lifetime,
      earnings,
      verificationLosses,
      volumeByCategory,
      missedByCategory,
    ] = await Promise.all([
      loadMissedRevenue(ctx, { accountSlug, days: 30 }),
      loadPriceRecommendations(ctx, { accountSlug }),
      loadSellRecommendations(ctx, { accountSlug }),
      loadOutOfStockItems(ctx, { accountSlug, lookAheadDays: 14 }),
      loadLifetimeByMonth(ctx, { accountSlug }),
      loadEarningsByPeriod(ctx, { accountSlug, granularity: "monthly", months: 12 }),
      loadMonthlyVerificationLosses(ctx, month, accountSlug),
      loadRentalVolumeByCategory(ctx, { accountSlug, days: 30 }),
      loadMissedAndDeniedByCategory(ctx, { accountSlug, days: 30 }),
    ]);
    return {
      missedRevenue,
      priceRecommendations,
      sellRecommendations,
      outOfStock,
      lifetime,
      earnings,
      verificationLosses,
      volumeByCategory,
      missedByCategory,
      generatedAt: Date.now(),
    };
  },
});
