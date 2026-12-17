import { anyApi } from "convex/server";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/** Owner dashboard widgets may trail a reservation or price write by this long. */
export const OWNER_ANALYTICS_LAG_MS = 10 * 60 * 1000;
export const OWNER_ANALYTICS_REV_KEY = "owner-analytics:revision";
const MISSED_DAYS = [30, 90] as const;

export function missedAnalyticsKey(account: string | null, days: number) {
  return `owner-missed:${account ?? "all"}:${days}`;
}
export function priceAnalyticsKey(account: string | null) {
  return `owner-price:${account ?? "all"}`;
}
export function ownerAnalyticsCovers(account: string | null, days?: number) {
  return days === undefined || (MISSED_DAYS as readonly number[]).includes(days);
}

type RevState = { revision?: number; generation?: number; scheduledAt?: number; runningAt?: number };
const noted = new WeakSet<object>();

/** One coalesced rebuild per mutation, at most one running rebuild per 10 minutes. */
export function noteOwnerAnalyticsWrite(ctx: MutationCtx): Promise<void> {
  if (noted.has(ctx)) return Promise.resolve();
  noted.add(ctx);
  return enqueueOwnerAnalytics(ctx);
}

async function enqueueOwnerAnalytics(ctx: MutationCtx) {
  const now = Date.now();
  const row = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", OWNER_ANALYTICS_REV_KEY)).first();
  const state = (row?.payload ?? {}) as RevState;
  const revision = (state.revision ?? 0) + 1;
  const generation = (state.generation ?? 0) + 1;
  const leaseAt = state.runningAt ?? state.scheduledAt;
  const lease = typeof leaseAt === "number" && (leaseAt > now || now - leaseAt <= OWNER_ANALYTICS_LAG_MS);
  const payload: RevState = { revision, generation, ...(lease ? { scheduledAt: state.scheduledAt, runningAt: state.runningAt } : { scheduledAt: now }) };
  if (row) await ctx.db.patch(row._id, { payload, generatedAt: now });
  else await ctx.db.insert("mv_widgets", { key: OWNER_ANALYTICS_REV_KEY, payload, generatedAt: now });
  if (!lease) await ctx.scheduler.runAfter(OWNER_ANALYTICS_LAG_MS, anyApi.mv.owner_analytics.refreshQueued, {});
}

/** The stored row is served only when it was built from the current revision. */
export async function readOwnerAnalytics<T>(ctx: Pick<QueryCtx, "db">, key: string): Promise<T | null> {
  const rev = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", OWNER_ANALYTICS_REV_KEY)).first();
  const revision = (rev?.payload as RevState | undefined)?.revision;
  if (revision === undefined) return null;
  const row = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", key)).first();
  const payload = row?.payload as { revision?: number; value?: T } | undefined;
  if (!payload || payload.revision !== revision || !Object.prototype.hasOwnProperty.call(payload, "value")) return null;
  return payload.value as T;
}
