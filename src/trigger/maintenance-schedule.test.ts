import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CATALOG_SYNC_ID,
  COMPETITOR_INTEL_SYNC_ID,
  DAILY_MAINTENANCE_CRON,
  DERIVE_LISTING_INFO_POOL_ID,
  EXTRACT_BOOKING_TIMES_ID,
  MODEL_AUTO_UPGRADE_ID,
  RESOLVE_ITEMS_ID,
  SIX_HOURLY_MAINTENANCE_CRON,
  WEEKLY_MAINTENANCE_CRON,
  dailyMaintenanceIds,
  maintenanceIdempotencyKey,
  sixHourlyMaintenanceIds,
  weeklyMaintenanceIds,
} from "./maintenance-schedule";

const TRIGGER_DIR = join(process.cwd(), "src/trigger");

describe("maintenance schedule selection", () => {
  it("runs extract-booking-times every 6h and resolve-items every 12h", () => {
    expect(sixHourlyMaintenanceIds(new Date("2026-12-30T00:00:00.000Z"))).toEqual([
      EXTRACT_BOOKING_TIMES_ID,
      RESOLVE_ITEMS_ID,
    ]);
    expect(sixHourlyMaintenanceIds(new Date("2026-12-30T06:00:00.000Z"))).toEqual([
      EXTRACT_BOOKING_TIMES_ID,
    ]);
    expect(sixHourlyMaintenanceIds(new Date("2026-12-30T12:00:00.000Z"))).toEqual([
      EXTRACT_BOOKING_TIMES_ID,
      RESOLVE_ITEMS_ID,
    ]);
    expect(sixHourlyMaintenanceIds(new Date("2026-12-30T18:00:00.000Z"))).toEqual([
      EXTRACT_BOOKING_TIMES_ID,
    ]);
  });

  it("runs catalog-sync daily and the model scan on the 1st", () => {
    expect(dailyMaintenanceIds(new Date("2026-12-30T04:37:00.000Z"))).toEqual([
      CATALOG_SYNC_ID,
    ]);
    expect(dailyMaintenanceIds(new Date("2027-01-01T04:37:00.000Z"))).toEqual([
      CATALOG_SYNC_ID,
      MODEL_AUTO_UPGRADE_ID,
    ]);
  });

  it("enqueues every former weekly job", () => {
    expect(weeklyMaintenanceIds()).toEqual([
      "canonicalize-denials",
      "resolve-items-notes-backfill",
      DERIVE_LISTING_INFO_POOL_ID,
      COMPETITOR_INTEL_SYNC_ID,
    ]);
  });

  it("keys child runs to the dispatcher tick so retries do not double-fire", () => {
    const at = new Date("2026-12-30T00:00:00.000Z");
    expect(maintenanceIdempotencyKey(EXTRACT_BOOKING_TIMES_ID, at)).toBe(
      "extract-booking-times:2026-12-30T00:00:00.000Z",
    );
  });
});

describe("declarative Trigger schedules", () => {
  it("keeps at most four schedules.task definitions", () => {
    const files = readdirSync(TRIGGER_DIR).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    const hits: string[] = [];
    for (const name of files) {
      const source = readFileSync(join(TRIGGER_DIR, name), "utf8");
      const matches = source.match(/schedules\.task\(/g) ?? [];
      for (let i = 0; i < matches.length; i++) hits.push(name);
    }
    expect(hits.sort()).toEqual([
      "maintenance-dispatch.ts",
      "maintenance-dispatch.ts",
      "maintenance-dispatch.ts",
      "poll-hygglo.ts",
    ]);
  });

  it("keeps the previous cadence on the remaining dispatchers", () => {
    expect(SIX_HOURLY_MAINTENANCE_CRON).toBe("0 */6 * * *");
    expect(DAILY_MAINTENANCE_CRON).toBe("37 4 * * *");
    expect(WEEKLY_MAINTENANCE_CRON).toBe("20 4 * * 0");
    const poller = readFileSync(join(TRIGGER_DIR, "poll-hygglo.ts"), "utf8");
    expect(poller).toContain('export const HYGGLO_POLL_BACKUP_CRON = "7 */2 * * *"');
    expect(poller).toContain("cron: HYGGLO_POLL_BACKUP_CRON");
  });
});
