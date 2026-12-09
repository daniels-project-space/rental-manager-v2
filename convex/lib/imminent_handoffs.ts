import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { websiteCalendarPeriods, websiteWindowUnits } from "./reservations/itemUnits";

type HandoffGear = { name: string; qty: number; image_url: string | null };
export const HANDOFF_SCHEDULE_VERSION = 2;

export type ImminentHandoffCandidate = {
  thread_id: string | null;
  account_slug: string | null;
  renter_name: string;
  items: string[];
  gear?: HandoffGear[];
  kind: "pickup" | "return";
  date: string;
  time: string;
};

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

export type ImminentHandoff = ImminentHandoffCandidate & {
  minutes_away: number;
};

function ymdDay(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(parsed) ? null : Math.floor(parsed / 86_400_000);
}

function hmMinutes(time: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
    ? hour * 60 + minute
    : null;
}

export function calendarMinute(date: string, time: string): number | null {
  const day = ymdDay(date);
  const minute = hmMinutes(time);
  return day === null || minute === null ? null : day * 1440 + minute;
}

export function nearbyCalendarDates(date: string): Set<string> {
  const day = ymdDay(date);
  if (day === null) return new Set([date]);
  return new Set([-1, 0, 1].map((offset) =>
    new Date((day + offset) * 86_400_000).toISOString().slice(0, 10),
  ));
}

/** Filter and sort date-aware handoffs, including windows crossing midnight. */
export function filterImminentHandoffs(
  candidates: ImminentHandoffCandidate[],
  nowDate: string,
  nowTime: string,
  windowMin = 60,
  accountSlug?: string,
): ImminentHandoff[] {
  const now = calendarMinute(nowDate, nowTime);
  if (now === null) return [];
  return candidates
    .flatMap((candidate) => {
      if (accountSlug && candidate.account_slug !== accountSlug) return [];
      const event = calendarMinute(candidate.date, candidate.time);
      if (event === null) return [];
      const minutes_away = event - now;
      return Math.abs(minutes_away) <= windowMin
        ? [{ ...candidate, minutes_away }]
        : [];
    })
    .sort((a, b) =>
      Math.abs(a.minutes_away) - Math.abs(b.minutes_away) ||
      a.minutes_away - b.minutes_away,
    );
}
