import type { MutationCtx, QueryCtx } from "../_generated/server";

type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;

/** One indexed watermark row plus the newest message. Quiet runs stop there. */
export async function messageGateRead(ctx: ReadCtx, key: string) {
  const mark = await ctx.db.query("cron_watermarks").withIndex("by_key", (q) => q.eq("key", key)).unique();
  const latest = await ctx.db.query("hygglo_messages").withIndex("by_creation_time").order("desc").first();
  const at = latest?._creationTime ?? 0;
  return { changed: !mark || at > mark.at, at };
}

/** A full batch may leave threads behind, so the newest message time stays unclaimed. */
export function watermarkForBatch(latest: number, batchSize: number, limit: number): number | null {
  return batchSize < limit ? latest : null;
}

export async function messageGateWrite(ctx: WriteCtx, key: string, at: number) {
  const mark = await ctx.db.query("cron_watermarks").withIndex("by_key", (q) => q.eq("key", key)).unique();
  if (mark) {
    if (mark.at !== at) await ctx.db.patch(mark._id, { at });
    return;
  }
  await ctx.db.insert("cron_watermarks", { key, at });
}
