/**
 * Trigger.dev schedule consolidators.
 *
 * Each dispatcher only enqueues child tasks (`batch.trigger`) and returns.
 * Waiting on child completion would bill dispatcher compute for LLM/sync
 * work that already runs on the child tasks, with their own retries.
 */
import { schedules, batch, logger } from "@trigger.dev/sdk/v3";
import {
  DAILY_MAINTENANCE_CRON,
  SIX_HOURLY_MAINTENANCE_CRON,
  WEEKLY_MAINTENANCE_CRON,
  dailyMaintenanceIds,
  maintenanceIdempotencyKey,
  sixHourlyMaintenanceIds,
  weeklyMaintenanceIds,
} from "./maintenance-schedule";

async function enqueueMaintenance(
  dispatcher: string,
  taskIds: string[],
  at: Date,
): Promise<{ dispatcher: string; enqueued: string[]; batchId: string }> {
  const handle = await batch.trigger(
    taskIds.map((id) => ({
      id,
      payload: {},
      options: { idempotencyKey: maintenanceIdempotencyKey(id, at) },
    })),
  );
  logger.info("[maintenance] enqueued", {
    dispatcher,
    taskIds,
    batchId: handle.batchId,
    at: at.toISOString(),
  });
  return { dispatcher, enqueued: taskIds, batchId: handle.batchId };
}

function scheduledAt(payload: { timestamp?: Date | string } | undefined): Date {
  if (!payload?.timestamp) return new Date();
  return payload.timestamp instanceof Date
    ? payload.timestamp
    : new Date(payload.timestamp);
}

export const sixHourlyMaintenance = schedules.task({
  id: "six-hourly-maintenance",
  cron: SIX_HOURLY_MAINTENANCE_CRON,
  maxDuration: 30,
  retry: { maxAttempts: 2 },
  run: async (payload) => {
    const at = scheduledAt(payload);
    return enqueueMaintenance(
      "six-hourly-maintenance",
      sixHourlyMaintenanceIds(at),
      at,
    );
  },
});

export const dailyMaintenance = schedules.task({
  id: "daily-maintenance",
  cron: DAILY_MAINTENANCE_CRON,
  maxDuration: 30,
  retry: { maxAttempts: 2 },
  run: async (payload) => {
    const at = scheduledAt(payload);
    return enqueueMaintenance("daily-maintenance", dailyMaintenanceIds(at), at);
  },
});

export const weeklyMaintenance = schedules.task({
  id: "weekly-maintenance",
  cron: WEEKLY_MAINTENANCE_CRON,
  maxDuration: 30,
  retry: { maxAttempts: 2 },
  run: async (payload) => {
    const at = scheduledAt(payload);
    return enqueueMaintenance("weekly-maintenance", weeklyMaintenanceIds(), at);
  },
});
