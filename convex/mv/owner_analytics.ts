import { anyApi } from "convex/server";
import { v } from "convex/values";
import { internalAction, internalMutation } from "../owner_functions";
import { ACCOUNTS } from "./constants";
import { OWNER_ANALYTICS_LAG_MS, OWNER_ANALYTICS_REV_KEY, missedAnalyticsKey, priceAnalyticsKey } from "../lib/owner_analytics";

type RevState = { revision?: number; generation?: number; scheduledAt?: number; runningAt?: number };

export const beginRefresh = internalMutation({
  args: {},
  handler: async (ctx) => {
    const row = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", OWNER_ANALYTICS_REV_KEY)).first();
    if (!row) return null;
    const state = (row.payload ?? {}) as RevState;
    const now = Date.now();
    if (typeof state.runningAt === "number" && now - state.runningAt <= OWNER_ANALYTICS_LAG_MS) return null;
    await ctx.db.patch(row._id, { payload: { ...state, scheduledAt: now, runningAt: now }, generatedAt: now });
    return { revision: state.revision ?? 0, generation: state.generation ?? 0 };
  },
});

export const publish = internalMutation({
  args: { revision: v.number(), rows: v.array(v.object({ key: v.string(), value: v.any() })) },
  handler: async (ctx, { revision, rows }) => {
    const rev = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", OWNER_ANALYTICS_REV_KEY)).first();
    if ((rev?.payload as RevState | undefined)?.revision !== revision) return { stale: true };
    const now = Date.now();
    for (const entry of rows) {
      const existing = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", entry.key)).first();
      const payload = { revision, value: entry.value };
      if (existing) await ctx.db.patch(existing._id, { payload, generatedAt: now });
      else await ctx.db.insert("mv_widgets", { key: entry.key, payload, generatedAt: now });
    }
    return { stale: false };
  },
});

export const finishRefresh = internalMutation({
  args: { generation: v.number() },
  handler: async (ctx, { generation }) => {
    const row = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", OWNER_ANALYTICS_REV_KEY)).first();
    if (!row) return { queued: false };
    const state = (row.payload ?? {}) as RevState;
    const now = Date.now();
    if ((state.generation ?? 0) > generation) {
      await ctx.db.patch(row._id, { payload: { ...state, runningAt: undefined, scheduledAt: now }, generatedAt: now });
      await ctx.scheduler.runAfter(OWNER_ANALYTICS_LAG_MS, anyApi.mv.owner_analytics.refreshQueued, {});
      return { queued: true };
    }
    await ctx.db.patch(row._id, { payload: { revision: state.revision, generation: state.generation }, generatedAt: now });
    return { queued: false };
  },
});

export const refreshQueued = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: true; skipped: number; stale?: boolean; written?: number }> => {
    const ticket: { revision: number; generation: number } | null = await ctx.runMutation(anyApi.mv.owner_analytics.beginRefresh, {});
    if (!ticket) return { ok: true, skipped: 1 };
    const accounts: Array<string | null> = [null, ...ACCOUNTS];
    const rows: Array<{ key: string; value: unknown }> = [];
    try {
      for (const accountSlug of accounts) {
        for (const days of [30, 90]) {
          rows.push({
            key: missedAnalyticsKey(accountSlug, days),
            value: await ctx.runQuery(anyApi.revenue.__service_getMissedRevenue, { accountSlug, days, _bypassMv: true }),
          });
        }
        rows.push({
          key: priceAnalyticsKey(accountSlug),
          value: await ctx.runQuery(anyApi.items.__service_getPriceRecommendations, { accountSlug, _bypassMv: true }),
        });
      }
      const published: { stale: boolean } = await ctx.runMutation(anyApi.mv.owner_analytics.publish, { revision: ticket.revision, rows });
      return { ok: true, skipped: 0, stale: published.stale, written: rows.length };
    } finally {
      await ctx.runMutation(anyApi.mv.owner_analytics.finishRefresh, { generation: ticket.generation });
    }
  },
});
