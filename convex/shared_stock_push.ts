/**
 * Push the shared-stock snapshot to DB Cinema when stock inputs change.
 * The website still falls back to /dbcinema/storefront-read if a push is missed.
 */
import { internalAction, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { isLiveRentalDeployment } from "./lib/live_deployment";

const PUSH_DEBOUNCE_MS = 30_000;

export const requestPush = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (!isLiveRentalDeployment()) return { queued: false };
    await ctx.scheduler.runAfter(PUSH_DEBOUNCE_MS, internal.shared_stock_push.pushNow, {});
    return { queued: true };
  },
});

export const pushNow = internalAction({
  args: {},
  handler: async (ctx) => {
    if (!isLiveRentalDeployment()) return { pushed: false, reason: "not_live" };
    const cloud = process.env.DBCINEMA_CONVEX_URL ?? "";
    const secret = process.env.DBCINEMA_WEBHOOK_SECRET ?? "";
    if (!cloud || !secret) return { pushed: false, reason: "unconfigured" };
    const site = cloud.replace(".convex.cloud", ".convex.site");
    const rows = await ctx.runQuery(internal.items.__service_sharedStockForStorefront, {});
    const snapshot = Array.isArray(rows) ? rows[0] : rows;
    const response = await fetch(new URL("/rmv2/shared-stock", site).href, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        "content-type": "application/json",
        "x-dbcinema-sync-token": secret,
      },
      body: JSON.stringify({ protocolVersion: 1, snapshot }),
    });
    if (!response.ok) {
      throw new Error(`DB Cinema shared-stock push rejected (HTTP ${response.status})`);
    }
    return { pushed: true };
  },
});
