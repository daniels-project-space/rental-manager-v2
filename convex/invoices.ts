import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";
import {
  requireOwner,
  query,
  mutation,
  internalQuery,
  internalMutation,
} from "./owner_functions";
import { internal } from "./_generated/api";
import { patchInvoice, readInvoiceGroups, recordInvoiceStats } from "./lib/invoice_stats";
import { invoiceRentalNetPence } from "./lib/finance/invoices";
import { refreshInvoiceIfPayoutChanged } from "./lib/invoice_refresh";
import { patchRevenueReservation } from "./lib/reservation_revenue";
import { applyReservationEarningsChanges, getEarningsContribution } from "./mv/earnings_by_period";
import { providerReturnCompleted } from "../src/lib/provider-return-evidence";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";

const amountsValidator = v.object({
  revenue: v.optional(v.number()), lender_fee: v.optional(v.number()),
  renter_fee: v.optional(v.number()), payout: v.optional(v.number()),
  compensation: v.optional(v.number()), currency: v.string(),
});

async function reconcileInvoiceRental(ctx: MutationCtx, row: Doc<"invoice_archive">, amounts: NonNullable<Doc<"invoice_archive">["amounts"]>, verified: boolean, providerCancelled = false, observedAt?: number, providerReturned = false, providerNetPence?: number) {
  const rentalPence = verified ? invoiceRentalNetPence({ status: "ready", amounts }) : undefined;
  if (verified && rentalPence === undefined) throw Error("Invoice did not reconcile");
  const rows = await ctx.db.query("reservations")
    .withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", row.source_id)).collect();
  const changes = [];
  for (const reservation of rows) {
    if (reservation.account_slug !== row.account_slug || reservation.account_slug === "dbcinema_web") continue;
    let patch: Partial<Doc<"reservations">>;
    if (reservation.status === "cancelled") {
      const date = row.date.slice(0, 10);
      const valid = rentalPence !== undefined && rentalPence > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date);
      const existing = reservation.hygglo_cancellation_revenue;
      if (valid && providerCancelled) {
        if (existing?.invoiceId === row._id && existing.amountPence === rentalPence && existing.date === date && reservation.cancellation_revenue_date === date) continue;
        patch = { hygglo_cancellation_revenue: { invoiceId: row._id, amountPence: rentalPence!, date }, cancellation_revenue_date: date,
          ...(observedAt !== undefined && { provider_state_observed_at: observedAt }) };
      } else {
        if (valid && existing?.invoiceId === row._id && existing.amountPence === rentalPence && existing.date === date) continue;
        if (existing?.invoiceId !== row._id) continue;
        patch = { hygglo_cancellation_revenue: undefined, cancellation_revenue_date: undefined };
      }
    } else {
      const unexplained = providerNetPence !== undefined && providerNetPence !== amounts.payout;
      if (!verified || !providerReturned || rentalPence === undefined || ((amounts.compensation ?? 0) <= 0 && !unexplained) || reservation.is_obsolete ||
          !["confirmed", "completed"].includes(reservation.status)) continue;
      const net = rentalPence / 100;
      if (reservation.net_to_owner_gbp === net && !!reservation.hygglo_income_review === unexplained) continue;
      patch = { net_to_owner_gbp: net, hygglo_income_review: unexplained ? true : undefined,
        ...(providerNetPence !== undefined && { hygglo_reported_income_gbp: providerNetPence / 100 }) };
    }
    const previousNet = reservation.net_to_owner_gbp;
    const before = getEarningsContribution(reservation);
    const after = getEarningsContribution({ ...reservation, ...patch });
    await patchRevenueReservation(ctx, reservation._id, patch);
    await ctx.db.insert("audit_log", {
      table_name: "reservations", actor: "invoice_reconciliation", op: "update", count: 1,
      source_file: "invoices.reconcileInvoiceRental",
      note: `Order ${row.source_id} invoice ${row._id} reconciled; previous rental earnings ${previousNet ?? "unknown"} GBP`,
      ts: Date.now(),
    });
    changes.push({ before, after });
  }
  if (changes.length) {
    await applyReservationEarningsChanges(ctx, changes);
    await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, row.account_slug ? { accounts: [row.account_slug] } : {});
  }
}
export const list = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    await requireOwner(ctx, true);
    const result = await ctx.db
      .query("invoice_archive")
      .withIndex("by_date")
      .order("desc")
      .paginate(args.paginationOpts);
    return {
      ...result,
      page: await Promise.all(
        result.page.map(async (row) => ({
          ...row,
          pdfUrl: row.pdf_id ? await ctx.storage.getUrl(row.pdf_id) : null,
          textUrl: row.text_id ? await ctx.storage.getUrl(row.text_id) : null,
        })),
      ),
    };
  },
});
export const stats = query({
  args: {},
  handler: async (ctx) => {
    await requireOwner(ctx, true);
    const cachedGroups = await readInvoiceGroups(ctx);
    const rows = cachedGroups ? [] : await ctx.db.query("invoice_archive").collect();
    const groups: Record<
      string,
      {
        count: number;
        ready: number;
        review: number;
        failed: number;
        queued: number;
        revenue: number;
        lenderFee: number;
        renterFee: number;
        payout: number;
        revenueKnown: number;
        lenderKnown: number;
        renterKnown: number;
        payoutKnown: number;
      }
    > = cachedGroups ?? {};
    for (const r of rows) {
      const key = r.account_slug;
      const g = (groups[key] ??= {
        count: 0,
        ready: 0,
        review: 0,
        failed: 0,
        queued: 0,
        revenue: 0,
        lenderFee: 0,
        renterFee: 0,
        payout: 0,
        revenueKnown: 0,
        lenderKnown: 0,
        renterKnown: 0,
        payoutKnown: 0,
      });
      g.count++;
      if (r.status === "ready") g.ready++;
      else if (r.status === "review") g.review++;
      else if (r.status === "failed") g.failed++;
      else g.queued++;
      if (r.status !== "ready" || !r.pdf_id || r.amounts?.currency !== "GBP")
        continue;
      for (const [field, total, known] of [
        ["revenue", "revenue", "revenueKnown"],
        ["lender_fee", "lenderFee", "lenderKnown"],
        ["renter_fee", "renterFee", "renterKnown"],
        ["payout", "payout", "payoutKnown"],
      ] as const) {
        const value = r.amounts?.[field];
        if (value !== undefined) {
          g[total] += value;
          g[known]++;
        }
      }
    }
    return {
      groups,
      logs: await ctx.db
        .query("invoice_sync_log")
        .withIndex("by_created")
        .order("desc")
        .take(30),
    };
  },
});
export const retry = mutation({
  args: { id: v.id("invoice_archive") },
  handler: async (ctx, { id }) => {
    await requireOwner(ctx, true);
    const row = await ctx.db.get(id);
    if (!row) throw Error("Invoice missing");
    if (row.status === "downloading" && row.lease_until > Date.now())
      throw Error("Download in progress");
    await patchInvoice(ctx, id, {
      status: "queued",
      attempts: 0,
      next_retry: 0,
      error: undefined,
      updated_at: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.invoice_sync.drain, {});
  },
});
export const accounts = internalQuery({
  args: {},
  handler: async (ctx) =>
    (await ctx.db.query("accounts").collect()).map((a) => a.slug),
});
export const ingest = internalMutation({
  args: {
    account: v.string(),
    rows: v.array(
      v.object({
        id: v.string(),
        title: v.string(),
        date: v.string(),
        price: v.string(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    let added = 0;
    for (const row of args.rows) {
      const found = await ctx.db
        .query("invoice_archive")
        .withIndex("by_source", (q) =>
          q.eq("account_slug", args.account).eq("source_id", row.id),
        )
        .unique();
      if (!found) {
        const id = await ctx.db.insert("invoice_archive", {
          account_slug: args.account,
          source_id: row.id,
          title: row.title,
          date: row.date,
          price_label: row.price,
          status: "queued",
          attempts: 0,
          lease_until: 0,
          next_retry: 0,
          created_at: Date.now(),
          updated_at: Date.now(),
        });
        const inserted = await ctx.db.get(id);
        if (!inserted) throw new Error("Inserted invoice missing");
        await recordInvoiceStats(ctx, inserted);
        added++;
      }
    }
    return added;
  },
});
export const log = internalMutation({
  args: { account: v.string(), message: v.string(), count: v.number() },
  handler: async (ctx, args) => {
    await ctx.db.insert("invoice_sync_log", {
      account_slug: args.account,
      message: args.message,
      count: args.count,
      created_at: Date.now(),
    });
  },
});
export const claim = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    // Expired leases are eligible again; status-indexed reads keep each drain bounded.
    for (const r of await ctx.db
      .query("invoice_archive")
      .withIndex("by_status_retry", (q) => q.eq("status", "downloading"))
      .take(20))
      if (r.lease_until < now)
        await patchInvoice(ctx, r._id, { status: "queued", next_retry: now });
    const rows = await ctx.db
      .query("invoice_archive")
      .withIndex("by_status_retry", (q) =>
        q.eq("status", "queued").lte("next_retry", now),
      )
      .take(3);
    for (const row of rows)
      await patchInvoice(ctx, row._id, {
        status: "downloading",
        attempts: row.attempts + 1,
        lease_until: now + 180000,
        updated_at: now,
      });
    return rows.map((row) => ({
      ...row,
      attempts: row.attempts + 1,
      lease_until: now + 180000,
    }));
  },
});
export const finish = internalMutation({
  args: {
    id: v.id("invoice_archive"),
    lease: v.number(),
    pdf: v.id("_storage"),
    text: v.id("_storage"),
    sha: v.string(),
    verified: v.boolean(),
    error: v.optional(v.string()),
    amounts: amountsValidator,
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (
      !row ||
      row.status !== "downloading" ||
      row.lease_until !== args.lease
    ) {
      await ctx.storage.delete(args.pdf);
      await ctx.storage.delete(args.text);
      return;
    }
    if ((row.pdf_id || row.text_id) && row.sha256 !== args.sha) {
      await ctx.db.insert("invoice_archive_revisions", { invoice_id: row._id, pdf_id: row.pdf_id, text_id: row.text_id,
        sha256: row.sha256, amounts: row.amounts, status: "superseded", saved_at: Date.now() });
    } else {
      if (row.pdf_id) await ctx.storage.delete(row.pdf_id);
      if (row.text_id) await ctx.storage.delete(row.text_id);
    }
    await patchInvoice(ctx, args.id, {
      status: args.verified ? "ready" : "review",
      pdf_id: args.pdf,
      text_id: args.text,
      sha256: args.sha,
      amounts: args.amounts,
      error: args.error,
      lease_until: 0,
      updated_at: Date.now(),
    });
    await reconcileInvoiceRental(ctx, row, args.amounts, args.verified);
    if (args.verified) {
      const reservations = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", row.source_id)).collect();
      if ((args.amounts.compensation ?? 0) > 0 || reservations.some(r => r.account_slug === row.account_slug && r.status === "cancelled")) {
        await ctx.scheduler.runAfter(0, internal.invoice_sync.reparseArchivedInvoice, { id: row._id });
      }
    }
  },
});

/** Read the immutable archived text pointer for an explicitly targeted reparse. */
export const archivedInvoiceSource = internalQuery({
  args: { id: v.id("invoice_archive") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row?.text_id || !row.sha256) return null;
    if (row.status === "downloading") return { busy: true as const };
    const reservations = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", row.source_id)).collect();
    return { busy: false as const, textId: row.text_id, sha: row.sha256, account: row.account_slug, order: row.source_id, date: row.date,
      reservations: reservations.filter(r => r.account_slug === row.account_slug).map(r => ({
        id: r._id, status: r.status, step: r.order_step, obsolete: r.is_obsolete, lastPolledAt: r.last_polled_at, stateObservedAt: r.provider_state_observed_at,
      })) };
  },
});

/** Recover a known stale invoice without bypassing the normal bounded download queue. */
export const queueChangedProviderInvoice = internalMutation({
  args: { id: v.id("invoice_archive"), expectedSha: v.string(), reportedPence: v.number() },
  handler: async (ctx, args) => {
    const invoice = await ctx.db.get(args.id);
    if (!invoice || invoice.sha256 !== args.expectedSha) return { queued: false };
    const rows = await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", invoice.source_id)).collect();
    const linked = rows.filter(r => r.account_slug === invoice.account_slug && r.status === "completed");
    if (linked.length !== 1 || Math.round((linked[0].hygglo_reported_income_gbp ?? linked[0].net_to_owner_gbp ?? 0) * 100) !== args.reportedPence)
      return { queued: false };
    return { queued: await refreshInvoiceIfPayoutChanged(ctx, invoice, args.reportedPence, Date.now()) };
  },
});

/** Compare the archive identity again so a delayed reparse cannot overwrite a newer invoice. */
export const reconcileArchivedInvoice = internalMutation({
  args: { id: v.id("invoice_archive"), textId: v.id("_storage"), sha: v.string(), amounts: amountsValidator,
    expectedDate: v.string(), payoutDate: v.string(),
    providerSteps: v.array(v.object({ key: v.string(), active: v.boolean(), completed: v.boolean(), failure: v.boolean() })),
    observedAt: v.number(), providerNetPence: v.number(), providerRentalPence: v.optional(v.number()),
    reservations: v.array(v.object({ id: v.id("reservations"), status: v.string(), step: v.optional(v.string()), obsolete: v.optional(v.boolean()), lastPolledAt: v.optional(v.number()), stateObservedAt: v.optional(v.number()) })) },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row || row.status === "downloading" || row.text_id !== args.textId || row.sha256 !== args.sha || row.date !== args.expectedDate) {
      return { applied: false };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(args.payoutDate)) return { applied: false };
    if (invoiceRentalNetPence({ status: "ready", amounts: args.amounts }) === undefined) {
      throw Error("Archived invoice did not reconcile");
    }
    if (!Number.isSafeInteger(args.providerNetPence)) return { applied: false };
    const linked = (await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q =>
      q.eq("hygglo_order_id", row.source_id)).collect()).filter(r => r.account_slug === row.account_slug);
    if (linked.length !== args.reservations.length || linked.some(r => !args.reservations.some(s => s.id === r._id))) return { applied: false };
    for (const snapshot of args.reservations) {
      const current = await ctx.db.get(snapshot.id);
      if (!current || current.status !== snapshot.status || current.order_step !== snapshot.step ||
          current.is_obsolete !== snapshot.obsolete || current.last_polled_at !== snapshot.lastPolledAt ||
          current.provider_state_observed_at !== snapshot.stateObservedAt ||
          (current.provider_state_observed_at !== undefined && current.provider_state_observed_at > args.observedAt) ||
          current.account_slug !== row.account_slug || current.hygglo_order_id !== row.source_id) return { applied: false };
    }
    const providerReturned = providerReturnCompleted({ steps: args.providerSteps });
    const providerCancelled = args.providerSteps.some(s => s.active && ["CANCELED", "DENIED", "VERIFICATION_FAILED"].includes(s.key));
    if (!providerReturned && !providerCancelled) return { applied: false };
    const payoutMatches = args.providerNetPence === args.amounts.payout;
    const rentalMatches = providerReturned && args.providerRentalPence === args.amounts.revenue &&
      typeof args.amounts.payout === "number" && args.providerNetPence >= args.amounts.payout;
    if (!payoutMatches && !rentalMatches) {
      for (const snapshot of args.reservations) {
        const reservation = await ctx.db.get(snapshot.id);
        if (!reservation || (reservation.hygglo_income_review && reservation.hygglo_reported_income_gbp === args.providerNetPence / 100)) continue;
        await patchRevenueReservation(ctx, reservation._id, { hygglo_income_review: true, hygglo_reported_income_gbp: args.providerNetPence / 100 });
        await ctx.db.insert("audit_log", { table_name: "reservations", actor: "invoice_reconciliation", op: "update", count: 1,
          source_file: "invoices.reconcileArchivedInvoice", note: `Order ${row.source_id} flagged because provider earnings do not reconcile to invoice ${row._id}`, ts: Date.now() });
      }
      return { applied: false, reason: "amount_mismatch" as const };
    }
    if (providerReturned) {
      for (const snapshot of args.reservations) {
        const reservation = await ctx.db.get(snapshot.id);
        if (!reservation || (reservation.status !== "cancelled" && !reservation.is_obsolete)) continue;
        const patch = { status: "completed", order_step: "REVIEWED" as const, is_obsolete: false,
          obsolete_reason: undefined, obsolete_at: undefined, hygglo_cancellation_revenue: undefined, cancellation_revenue_date: undefined,
          net_to_owner_gbp: invoiceRentalNetPence({ status: "ready", amounts: args.amounts })! / 100,
          hygglo_income_review: payoutMatches ? undefined : true, hygglo_reported_income_gbp: args.providerNetPence / 100,
          provider_state_observed_at: args.observedAt };
        const before = getEarningsContribution(reservation), after = getEarningsContribution({ ...reservation, ...patch });
        await patchRevenueReservation(ctx, reservation._id, patch, { skipCancellationRecheck: true });
        await ctx.db.insert("audit_log", { table_name: "reservations", actor: "invoice_reconciliation", op: "update", count: 1,
          source_file: "invoices.reconcileArchivedInvoice", note: `Order ${row.source_id} restored as returned using provider and invoice ${row._id}`, ts: Date.now() });
        await applyReservationEarningsChanges(ctx, [{ before, after }]);
        await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, row.account_slug ? { accounts: [row.account_slug] } : {});
      }
    }
    if (providerCancelled) {
      const step = args.providerSteps.find(s => s.active && ["CANCELED", "DENIED", "VERIFICATION_FAILED"].includes(s.key))!.key;
      for (const snapshot of args.reservations) {
        const reservation = await ctx.db.get(snapshot.id);
        if (!reservation || (reservation.status === "cancelled" && reservation.is_obsolete)) continue;
        const patch = { status: "cancelled", is_obsolete: true,
          ...(step !== "DENIED" && { order_step: step as "CANCELED" | "VERIFICATION_FAILED" }),
          obsolete_reason: step === "DENIED" ? "owner_denied" as const : step === "VERIFICATION_FAILED" ? "verification_failed" as const : "renter_cancelled" as const,
          provider_state_observed_at: args.observedAt };
        const before = getEarningsContribution(reservation), after = getEarningsContribution({ ...reservation, ...patch });
        await patchRevenueReservation(ctx, reservation._id, patch, { skipCancellationRecheck: true });
        await ctx.db.insert("audit_log", { table_name: "reservations", actor: "invoice_reconciliation", op: "update", count: 1,
          source_file: "invoices.reconcileArchivedInvoice", note: `Order ${row.source_id} marked cancelled using current provider status`, ts: Date.now() });
        await applyReservationEarningsChanges(ctx, [{ before, after }]);
        await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, row.account_slug ? { accounts: [row.account_slug] } : {});
      }
    }
    if (row.status !== "ready" || row.date !== args.payoutDate || JSON.stringify(row.amounts) !== JSON.stringify(args.amounts)) {
      await patchInvoice(ctx, row._id, { status: "ready", date: args.payoutDate, amounts: args.amounts, error: undefined, updated_at: Date.now() });
    }
    await reconcileInvoiceRental(ctx, { ...row, date: args.payoutDate }, args.amounts, true, providerCancelled, args.observedAt, providerReturned, args.providerNetPence);
    return { applied: true };
  },
});
export const fail = internalMutation({
  args: { id: v.id("invoice_archive"), lease: v.number(), message: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row || row.lease_until !== args.lease) return;
    const retryDelay = Math.min(3600000, 60000 * 2 ** row.attempts);
    await patchInvoice(ctx, args.id, {
      status: row.attempts >= 5 ? "failed" : "queued",
      error: args.message,
      next_retry: Date.now() + retryDelay,
      lease_until: 0,
      updated_at: Date.now(),
    });
    if (row.attempts < 5) {
      await ctx.scheduler.runAfter(retryDelay, internal.invoice_sync.drain, {});
    }
  },
});
