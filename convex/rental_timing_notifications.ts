import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { queueNotificationEvents } from "./notifications";
import { rentalReminderEvent, rentalReminderSchedule } from "./lib/rental_timing_notifications";
import { syncRentalReminders } from "./lib/rental_timing_notifications";
import { isLiveRentalDeployment } from "./lib/live_deployment";

/** One clock, only due projected rows. No recurring rental/history scan. */
export const checkPickups = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (!isLiveRentalDeployment()) return { checked: 0, inserted: 0 };
    const now = Date.now();
    const due = await ctx.db.query("rental_pickup_reminders").withIndex("by_active_due", q => q.eq("active", true).lte("due_at", now)).take(100);
    let inserted = 0;
    for (const entry of due) {
      const rental = await ctx.db.get(entry.reservation_id);
      const event = rental ? rentalReminderEvent(rental, now, entry.kind ?? "pickup") : null;
      if (event) inserted += await queueNotificationEvents(ctx, [event]);
      await ctx.db.patch(entry._id, { active: false, ...(event ? { fired_schedule_key: rentalReminderSchedule(rental!, entry.kind ?? "pickup")!.local } : {}) });
      // Recover a missed source projection update without editing the rental.
      if (rental && event?.event_key !== `${entry.kind ?? "pickup"}15:${rental.account_slug}:${rental.hygglo_order_id}:${entry.schedule_key}`) await syncRentalReminders(ctx, rental);
    }
    if (due.length === 100) await ctx.scheduler.runAfter(0, internal.rental_timing_notifications.checkPickups, {});
    return { checked: due.length, inserted };
  },
});

/** One-time release/recovery projection. Does not edit a rental or send a test alert. */
export const seedUpcoming = internalMutation({
  args: { cursor: v.optional(v.string()), accountSlug: v.optional(v.string()) },
  handler: async (ctx, { cursor, accountSlug }) => {
    const reservations = ctx.db.query("reservations");
    const confirmed = accountSlug
      ? reservations.withIndex("by_account_status", q => q.eq("account_slug", accountSlug).eq("status", "confirmed"))
      : reservations.withIndex("by_status", q => q.eq("status", "confirmed"));
    const page = await confirmed.paginate({ cursor: cursor ?? null, numItems: 100 });
    for (const row of page.page) await syncRentalReminders(ctx, row);
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.rental_timing_notifications.seedUpcoming, {
      cursor: page.continueCursor, ...(accountSlug ? { accountSlug } : {}),
    });
    return { checked: page.page.length, done: page.isDone };
  },
});
