/**
 * Europe/London clock for owner-dashboard rollups. Copied from
 * src/lib/quiet-hours.ts because the Convex runtime cannot import src/.
 */
import type { MutationCtx } from "../_generated/server";
export function londonMinutesSinceMidnight(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    hour12: false,
  }).formatToParts(now);
  let hh = Number(parts.find((p) => p.type === "hour")?.value);
  const mm = Number(parts.find((p) => p.type === "minute")?.value);
  if (hh === 24) hh = 0;
  return hh * 60 + mm;
}

/** 00:00 inclusive through 07:00 exclusive, Europe/London. */
export function isLondonNight(now: Date, startMin = 0, endMin = 420): boolean {
  const mins = londonMinutesSinceMidnight(now);
  return mins >= startMin && mins < endMin;
}

function londonParts(now: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    hour12: false,
  }).formatToParts(now);
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  let hour = num("hour");
  if (hour === 24) hour = 0;
  return { year: num("year"), month: num("month"), day: num("day"), hour, minute: num("minute") };
}

function utcOfLondonLocal(year: number, month: number, day: number, hour: number, minute: number): number {
  const start = Date.UTC(year, month - 1, day, hour - 2, minute);
  for (let step = 0; step <= 180; step++) {
    const t = start + step * 60_000;
    const parts = londonParts(new Date(t));
    if (parts.year === year && parts.month === month && parts.day === day && parts.hour === hour && parts.minute === minute) return t;
  }
  throw new Error("London local time not found");
}

/** One 07:00 Europe/London catch-up for a quiet owner cron. A later night tick joins it. */
export async function scheduleLondonCatchUp(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  key: string,
  start: (at: number) => Promise<unknown>,
): Promise<{ coalesced: boolean; at: number }> {
  const now = Date.now();
  const at = nextLondonMorning(new Date(now));
  const row = await ctx.db.query("cron_watermarks").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (row && row.at > now) return { coalesced: true, at: row.at };
  if (row) await ctx.db.patch(row._id, { at });
  else await ctx.db.insert("cron_watermarks", { key, at });
  await start(at);
  return { coalesced: false, at };
}

/** Epoch ms of the upcoming 07:00 Europe/London, or the following one once 07:00 has passed. */
export function nextLondonMorning(now: Date): number {
  const parts = londonParts(now);
  const mins = parts.hour * 60 + parts.minute;
  if (mins < 420) return utcOfLondonLocal(parts.year, parts.month, parts.day, 7, 0);
  const noon = utcOfLondonLocal(parts.year, parts.month, parts.day, 12, 0);
  const next = londonParts(new Date(noon + 20 * 60 * 60 * 1000));
  return utcOfLondonLocal(next.year, next.month, next.day, 7, 0);
}
