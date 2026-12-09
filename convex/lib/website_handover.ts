import type { Doc } from "../_generated/dataModel";
import { londonStockInstant, londonStockLabel } from "./confirmed_schedule";
import { websiteCalendarPeriods } from "./reservations/itemUnits";

type HandoverFields = Pick<Doc<"reservations">,
  "account_slug" | "site_item_windows" | "start_date" | "end_date" |
  "pickup_date" | "pickup_time" | "pickup_method" | "return_date" | "return_time" | "return_method"
>;

/** Match the calendar's recorded first pickup and final return. */
export function reservationOuterHandover(row: HandoverFields) {
  const saved = {
    pickup_date: row.pickup_date ?? row.start_date ?? null,
    pickup_time: row.pickup_time ?? null,
    return_date: row.return_date ?? row.end_date ?? null,
    return_time: row.return_time ?? null,
    pickup_method: row.pickup_method ?? null,
    return_method: row.return_method ?? null,
  };
  if (row.account_slug !== "dbcinema_web") return saved;
  if (row.site_item_windows === undefined) return { ...saved, website_handover_period_count: null };

  const periods = websiteCalendarPeriods(row);
  if (!periods.length) return { ...saved, pickup_time: null, return_time: null, website_handover_period_count: 0 };

  const pickupDate = periods.map(period => period.pickup_date!).sort()[0];
  const returnDate = periods.map(period => period.return_date!).sort().at(-1)!;
  const pickupTimes = periods.filter(period => period.pickup_date === pickupDate).map(period => period.pickup_time).sort();
  const returnTimes = periods.filter(period => period.return_date === returnDate).map(period => period.return_time).sort();
  return {
    ...saved,
    pickup_date: pickupDate,
    pickup_time: pickupTimes.every(Boolean) ? pickupTimes[0] ?? null : null,
    return_date: returnDate,
    return_time: returnTimes.every(Boolean) ? returnTimes.at(-1) ?? null : null,
    website_handover_period_count: periods.length,
  };
}

/** Compare recorded hire intervals outside the stock turnaround buffer. */
export function websiteHireWindows(row: HandoverFields) {
  if (!row.site_item_windows?.length) return [];
  try {
    return websiteCalendarPeriods(row).flatMap(period => {
      if (!period.pickup_date || !period.return_date || !period.pickup_time || !period.return_time) return [];
      const pickup = `${period.pickup_date}T${period.pickup_time}`;
      const returned = `${period.return_date}T${period.return_time}`;
      return (period.site_item_windows ?? []).flatMap(window => {
        let start = window.start;
        let end = window.end - (window.turnaroundBufferMinutes ?? 0) * 60_000;
        if (window.endExclusive !== true || window.stockWindowVersion !== 2) {
          start = londonStockInstant(pickup, "start");
          end = londonStockInstant(returned, "end");
          if (start !== londonStockInstant(pickup, "end") || end !== londonStockInstant(returned, "start") ||
            londonStockLabel(start) !== pickup || londonStockLabel(end) !== returned) return [];
        }
        return Number.isFinite(start) && Number.isFinite(end) && start < end ? [{ start, end }] : [];
      });
    });
  } catch {
    return [];
  }
}
