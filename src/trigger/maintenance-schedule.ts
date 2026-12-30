/**
 * Pure child-selection for the Trigger.dev maintenance dispatchers.
 *
 * Declarative schedules stay at four:
 *   poll-hygglo-inbox, six-hourly-maintenance, daily-maintenance, weekly-maintenance.
 * Child task ids and cadences match the previous standalone crons.
 */

export const SIX_HOURLY_MAINTENANCE_CRON = "0 */6 * * *";
export const DAILY_MAINTENANCE_CRON = "37 4 * * *";
export const WEEKLY_MAINTENANCE_CRON = "20 4 * * 0";

export const EXTRACT_BOOKING_TIMES_ID = "extract-booking-times";
export const RESOLVE_ITEMS_ID = "resolve-items";
export const CATALOG_SYNC_ID = "catalog-sync";
export const MODEL_AUTO_UPGRADE_ID = "model-auto-upgrade-scan";
export const CANONICALIZE_DENIALS_ID = "canonicalize-denials";
export const RESOLVE_ITEMS_NOTES_BACKFILL_ID = "resolve-items-notes-backfill";
export const DERIVE_LISTING_INFO_POOL_ID = "derive-listing-info-pool";
export const COMPETITOR_INTEL_SYNC_ID = "competitor-intel-sync";

/** extract-booking-times every 6h; resolve-items at 00:00 and 12:00 UTC. */
export function sixHourlyMaintenanceIds(at: Date): string[] {
  const ids = [EXTRACT_BOOKING_TIMES_ID];
  if (at.getUTCHours() % 12 === 0) ids.push(RESOLVE_ITEMS_ID);
  return ids;
}

/** catalog-sync daily; model-auto-upgrade-scan on the 1st of the month. */
export function dailyMaintenanceIds(at: Date): string[] {
  const ids = [CATALOG_SYNC_ID];
  if (at.getUTCDate() === 1) ids.push(MODEL_AUTO_UPGRADE_ID);
  return ids;
}

/** Sunday backstops that previously had their own weekly crons. */
export function weeklyMaintenanceIds(): string[] {
  return [
    CANONICALIZE_DENIALS_ID,
    RESOLVE_ITEMS_NOTES_BACKFILL_ID,
    DERIVE_LISTING_INFO_POOL_ID,
    COMPETITOR_INTEL_SYNC_ID,
  ];
}

export function maintenanceIdempotencyKey(taskId: string, at: Date): string {
  return `${taskId}:${at.toISOString()}`;
}
