/**
 * Web-push / notification plumbing (2026-06-23).
 *
 * Queries + mutations only (V8 runtime). The actual push delivery lives in
 * `notifications_send.ts` ("use node" — web-push needs Node crypto).
 *
 * Flow:
 *   poller upsert detects a transition (new confirmed booking / new request)
 *     → queueNotificationEvents() inserts a `notification_events` row (deduped)
 *       and schedules internal.notifications_send.dispatchPending
 *         → claimPending() atomically claims the pending rows
 *           → web-push to every subscription + Telegram to Daniel, marks delivered.
 *
 * TWO independent guards, easy to confuse:
 *   1. queueNotificationEvents' (thread_id, type) window — stops duplicate
 *      EVENTS being inserted when a re-poll re-sees the same transition.
 *   2. claimPending's `dispatch_claimed_at` — stops duplicate SENDS of one
 *      already-inserted event when two dispatchPending runs overlap.
 *
 * The dashboard bell calls getVapidPublicKey + savePushSubscription to opt in,
 * and listRecent / markAllRead to render the dropdown + unread badge.
 *
 * Convex prod env (npx convex env set):
 *   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:…)
 *   NOTIF_BASE_URL (optional, defaults to the prod alias)
 */
import { v } from "convex/values";
import { ownsPushDestination, validatePushSubscription, pushCredentialHash, validPushRenewalCredential, pushKeysHash } from "./lib/push_registration";
import {
  rentalReminderEvent,
} from "./lib/rental_timing_notifications";
import {
  query,
  mutation,
  internalQuery,
  internalMutation,
  type MutationCtx,
} from "./owner_functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  NOTIFICATION_CLAIM_STALE_MS,
  notificationAttemptDue,
  notificationClaimAvailable,
  notificationRetryDelayMs,
  buildConfirmedBookingNotificationCopy,
  isMoneyOnlyMode,
  notificationHasIncome,
  resolvePushSubscriptionMode,
  shouldReplayPreferenceSuppressedLowResponseRateAlert,
} from "./lib/notification_events";

export const NOTIF_TYPES = ["booking_confirmed", "new_request", "renter_message", "low_response_rate", "human_request", "booking_cancelled", "email_notification", "booking_update", "pickup_reminder", "return_reminder", "rental_time_changed"] as const;
export type NotifType = (typeof NOTIF_TYPES)[number];
export const PUSH_NOTIFICATION_MODES = ["all", "money_only", "my_share"] as const;
export type PushNotificationMode = (typeof PUSH_NOTIFICATION_MODES)[number];

/** Convex validator for the per-device mode — one source of truth for args. */
const pushModeValidator = v.union(
  v.literal("all"),
  v.literal("money_only"),
  v.literal("my_share"),
);

const replayPreferenceSuppressedRateAlertsRef = internal.notifications.replayRecentPreferenceSuppressedLowResponseRateAlerts;

export interface NotifEventInput {
  type: NotifType;
  event_key?: string;
  source_kind?: string;
  source_channel?: string;
  created_at?: number;
  thread_id: string;
  account_slug?: string;
  title: string;
  body: string;
  url: string;
  /** Raw copy ingredients — lets the bell/dispatcher re-render per device mode. */
  copy_data?: {
    renter_name?: string;
    item_name?: string;
    gross?: number;
    net?: number;
    currency?: string;
  };
}

/**
 * Insert notification events (deduped) and schedule delivery. Called from the
 * poller's batch upsert (a mutation), so it takes a MutationCtx and runs inline
 * — no cross-mutation hop. De-dupe: skip a (thread_id, type) we already fired in
 * the last 24h, so a re-poll that re-sees the same transition can't double-send.
 */
export async function queueNotificationEvents(
  ctx: MutationCtx,
  events: NotifEventInput[],
): Promise<number> {
  return (await queueNotificationEventsDetailed(ctx, events)).length;
}

/**
 * As `queueNotificationEvents`, but reports the thread_ids that were actually
 * inserted rather than just how many.
 *
 * Callers that keep their own "last alerted at" bookkeeping need this: stamping
 * that timestamp when the dedupe window silently dropped the event starts a
 * re-arm clock for a notification the user never received. See
 * channel_response_rates:write.
 */
export async function queueNotificationEventsDetailed(
  ctx: MutationCtx,
  events: NotifEventInput[],
): Promise<string[]> {
  if (events.length === 0) return [];
  const now = Date.now();
  const insertedThreadIds: string[] = [];
  for (const e of events) {
    // Type-aware dedup. renter_message events are ALREADY gated on a genuinely
    // new inserted message (upsertMessages only queues the latest NEW message per
    // thread, and a re-poll re-seeing a message is skipped), so a 24h window here
    // just silenced follow-up messages ("sometimes I get no notification for a
    // message"). Use a tiny window for those — only to guard an overlapping
    // re-poll double-firing the SAME message. Transition-based types
    // (new_request / booking_confirmed) keep the 24h window so a re-poll that
    // re-sees the same state can't double-send.
    if (e.event_key) {
      const saved = await ctx.db.query("notification_events").withIndex("by_event_key", q => q.eq("event_key", e.event_key)).first();
      if (saved) continue;
    }
    const dedupeMs = e.type === "renter_message" ? 30 * 1000 : 24 * 60 * 60 * 1000;
    const recent = await ctx.db
      .query("notification_events")
      .withIndex("by_thread_type", (q) =>
        q.eq("thread_id", e.thread_id).eq("type", e.type),
      )
      .order("desc")
      .first();
    if (!e.event_key && recent && now - recent.created_at < dedupeMs) continue;
    await ctx.db.insert("notification_events", {
      type: e.type,
      event_key: e.event_key, source_kind: e.source_kind, source_channel: e.source_channel,
      thread_id: e.thread_id,
      account_slug: e.account_slug,
      title: e.title,
      body: e.body,
      url: e.url,
      copy_data: e.copy_data,
      created_at: e.created_at ?? now,
    });
    insertedThreadIds.push(e.thread_id);
  }
  if (insertedThreadIds.length > 0) {
    await ctx.scheduler.runAfter(
      0,
      internal.notifications_send.dispatchPending,
      {},
    );
  }
  return insertedThreadIds;
}

// ── Bell: VAPID key + subscription management ─────────────────────────

export const getVapidPublicKey = query({
  args: {},
  handler: async (): Promise<string | null> => {
    return process.env.VAPID_PUBLIC_KEY ?? null;
  },
});

type PushSaveArgs={endpoint:string;p256dh:string;auth:string;mode?:PushNotificationMode;user_agent?:string;activate?:boolean;previous_endpoint?:string;renewal_credential?:string};
async function upsertSelectedPush(ctx:MutationCtx,args:PushSaveArgs){
    validatePushSubscription(args);
    const now = Date.now();
    const subscriptions = await ctx.db.query("push_subscriptions").collect();
    const existing = subscriptions.find(s => s.endpoint === args.endpoint);
    const selected = await ctx.db.query("push_registration").withIndex("by_slot", q => q.eq("slot", "primary")).unique();
    // Migrate the current destination, never whichever tab refreshes next.
    const legacy = [...subscriptions].sort((a, b) => b.last_seen_at - a.last_seen_at)[0];
    const currentEndpoint = selected?.endpoint ?? legacy?.endpoint ?? null;
    // A lane value is not an activation gesture: stale clients may send it
    // during refresh. Only the explicit new Enable action can move delivery.
    const activate = args.activate === true;
    const mode = resolvePushSubscriptionMode({ requested: activate ? args.mode : undefined,
      existing: existing?.mode, previousActive: selected?.mode ?? legacy?.mode });
    if (!ownsPushDestination({ ...args, activate }, currentEndpoint)) return { status: "inactive" as const, active: false, mode };
    const subscription_keys_hash=await pushKeysHash(args);
    const credentialsChanged=existing ? existing.p256dh!==args.p256dh || existing.auth!==args.auth
      : !!selected?.subscription_keys_hash && selected.subscription_keys_hash!==subscription_keys_hash;
    if(args.renewal_credential && !/^[a-f0-9]{64}$/.test(args.renewal_credential))throw new Error("Invalid push renewal credential");
    const renewal_credential_hash=args.renewal_credential ? await pushCredentialHash(args.renewal_credential)
      : activate && selected?.endpoint!==args.endpoint ? undefined : selected?.renewal_credential_hash;
    if (selected?.needs_renewal && args.endpoint === selected.endpoint && !credentialsChanged)
      return { status: "renewal_required" as const, active: false, mode };

    const user_agent=args.user_agent ?? existing?.user_agent ?? subscriptions.find(s=>s.endpoint===currentEndpoint)?.user_agent;
    // One intentional destination. Only its renewal or an explicit Enable
    // gesture can replace a row; desktop heartbeats cannot delete the phone.
    for (const row of subscriptions) if (row.endpoint !== args.endpoint) await ctx.db.delete(row._id);
    if (existing) {
      if (credentialsChanged || existing.mode !== mode || existing.user_agent !== user_agent || now - existing.last_seen_at >= 24 * 60 * 60 * 1000)
        await ctx.db.patch(existing._id, { p256dh: args.p256dh, auth: args.auth, mode, user_agent, last_seen_at: now });
    } else await ctx.db.insert("push_subscriptions", { endpoint: args.endpoint, p256dh: args.p256dh, auth: args.auth, mode, user_agent, created_at: now, last_seen_at: now });
    if (!selected) await ctx.db.insert("push_registration", { slot: "primary", endpoint: args.endpoint, mode, needs_renewal: false, updated_at: now,renewal_credential_hash,subscription_keys_hash });
    else if (selected.endpoint !== args.endpoint || selected.mode !== mode || selected.needs_renewal || selected.renewal_credential_hash!==renewal_credential_hash || selected.subscription_keys_hash!==subscription_keys_hash)
      await ctx.db.patch(selected._id, { endpoint: args.endpoint, mode, needs_renewal: false, updated_at: now,renewal_credential_hash,subscription_keys_hash });
    if (!existing || credentialsChanged) await ctx.scheduler.runAfter(0, internal.notifications_send.dispatchPending, {});
    return { status: existing ? "updated" as const : "created" as const, active: true, mode };
}
export const savePushSubscription = mutation({
  args: {
    endpoint: v.string(), p256dh: v.string(), auth: v.string(),
    mode: v.optional(pushModeValidator), user_agent: v.optional(v.string()),
    activate: v.optional(v.boolean()), previous_endpoint: v.optional(v.string()), renewal_credential:v.optional(v.string()),
  },
  handler:upsertSelectedPush,
});

// The cookie-independent route must present the selected device's capability.
export const renewPushSubscription=mutation({
 args:{endpoint:v.string(),p256dh:v.string(),auth:v.string(),previous_endpoint:v.string(),renewal_credential:v.string()},
 handler:async(ctx,args)=>{
  const selected=await ctx.db.query("push_registration").withIndex("by_slot",q=>q.eq("slot","primary")).unique();
  if(!selected || !await validPushRenewalCredential(args.renewal_credential,selected.renewal_credential_hash)
    || (args.previous_endpoint!==selected.endpoint && args.endpoint!==selected.endpoint))return {active:false,status:"inactive" as const};
  return upsertSelectedPush(ctx,{endpoint:args.endpoint,p256dh:args.p256dh,auth:args.auth,previous_endpoint:selected.endpoint});
 },
});

export const pushRegistrationStatus = query({ args: { endpoint: v.string() }, handler: async (ctx, { endpoint }) => {
  const selected = await ctx.db.query("push_registration").withIndex("by_slot", q => q.eq("slot", "primary")).unique();
  const existing = await ctx.db.query("push_subscriptions").withIndex("by_endpoint", q => q.eq("endpoint", endpoint)).first();
  return { active: !!existing && (!selected || (selected.endpoint === endpoint && !selected.needs_renewal)),
    needs_renewal: selected?.endpoint === endpoint && selected.needs_renewal,
    mode: existing?.mode ?? (selected?.endpoint === endpoint ? selected.mode : undefined) };
} });

export const setPushSubscriptionMode = mutation({
  args: {
    endpoint: v.string(),
    mode: pushModeValidator,
  },
  handler: async (ctx, { endpoint, mode }) => {
    const existing = await ctx.db
      .query("push_subscriptions")
      .withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint))
      .first();
    if (!existing) throw new Error("Enable phone notifications on this device first.");
    if (existing.mode !== mode) {
      await ctx.db.patch(existing._id, { mode, last_seen_at: Date.now() });
      const selected = await ctx.db.query("push_registration").withIndex("by_slot", q => q.eq("slot", "primary")).unique();
      if (selected?.endpoint === endpoint) await ctx.db.patch(selected._id, { mode, updated_at: Date.now() });
      // `my_share` and `money_only` deliberately suppress operational alerts.
      // If Daniel moves back to All updates, replay a recently suppressed
      // low-response warning through the normal dispatcher rather than making
      // him wait for a future threshold crossing.
      if (mode === "all" && isMoneyOnlyMode(existing.mode)) {
        await ctx.scheduler.runAfter(0, replayPreferenceSuppressedRateAlertsRef, {});
      }
    }
    return { mode };
  },
});

/**
 * Re-open recent rate alerts that were marked delivered only because every
 * channel was configured to suppress them. This is intentionally internal,
 * bounded to 24 hours by the shared predicate, and resets the retry metadata
 * so `dispatchPending` can make one fresh real delivery attempt.
 */
export const replayRecentPreferenceSuppressedLowResponseRateAlerts = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const recent = await ctx.db
      .query("notification_events")
      .withIndex("by_created")
      .order("desc")
      .take(100);
    let replayed = 0;
    for (const event of recent) {
      if (!shouldReplayPreferenceSuppressedLowResponseRateAlert(event, now)) continue;
      await ctx.db.patch(event._id, {
        delivered_at: undefined,
        read_at: undefined,
        dispatch_claimed_at: undefined,
        delivery_attempts: undefined,
        last_attempt_at: undefined,
        delivery_exhausted_at: undefined,
        push_ok: undefined,
        push_eligible: undefined,
        push_suppressed: undefined,
        telegram_ok: undefined,
        telegram_eligible: undefined,
        telegram_suppressed: undefined,
        telegram_send_started_at: undefined,
        telegram_uncertain_at: undefined,
      });
      replayed++;
    }
    if (replayed > 0) {
      await ctx.scheduler.runAfter(0, internal.notifications_send.dispatchPending, {});
    }
    return { replayed };
  },
});

export const removePushSubscription = mutation({
  args: { endpoint: v.string() },
  handler: async (ctx, { endpoint }) => {
    const existing = await ctx.db
      .query("push_subscriptions")
      .withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint))
      .first();
    if (existing) await ctx.db.delete(existing._id);
    const selected = await ctx.db.query("push_registration").withIndex("by_slot", q => q.eq("slot", "primary")).unique();
    if (selected?.endpoint === endpoint) await ctx.db.delete(selected._id);
    return { status: "ok" as const };
  },
});

// ── Bell: recent notifications + unread badge ─────────────────────────

export const listRecent = query({
  args: { limit: v.optional(v.number()), mode: v.optional(pushModeValidator) },
  handler: async (ctx, { limit = 20, mode }) => {
    const count = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = isMoneyOnlyMode(mode)
      ? (await ctx.db.query("notification_events").withIndex("by_type_created", q => q.eq("type", "booking_confirmed")).order("desc").take(100)).filter(notificationHasIncome).slice(0,count)
      : await ctx.db.query("notification_events").withIndex("by_created").order("desc").take(count);
    // Re-render money copy for the mode this device is on, so the bell list
    // never disagrees with the push it just received (notably "my_share",
    // which shows 50%). Rows without copy_data (pre-2026-08-16, and the
    // non-booking types) keep their stored title/body verbatim.
    const events = rows.map((e) =>
      e.copy_data
        ? {
            ...e,
            ...buildConfirmedBookingNotificationCopy({
              renterName: e.copy_data.renter_name,
              itemName: e.copy_data.item_name,
              accountSlug: e.account_slug,
              gross: e.copy_data.gross,
              net: e.copy_data.net,
              currency: e.copy_data.currency,
              mode,
            }),
            ...(mode === "my_share" ? { copy_data: undefined } : {}),
          }
        : e,
    );
    const unread = events.filter((e) => e.read_at === undefined).length;
    return { events, unread };
  },
});

export const markAllRead = mutation({
  args: { mode: v.optional(pushModeValidator) },
  handler: async (ctx, { mode }) => {
    const now = Date.now();
    const unread = isMoneyOnlyMode(mode)
      ? (await ctx.db.query("notification_events").withIndex("by_type_created", q => q.eq("type", "booking_confirmed")).order("desc").take(100)).filter(notificationHasIncome)
      : await ctx.db.query("notification_events").withIndex("by_created").order("desc").take(100);
    let n = 0;
    for (const e of unread) {
      if (e.read_at === undefined) {
        await ctx.db.patch(e._id, { read_at: now });
        n++;
      }
    }
    return { marked: n };
  },
});

/**
 * Fire a test notification (bell "Send test" button). Inserts a one-off event
 * with a unique thread id (bypasses the dedupe) and dispatches it, so the
 * operator can confirm their phone actually receives a push after enabling.
 */
export const sendTestNotification = mutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    // Point the test at a REAL pending request so tapping it opens an actual
    // chat thread (demonstrates the deep link), falling back to the dashboard.
    const pending = await ctx.db
      .query("reservations")
      .withIndex("by_awaiting_owner_action", (q) =>
        q.eq("awaiting_owner_action", true),
      )
      .first();
    const url = pending?.hygglo_order_id
      ? `/?thread=${encodeURIComponent(pending.hygglo_order_id)}${pending.account_slug ? `&account=${encodeURIComponent(pending.account_slug)}` : ""}`
      : "/";
    await ctx.db.insert("notification_events", {
      type: "booking_confirmed",
      thread_id: `test-${now}`,
      title: "🎉 Money notification test",
      body: "Your confirmed-rental alerts are working.",
      url,
      created_at: now,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.notifications_send.dispatchPending,
      {},
    );
    return { ok: true as const };
  },
});

// ── Internal helpers for the "use node" dispatcher ────────────────────

/**
 * Atomically claim the events THIS dispatcher is allowed to send (2026-08-14).
 *
 * Replaces the old `getUndelivered` internalQuery, which was the duplicate-send
 * bug: dispatchPending is scheduled from four independent call sites (queue,
 * savePushSubscription x2, sendTestNotification) plus its own retry reschedule,
 * so overlapping invocations are routine — three Hygglo accounts are polled
 * sequentially every ~2 min. The old sequence was
 *   query undelivered → (network: web-push + Telegram) → markDelivered,
 * so `delivered_at` was only written AFTER the sends. Two dispatchers reading
 * during that window both saw the row as undelivered and both sent it.
 *
 * A Convex mutation is a serializable transaction: read-and-patch here commit
 * together, and a conflicting concurrent mutation is retried against the new
 * state. So exactly one invocation can transition a row from unclaimed to
 * claimed; the loser sees `dispatch_claimed_at` set and skips the row.
 *
 * Returns only the rows this caller actually won.
 */
export const claimPending = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: async (
    ctx,
    { limit = 50 },
  ): Promise<Doc<"notification_events">[]> => {
    const now = Date.now();
    const rows = await ctx.db
      .query("notification_events")
      .withIndex("by_delivered", (q) => q.eq("delivered_at", undefined))
      .order("desc")
      .take(100);
    const claimed: Doc<"notification_events">[] = [];
    for (const event of rows) {
      if (claimed.length >= limit) break;
      const staleClaim = typeof event.dispatch_claimed_at === "number" &&
        now - event.dispatch_claimed_at >= NOTIFICATION_CLAIM_STALE_MS;
      if (staleClaim && typeof event.telegram_send_started_at === "number") {
        // The worker died after starting an external Telegram request. The
        // provider may have accepted it, so never steal this claim and resend.
        await ctx.db.patch(event._id, {
          telegram_uncertain_at: event.telegram_send_started_at,
          telegram_send_started_at: undefined,
          delivery_exhausted_at: now,
          dispatch_claimed_at: undefined,
          delivery_attempts: (event.delivery_attempts ?? 0) + 1,
          last_attempt_at: now,
        });
        continue;
      }
      // Retry/exhaustion gating is unchanged — an event that is backing off or
      // has burned its attempts is not claimable in the first place.
      if (!notificationAttemptDue(event, now)) continue;
      if (!notificationClaimAvailable(event, now)) continue;
      let refreshed = event;
      if (event.type === "pickup_reminder" || event.type === "return_reminder") {
        const orderId = event.account_slug === "dbcinema_web" ? event.thread_id.replace(/^dbcinema:/, "") : event.thread_id;
        const rental = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", orderId)).first();
        const current = rental && rental.account_slug === event.account_slug ? rentalReminderEvent(rental, now, event.type === "pickup_reminder" ? "pickup" : "return") : null;
        if (!current || current.event_key !== event.event_key) {
          // A reschedule, cancellation or expired fifteen-minute window must
          // not produce a stale push (including a later delivery retry).
          await ctx.db.patch(event._id, { delivered_at: now, delivery_exhausted_at: now });
          continue;
        }
        refreshed = { ...event, title: current.title, body: current.body };
      }
      await ctx.db.patch(event._id, { dispatch_claimed_at: now });
      claimed.push({ ...refreshed, dispatch_claimed_at: now });
    }
    return claimed;
  },
});

/** Durable marker written immediately before the external Telegram request. */
export const markTelegramAttemptStarted = internalMutation({
  args: { id: v.id("notification_events"), claimAt: v.number() },
  handler: async (ctx, { id, claimAt }) => {
    const event = await ctx.db.get(id);
    if (!event || event.dispatch_claimed_at !== claimAt || event.delivered_at !== undefined ||
        event.delivery_exhausted_at !== undefined || event.telegram_send_started_at !== undefined) return false;
    await ctx.db.patch(id, { telegram_send_started_at: Date.now() });
    return true;
  },
});

/**
 * Release claims without recording a delivery attempt. Used when the dispatcher
 * throws mid-flight: the events must go back in the pool for a later run rather
 * than sit claimed until the staleness window expires. Deliberately does NOT
 * touch delivery_attempts — nothing was concluded about deliverability.
 */
export const releaseClaims = internalMutation({
  args: { claims: v.array(v.object({ id: v.id("notification_events"), claimAt: v.number() })) },
  handler: async (ctx, { claims }) => {
    let released = 0;
    for (const { id, claimAt } of claims) {
      const existing = await ctx.db.get(id);
      if (!existing || existing.dispatch_claimed_at !== claimAt) continue;
      await ctx.db.patch(id, { dispatch_claimed_at: undefined });
      released++;
    }
    return { released };
  },
});

export const getSubscriptions = internalQuery({
  args: {},
  handler: async (ctx): Promise<Doc<"push_subscriptions">[]> => {
    return await ctx.db.query("push_subscriptions").collect();
  },
});

export const markDelivered = internalMutation({
  args: {
    claims: v.array(v.object({ id: v.id("notification_events"), claimAt: v.number() })),
    // Per-event channel outcome (how many pushes landed / Telegram ok) so a
    // "delivered" event that reached NO channel is visible in the data.
    outcomes: v.optional(
      v.array(
        v.object({
          id: v.id("notification_events"),
          claimAt: v.number(),
          push_ok: v.number(),
          push_eligible: v.optional(v.number()),
          push_suppressed: v.optional(v.number()),
          telegram_ok: v.boolean(),
          telegram_uncertain: v.optional(v.boolean()),
          telegram_eligible: v.optional(v.boolean()),
          telegram_suppressed: v.optional(v.boolean()),
        }),
      ),
    ),
  },
  handler: async (ctx, { claims, outcomes }) => {
    const now = Date.now();
    const byId = new Map((outcomes ?? []).map((o) => [o.id, o]));
    let delivered = 0;
    let retryable = 0;
    let exhausted = 0;
    let retryAfterMs: number | undefined;
    for (const { id, claimAt } of claims) {
      const o = byId.get(id);
      const existing = await ctx.db.get(id);
      if (!existing || existing.dispatch_claimed_at !== claimAt || !o) continue;
      const attempts = (existing.delivery_attempts ?? 0) + 1;
      const eligibleChannels = o
        ? (o.push_eligible ?? 0) + (o.telegram_eligible ? 1 : 0)
        : 0;
      const suppressedChannels = o
        ? (o.push_suppressed ?? 0) + (o.telegram_suppressed ? 1 : 0)
        : 0;
      const preferenceSuppressed = !!o &&
        eligibleChannels === 0 &&
        suppressedChannels > 0;
      const succeeded = !!o && (o.push_ok > 0 || o.telegram_ok || preferenceSuppressed);
      await ctx.db.patch(id, {
        ...(succeeded ? { delivered_at: now } : {}),
        // Always release the claim. Confirmed failures can retry after their
        // backoff; uncertain Telegram outcomes are exhausted above so they
        // cannot duplicate a message that may already have reached the bot.
        dispatch_claimed_at: undefined,
        telegram_send_started_at: undefined,
        delivery_attempts: attempts,
        last_attempt_at: now,
        ...(succeeded ? { delivery_exhausted_at: undefined } : o.telegram_uncertain
          ? { delivery_exhausted_at: now, telegram_uncertain_at: now }
          : attempts >= MAX_NOTIFICATION_DELIVERY_ATTEMPTS
          ? { delivery_exhausted_at: now }
          : {}),
        ...(o.telegram_uncertain ? { telegram_uncertain_at: now } : o.telegram_ok ? { telegram_uncertain_at: undefined } : {}),
        ...(o ? {
          push_ok: o.push_ok,
          push_eligible: o.push_eligible ?? 0,
          push_suppressed: o.push_suppressed ?? 0,
          telegram_ok: o.telegram_ok,
          telegram_uncertain: o.telegram_uncertain ?? false,
          telegram_eligible: o.telegram_eligible ?? false,
          telegram_suppressed: o.telegram_suppressed ?? false,
        } : {}),
      });
      if (succeeded) delivered++;
      else if (attempts >= MAX_NOTIFICATION_DELIVERY_ATTEMPTS) exhausted++;
      else {
        retryable++;
        const delay = notificationRetryDelayMs(attempts);
        retryAfterMs = retryAfterMs === undefined ? delay : Math.min(retryAfterMs, delay);
      }
    }
    return { delivered, retryable, exhausted, retryAfterMs };
  },
});

export const pruneSubscriptions = internalMutation({
  args: { endpoints: v.array(v.string()) },
  handler: async (ctx, { endpoints }) => {
    for (const endpoint of endpoints) {
      const row = await ctx.db
        .query("push_subscriptions")
        .withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint))
        .first();
      if (row) await ctx.db.delete(row._id);
      const selected = await ctx.db.query("push_registration").withIndex("by_slot", q => q.eq("slot", "primary")).unique();
      if (selected?.endpoint === endpoint) await ctx.db.patch(selected._id, { needs_renewal: true, updated_at: Date.now() });
    }
  },
});

// Re-export the Id type usage so dataModel import isn't flagged unused.
export type NotificationEventId = Id<"notification_events">;
