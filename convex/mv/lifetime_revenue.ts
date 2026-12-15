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

export const refresh = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: true; written: number; durationMs: number }> => {
    return await refreshAll(ctx);
  },
});

export async function refreshAll(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: any,
): Promise<{ ok: true; written: number; durationMs: number }> {
  const startedAt = Date.now();
  const slugs: Array<{ key: string; arg: string | null }> = [
    { key: ACCOUNT_ALL, arg: null },
    ...ACCOUNTS.map((s) => ({ key: s, arg: s })),
  ];
  let written = 0;
  for (const { key, arg } of slugs) {
    const payload = await ctx.runQuery(internal.revenue.__service_getLifetimeByMonth, {
      accountSlug: arg,
      _bypassMv: true,
    });
    await ctx.runMutation(anyApi.mv.lifetime_revenue.write, {
      account: key,
      payload,
      generatedAt: startedAt,
    });
    written += 1;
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
