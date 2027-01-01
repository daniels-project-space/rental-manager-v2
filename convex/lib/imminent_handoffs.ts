import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { websiteCalendarPeriods, websiteWindowUnits } from "./reservations/itemUnits";
import { calendarMinute, handoffLondonClock, nearbyCalendarDates, type ImminentHandoffCandidate } from "./imminent_handoffs_pure";

export { calendarMinute, filterImminentHandoffs, handoffLondonClock, nearbyCalendarDates } from "./imminent_handoffs_pure";
export type { HandoffGear, ImminentHandoff, ImminentHandoffCandidate } from "./imminent_handoffs_pure";
export const HANDOFF_SCHEDULE_VERSION = 2;

function handoffCandidates(row: Doc<"reservations">, dates?: Set<string>): ImminentHandoffCandidate[] {
  const website = row.account_slug === "dbcinema_web";
  if (row.is_obsolete || (website && (row.booking_status === "returned" || row.booking_status === "cancelled"))) return [];
  const order = row.hygglo_order_id;
  const thread_id = website && order && !order.startsWith("dbcinema:") ? `dbcinema:${order}` : order ?? null;
  const base = {
    thread_id,
    account_slug: row.account_slug ?? null,
    renter_name: row.renter_name ?? "renter",
  };
  const legacyItems = (row.hygglo_items ?? []).map(item => item.name).slice(0, 2);
  const events = new Map<string, { event: ImminentHandoffCandidate; units: Map<string, number> }>();
  for (const period of websiteCalendarPeriods(row)) {
    const legs = [
      { kind: "pickup" as const, date: period.pickup_date ?? period.start_date, time: period.pickup_time },
      { kind: "return" as const, date: period.return_date ?? period.end_date, time: period.return_time },
    ];
    let periodUnits: Map<string, number> | undefined;
    for (const { kind, date, time } of legs) {
      if (!date || !time || dates && !dates.has(date)) continue;
      const key = `${kind}:${date}:${time}`;
      const group = events.get(key) ?? { event: { ...base, kind, date, time, items: legacyItems }, units: new Map() };
      if (website && period.site_item_windows) {
        periodUnits ??= websiteWindowUnits(period.site_item_windows, undefined, {
          pickupTime: period.pickup_time, returnTime: period.return_time,
        });
        for (const [id, qty] of periodUnits) group.units.set(id, (group.units.get(id) ?? 0) + qty);
      }
      events.set(key, group);
    }
  }
  if (!website) return [...events.values()].map(({ event }) => event);
  const names = new Map([...(row.resolved_items ?? []), ...(row.expanded_items ?? [])]
    .map(item => [String(item.item_id), item.item_name_canonical]));
  const photos = new Map((row.image_hints ?? []).map(hint => [hint.item_name, hint.image_url]));
  return [...events.values()].map(({ event, units }) => {
    if (!units.size) return event;
    const gear = [...units].map(([id, qty]) => {
      const name = names.get(id) ?? "Unlabelled equipment";
      return { name, qty, image_url: photos.get(name) ?? null };
    });
    return { ...event, items: gear.map(item => item.qty > 1 ? `${item.name} ×${item.qty}` : item.name), gear };
  });
}

/** Both the cached and live rail are projected from the same reservation data. */
export async function loadImminentHandoffCandidates(ctx: QueryCtx, dates?: Set<string>, accountSlug?: string) {
  const statuses = ["confirmed", "ongoing"];
  const groups = await Promise.all(statuses.map(status => accountSlug
    ? ctx.db.query("reservations").withIndex("by_account_status", q => q.eq("account_slug", accountSlug).eq("status", status)).collect()
    : ctx.db.query("reservations").withIndex("by_status", q => q.eq("status", status)).collect()));
  return groups.flatMap(rows => rows.flatMap(row => handoffCandidates(row, dates)));
}

export const HANDOFF_SNAPSHOT_MAX_AGE_MS = 45 * 60_000;

/** Shared cache/fallback policy for legacy and deadline-bounded readers. */
export async function loadHandoffCandidateSnapshot(
  ctx: QueryCtx,
  nowDate: string,
  nowMs: number,
  accountSlug?: string,
  windowMin = 60,
): Promise<{ candidates: ImminentHandoffCandidate[]; cacheExpiresAt: number | null }> {
  const nearby = windowMin <= 1440 ? nearbyCalendarDates(nowDate) : undefined;
  if (nearby) {
    const row = await ctx.db.query("mv_widgets").withIndex("by_key", (q) => q.eq("key", "handoffs")).first();
    const payload = row?.payload as { version?: number; date?: string; candidates?: ImminentHandoffCandidate[] } | null | undefined;
    if (row && Number.isFinite(row.generatedAt) && nowMs - row.generatedAt <= HANDOFF_SNAPSHOT_MAX_AGE_MS &&
        payload?.version === HANDOFF_SCHEDULE_VERSION && payload.date === nowDate && Array.isArray(payload.candidates)) {
      // The old reader expires only once age is strictly greater than maxAge.
      return { candidates: payload.candidates, cacheExpiresAt: row.generatedAt + HANDOFF_SNAPSHOT_MAX_AGE_MS + 1 };
    }
  }
  return { candidates: await loadImminentHandoffCandidates(ctx, nearby, accountSlug), cacheExpiresAt: null };
}

/**
 * Earliest instant at which this window's membership could change, capped at
 * 15 minutes. A clock discontinuity or London date rollover is itself a
 * boundary. We compare candidate membership by index, without returning any
 * candidate that is outside the visible window.
 */
export function nextHandoffWindowBoundary(
  candidates: ImminentHandoffCandidate[],
  nowMs: number,
  accountSlug?: string,
): number {
  const cap = nowMs + 15 * 60_000;
  const initial = handoffLondonClock(nowMs);
  const initialMinute = calendarMinute(initial.date, initial.time);
  if (initialMinute === null) return Math.min(cap, nowMs + 60_000);

  const candidateMinutes = candidates.map((candidate) =>
    accountSlug && candidate.account_slug !== accountSlug
      ? null
      : calendarMinute(candidate.date, candidate.time),
  );
  const visible = candidateMinutes.map((minute) =>
    minute !== null && Math.abs(minute - initialMinute) <= 60,
  );
  let previousDate = initial.date;
  let previousMinute = initialMinute;
  for (let instant = Math.floor(nowMs / 60_000) * 60_000 + 60_000; instant <= cap; instant += 60_000) {
    const clock = handoffLondonClock(instant);
    const minute = calendarMinute(clock.date, clock.time);
    if (minute === null || clock.date !== previousDate || minute !== previousMinute + 1) return instant;
    if (candidateMinutes.some((candidateMinute, index) =>
      (candidateMinute !== null && Math.abs(candidateMinute - minute) <= 60) !== visible[index],
    )) return instant;
    previousDate = clock.date;
    previousMinute = minute;
  }
  return cap;
}
