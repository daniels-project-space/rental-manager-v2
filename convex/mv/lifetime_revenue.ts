/**
 * MV: mv_lifetime_revenue (pass 11a, 2026-05-25)
 *
 * Wraps revenue.getLifetimeByMonth. Each live call collects the full
 * reservation history + AI decision/audit + insurance + historical
 * revenue. Per Convex billing: ~100GB/month of bandwidth.
 *
 * Refresher: daily via master.refreshSlow. Booking corrections can change
 * monthly totals, so revisions are recorded when published totals change.
 */
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import { internalAction, internalMutation, query } from "../owner_functions";
import { internal } from "../_generated/api";
import { anyApi } from "convex/server";
import { ACCOUNTS, ACCOUNT_ALL } from "./constants";
import { lifetimeRevisions } from "../lib/lifetime_revisions";
import { isLondonNight, nextLondonMorning } from "../lib/london_night";

const REFRESH_REQUEST_KEY = "meta:refresh_request";
const REFRESH_DEBOUNCE_MS = 10 * 60 * 1000;
const REFRESH_LEASE_MS = 10 * 60 * 1000;

export const refresh = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: true; written: number; durationMs: number }> => {
    if (isLondonNight(new Date())) {
      await ctx.runMutation(internal.mv.lifetime_revenue.requestRefresh, {});
      return { ok: true, written: 0, durationMs: 0 };
    }
    return await refreshAll(ctx, null);
  },
});

type RefreshState = { generation?: number; scheduledAt?: number; runningAt?: number; accounts?: string[] | null };

function leaseActive(at: number | undefined, now: number) {
  return typeof at === "number" && (at > now || now - at <= REFRESH_LEASE_MS);
}

function unionAccounts(prev: string[] | null | undefined, next: string[] | null): string[] | null {
  if (next === null || prev === null || prev === undefined) return null;
  return [...new Set([...prev, ...next])];
}

async function scheduleRefresh(ctx: { scheduler: { runAfter: Function; runAt: Function } }, now: number) {
  if (isLondonNight(new Date(now))) {
    const at = nextLondonMorning(new Date(now));
    await ctx.scheduler.runAt(at, internal.mv.lifetime_revenue.refreshQueued, {});
    return at;
  }
  await ctx.scheduler.runAfter(REFRESH_DEBOUNCE_MS, internal.mv.lifetime_revenue.refreshQueued, {});
  return now;
}

export const requestRefresh = internalMutation({
  args: { accounts: v.optional(v.array(v.string())) },
  handler: async (ctx, { accounts }) => {
    const now = Date.now();
    const queued = await ctx.db.query("mv_lifetime_revenue")
      .withIndex("by_account", (q) => q.eq("account", REFRESH_REQUEST_KEY)).first();
    const state = (queued?.payload ?? {}) as RefreshState;
    const generation = (state.generation ?? 0) + 1;
    const incoming = accounts?.length ? [...new Set(accounts)] : null;
    const leaseAt = state.runningAt ?? state.scheduledAt;
    if (queued && leaseActive(leaseAt, now)) {
      await ctx.db.patch(queued._id, { payload: { ...state, generation, accounts: unionAccounts(state.accounts, incoming) } });
      return { queued: true, coalesced: true };
    }
    const scheduledAt = await scheduleRefresh(ctx, now);
    const payload = { generation, scheduledAt, accounts: incoming };
    if (queued) await ctx.db.patch(queued._id, { payload, generatedAt: now });
    else await ctx.db.insert("mv_lifetime_revenue", { account: REFRESH_REQUEST_KEY, payload, generatedAt: now });
    return { queued: true, coalesced: false };
  },
});

export const beginRefreshRequest = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ generation: number; accounts: string[] | null } | null> => {
    const row = await ctx.db.query("mv_lifetime_revenue")
      .withIndex("by_account", (q) => q.eq("account", REFRESH_REQUEST_KEY)).first();
    if (!row) return null;
    const state = (row.payload ?? {}) as RefreshState;
    const now = Date.now();
    if (typeof state.runningAt === "number" && now - state.runningAt <= REFRESH_LEASE_MS) return null;
    const generation = state.generation ?? 0;
    await ctx.db.patch(row._id, { payload: { ...state, generation, scheduledAt: now, runningAt: now }, generatedAt: now });
    return { generation, accounts: state.accounts ?? null };
  },
});

export const finishRefreshRequest = internalMutation({
  args: { runGeneration: v.number() },
  handler: async (ctx, { runGeneration }) => {
    const row = await ctx.db.query("mv_lifetime_revenue")
      .withIndex("by_account", (q) => q.eq("account", REFRESH_REQUEST_KEY)).first();
    if (!row) return { queued: false };
    const state = (row.payload ?? {}) as RefreshState;
    const generation = state.generation ?? 0;
    if (generation > runGeneration) {
      const now = Date.now();
      const scheduledAt = await scheduleRefresh(ctx, now);
      await ctx.db.patch(row._id, { payload: { generation, scheduledAt, accounts: state.accounts ?? null }, generatedAt: now });
      return { queued: true };
    }
    await ctx.db.delete(row._id);
    return { queued: false };
  },
});

export const refreshQueued = internalAction({
  args: {},
  handler: async (ctx) => {
    const ticket = await ctx.runMutation(anyApi.mv.lifetime_revenue.beginRefreshRequest, {});
    if (!ticket) return { ok: true, skipped: 1, reason: "already-running-or-cleared" };
    try {
      return await refreshAll(ctx, ticket.accounts);
    } finally {
      await ctx.runMutation(anyApi.mv.lifetime_revenue.finishRefreshRequest, { runGeneration: ticket.generation });
    }
  },
});

export async function refreshAll(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any,
  accounts: string[] | null,
): Promise<{ ok: true; written: number; durationMs: number }> {
  const startedAt = Date.now();
  const scopes: Record<string, unknown> = accounts?.length
    ? await ctx.runQuery(internal.revenue.__service_getLifetimeScopesFor, { accounts })
    : await ctx.runQuery(internal.revenue.__service_getLifetimeScopes, {});
  const keys = accounts?.length ? [...new Set([...accounts, ACCOUNT_ALL])] : [ACCOUNT_ALL, ...ACCOUNTS];
  let written = 0;
  for (const account of keys) {
    if (scopes[account] === undefined) continue;
    const result = await ctx.runMutation(anyApi.mv.lifetime_revenue.write, {
      account,
      payload: scopes[account],
      generatedAt: startedAt,
    });
    if (!result?.skipped) written += 1;
  }
  return { ok: true, written, durationMs: Date.now() - startedAt };
}

export const write = internalMutation({
  args: { account: v.string(), payload: v.any(), generatedAt: v.number() },
  handler: async (ctx, { account, payload, generatedAt }) => {
    const existing = await ctx.db
      .query("mv_lifetime_revenue")
      .withIndex("by_account", (q) => q.eq("account", account))
      .first();
    // A delayed refresh must not overwrite a newer snapshot or duplicate its revisions.
    if (existing && existing.generatedAt >= generatedAt) return { ok: true, skipped: true };
    if (existing) {
      for (const revision of lifetimeRevisions(existing.payload, payload)) {
        await ctx.db.insert("lifetime_revenue_revisions", { account, generatedAt, ...revision });
      }
      await ctx.db.patch(existing._id, { payload, generatedAt });
    } else await ctx.db.insert("mv_lifetime_revenue", { account, payload, generatedAt });
    return { ok: true };
  },
});

export const getRevisions = query({
  args: { account: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { account, paginationOpts }) => ctx.db.query("lifetime_revenue_revisions")
    .withIndex("by_account_time", (q) => q.eq("account", account))
    .order("desc").paginate({ ...paginationOpts, numItems: Math.min(50, paginationOpts.numItems) }),
});

export const get = query({
  args: { account: v.optional(v.string()) },
  handler: async (ctx, { account }) => {
    const key = account ?? ACCOUNT_ALL;
    return await ctx.db
      .query("mv_lifetime_revenue")
      .withIndex("by_account", (q) => q.eq("account", key))
      .first();
  },
});
