import type { MutationCtx } from "../_generated/server";

export async function preparedWebsiteDateTransfer(ctx: Pick<MutationCtx, "db">, bookingId: string) {
  return await ctx.db.query("dbcinema_shared_stock_claims")
    .withIndex("by_booking_operation_holds_stock", q => q.eq("booking_id", bookingId)
      .eq("operation", "dateStockTransfer").eq("holds_stock", true))
    .unique();
}
