import { anyApi } from "convex/server";
import { v } from "convex/values";
import { internalAction, internalMutation } from "../owner_functions";
import { ACCOUNTS } from "./constants";
import { OWNER_ANALYTICS_LAG_MS, OWNER_ANALYTICS_REV_KEY, missedAnalyticsKey, priceAnalyticsKey } from "../lib/owner_analytics";
import { isLiveRentalDeployment } from "../lib/live_deployment";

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

type AnalyticsScope =
  | { kind: "missed"; accountSlug: string | null; days: 30 | 90 }
  | { kind: "price"; accountSlug: string | null };

/** One query per step. A 90-day missed-revenue read can spend the whole one-second limit on its own. */
export function analyticsScopes(): AnalyticsScope[] {
  const accounts: Array<string | null> = [null, ...ACCOUNTS];
  return accounts.flatMap((accountSlug) => [
    { kind: "missed" as const, accountSlug, days: 30 as const },
    { kind: "missed" as const, accountSlug, days: 90 as const },
    { kind: "price" as const, accountSlug },
  ]);
}

function scopeKey(scope: AnalyticsScope) {
  return scope.kind === "missed" ? missedAnalyticsKey(scope.accountSlug, scope.days) : priceAnalyticsKey(scope.accountSlug);
}

export const refreshScope = internalAction({
  args: { revision: v.number(), generation: v.number(), index: v.number() },
  handler: async (ctx, args): Promise<{ done?: true; stale?: true; ok?: true; failed?: true; index: number }> => {
    const list = analyticsScopes();
    if (args.index >= list.length) {
      await ctx.runMutation(anyApi.mv.owner_analytics.finishRefresh, { generation: args.generation });
      return { done: true, index: args.index };
    }
    const scope = list[args.index];
    let failed = false;
    try {
      const value = scope.kind === "missed"
        ? await ctx.runQuery(anyApi.revenue.__service_getMissedRevenue, { accountSlug: scope.accountSlug, days: scope.days, _bypassMv: true })
        : await ctx.runQuery(anyApi.items.__service_getPriceRecommendations, { accountSlug: scope.accountSlug, _bypassMv: true });
      const published: { stale?: boolean } = await ctx.runMutation(anyApi.mv.owner_analytics.publish, {
        revision: args.revision, rows: [{ key: scopeKey(scope), value }],
      });
      if (published?.stale) {
        await ctx.runMutation(anyApi.mv.owner_analytics.finishRefresh, { generation: args.generation });
        return { stale: true, index: args.index };
      }
    } catch (error) {
      failed = true;
      console.warn("[mv/owner_analytics] scope failed", args.index, scope.kind, scope.accountSlug ?? "all", scope.kind === "missed" ? scope.days : "", String(error));
    }
    await ctx.scheduler.runAfter(0, anyApi.mv.owner_analytics.refreshScope, {
      revision: args.revision, generation: args.generation, index: args.index + 1,
    });
    return failed ? { failed: true, index: args.index } : { ok: true, index: args.index };
  },
});

export const refreshQueued = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: true; skipped: number; scheduled?: number }> => {
    if (!isLiveRentalDeployment()) return { ok: true, skipped: 1 };
    const ticket: { revision: number; generation: number } | null = await ctx.runMutation(anyApi.mv.owner_analytics.beginRefresh, {});
    if (!ticket) return { ok: true, skipped: 1 };
    await ctx.scheduler.runAfter(0, anyApi.mv.owner_analytics.refreshScope, {
      revision: ticket.revision, generation: ticket.generation, index: 0,
    });
    return { ok: true, skipped: 0, scheduled: analyticsScopes().length };
  },
});
