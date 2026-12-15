import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { patchInvoice } from "./invoice_stats";

/** A provider may revise an invoice after it was archived. Limit refreshes to once per day. */
export async function refreshInvoiceIfPayoutChanged(ctx: MutationCtx, invoice: Doc<"invoice_archive">, reportedPence: number, now: number) {
  if (!["ready", "review"].includes(invoice.status) || !Number.isSafeInteger(reportedPence) ||
      !Number.isSafeInteger(invoice.amounts?.payout) || reportedPence === invoice.amounts?.payout ||
      (invoice.provider_refresh_after ?? 0) > now) return false;
  await patchInvoice(ctx, invoice._id, { status: "queued", attempts: 0, next_retry: 0,
    provider_refresh_after: now + 24 * 60 * 60 * 1000, updated_at: now });
  await ctx.scheduler.runAfter(0, internal.invoice_sync.drain, {});
  return true;
}
