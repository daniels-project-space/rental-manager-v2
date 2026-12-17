import { deleteStockInput, insertStockInput, patchStockInput } from "./lib/stock_input_writes";

import { patchRevenueReservation } from "./lib/reservation_revenue";
import { websiteCaseView } from "./lib/websiteCases";
import { mutation, query } from "./owner_functions";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { invoiceRentalNetPence } from "./lib/finance/invoices";
import { renterMaps, renterForReservation } from "./lib/renters";
import { ACCOUNT_SLUGS } from "./lib/reservations/accounts";

// Canonical case pipeline — MUST match InsuranceClaimsDrawer.PIPELINE.
const STAGES = [
  "case_opened",
  "in_for_repair",
  "quote_received",
  "payout_confirmation",
  "added_to_revenue",
] as const;
type Stage = (typeof STAGES)[number] | "denied" | "closed";

// Legacy rows stored progress in `status`; derive a stage for them.
function stageOf(c: { stage?: string; status?: string }): Stage {
  if (c.stage === "closed" || c.status === "closed") return "closed";
  if (c.stage === "denied" || c.status === "denied") return "denied";
  if (c.status === "settled" || c.status === "added_to_revenue") return "added_to_revenue";
  if (c.stage && (STAGES as readonly string[]).includes(c.stage)) return c.stage as Stage;
  return "case_opened";
}
const statusForStage = (s: Stage): string =>
  s === "closed" ? "closed" : s === "denied" ? "denied" : s === "added_to_revenue" ? "settled" : "open";

async function refreshClaimRevenue(ctx: MutationCtx, accountSlug?: string) {
  await ctx.scheduler.runAfter(0, internal.mv.lifetime_revenue.requestRefresh, accountSlug ? { accounts: [accountSlug] } : {});
  const hasAccount = !!accountSlug && (ACCOUNT_SLUGS as readonly string[]).includes(accountSlug);
  await ctx.scheduler.runAfter(0, internal.mv.stats_drawer.refresh, hasAccount
    ? { force: true, scope: "all_and_account", accountSlug }
    : { force: true, scope: "all" });
}

/** W22 Insurance/Case claims — list recent, optional account filter. */
export const list = query({
  args: { accountSlug: v.optional(v.string()) },
  handler: async (ctx, { accountSlug }) => {
    const rows = accountSlug
      ? await ctx.db.query("insurance_claims").withIndex("by_account", (q) => q.eq("account_slug", accountSlug)).order("desc").take(50)
      : await ctx.db.query("insurance_claims").withIndex("by_claim_date").order("desc").take(50);
    return rows.map((r) => ({
      id: r._id,
      ...websiteCaseView(r),
      accountSlug: r.account_slug,
      itemNameCanonical: r.item_name_canonical,
      renterName: r.renter_name ?? null,
      amountGbp: r.amount_gbp,
      claimDate: r.claim_date,
      description: r.description,
      status: r.status,
      stage: stageOf(r),
      payoutAmountGbp: r.payout_amount_gbp ?? null,
      creditedToMonth: r.credited_to_month ?? null,
      creditedAt: r.credited_at ?? null,
      revenueExcluded: r.revenue_excluded_at !== undefined,
      createdAt: r.created_at,
    }));
  },
});

/** Create a claim/case directly (manual). */
export const create = mutation({
  args: {
    account_slug: v.optional(v.string()),
    item_id: v.optional(v.id("items")),
    item_name_canonical: v.optional(v.string()),
    amount_gbp: v.number(),
    claim_date: v.string(),
    description: v.optional(v.string()),
    status: v.optional(v.string()),
    stage: v.optional(v.string()),
    credited_to_month: v.optional(v.string()),
    payout_amount_gbp: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    let accountId: Id<"accounts"> | undefined;
    if (args.account_slug) {
      const acc = await ctx.db.query("accounts").withIndex("by_slug", (q) => q.eq("slug", args.account_slug as string)).first();
      accountId = acc?._id;
    }
    const requestedStatus = args.status ?? "open";
    const stage = (args.stage as Stage) ?? (
      requestedStatus === "settled" ? "added_to_revenue" :
      requestedStatus === "denied" ? "denied" : "case_opened"
    );
    const isSettled = stage === "added_to_revenue";
    if (isSettled && (
      !args.credited_to_month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(args.credited_to_month) ||
      !Number.isFinite(args.payout_amount_gbp) || (args.payout_amount_gbp ?? 0) <= 0
    )) {
      throw Error("A settled claim needs a credited month and a positive payout amount");
    }
    const now = Date.now();
    const id = await insertStockInput(ctx, "insurance_claims", {
      account_slug: args.account_slug,
      account_id: accountId,
      item_id: args.item_id,
      item_name_canonical: args.item_name_canonical,
      amount_gbp: args.amount_gbp,
      claim_date: args.claim_date,
      description: args.description,
      status: statusForStage(stage),
      stage,
      ...(isSettled ? {
        credited_to_month: args.credited_to_month,
        payout_amount_gbp: args.payout_amount_gbp,
        credited_at: now,
      } : {}),
      created_at: now,
    });
    await ctx.db.insert("audit_log", {
      table_name: "insurance_claims",
      actor: "owner",
      op: "insert",
      count: 1,
      source_file: "insurance_claims.create",
      note: `Created ${statusForStage(stage)} claim ${id} for £${args.amount_gbp.toFixed(2)}${isSettled ? `; £${args.payout_amount_gbp!.toFixed(2)} credited to ${args.credited_to_month}` : ""}`,
      ts: now,
    });
    if (isSettled) await refreshClaimRevenue(ctx, args.account_slug);
    return { ok: true, id };
  },
});

/**
 * Open a CASE from a Return-Hub rental. Creates a stage-1 ("case_opened") claim
 * linked to the reservation, records the projected value, FLAGS (blacklists) the
 * renter, and marks the rental(s) out of the Return Hub via `case_open`.
 */
export const openCaseFromReservation = mutation({
  args: {
    reservationId: v.id("reservations"),
    memberIds: v.optional(v.array(v.id("reservations"))),
    projected_value_gbp: v.number(),
    description: v.optional(v.string()),
    // Accept raw strings: auto-detected return-hub item ids are resolved from
    // reservations and don't always exist in the `items` table. We resolve/skip
    // non-inventory ids below instead of letting a v.id("items") validator
    // silently reject the whole mutation.
    repair_item_ids: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { reservationId, memberIds, projected_value_gbp, description, repair_item_ids }) => {
    const res = await ctx.db.get(reservationId);
    if (!res) throw new Error("Reservation not found");
    if (res.account_slug === "dbcinema_web") throw Error("Open website cases through the individual return inspection.");
    // Keep only ids that actually resolve to an `items` doc; drop the rest so a
    // stray reservation-derived id can't poison the claim write.
    let repairItemIds: Id<"items">[] | undefined;
    if (repair_item_ids && repair_item_ids.length) {
      const normalizedId = ctx.db.normalizeId.bind(ctx.db);
      const resolved: Id<"items">[] = [];
      for (const raw of repair_item_ids) {
        // normalizeId returns null for strings that aren't a valid id for the
        // `items` table (wrong format or wrong table) — no throw.
        const id = normalizedId("items", raw);
        if (!id) continue;
        const doc = await ctx.db.get(id);
        if (doc) resolved.push(id);
      }
      repairItemIds = resolved.length ? resolved : undefined;
    }
    const itemName = (res.items ?? [])[0]?.item_name ?? null;
    const itemId = ((res.resolved_items ?? [])[0]?.item_id ?? (res.expanded_items ?? [])[0]?.item_id) as
      | Id<"items">
      | undefined;
    let accountId: Id<"accounts"> | undefined;
    if (res.account_slug) {
      const acc = await ctx.db.query("accounts").withIndex("by_slug", (q) => q.eq("slug", res.account_slug as string)).first();
      accountId = acc?._id;
    }
    const today = new Date().toISOString().slice(0, 10);
    const claimId = await insertStockInput(ctx, "insurance_claims", {
      account_slug: res.account_slug,
      account_id: accountId,
      item_id: itemId,
      item_name_canonical: itemName ?? undefined,
      renter_name: res.renter_name ?? undefined,
      reservation_id: reservationId,
      amount_gbp: projected_value_gbp,
      claim_date: today,
      description,
      status: "open",
      stage: "case_opened",
      opened_from: "return_hub",
      repair_item_ids: repairItemIds,
      created_at: Date.now(),
    });

    // Auto-flag (blacklist) the renter — a damage/loss case is the strongest
    // flagging consequence, and surfaces on their next request via the alert.
    const maps = await renterMaps(ctx);
    const renterDoc = await renterForReservation(ctx, res, maps);
    if (renterDoc) {
      const reason = `Case opened: ${itemName ?? "item"} (£${Math.round(projected_value_gbp)} projected)`;
      const log = [
        ...(renterDoc.note_log ?? []),
        { text: reason, at: Date.now(), source: "open-case" },
      ];
      await ctx.db.patch(renterDoc._id, {
        blacklisted: true,
        blacklist: true,
        blacklist_reason: reason,
        blacklisted_at: Date.now(),
        note_log: log,
      });
      await patchStockInput(ctx, claimId, { renter_id: renterDoc._id });
    }

    // Pull the rental(s) out of the Return Hub.
    const ids = Array.from(new Set([reservationId, ...(memberIds ?? [])]));
    for (const id of ids) {
      await patchRevenueReservation(ctx, id, { case_open: true, case_id: claimId });
    }

    // The Return Hub reads the mv_due_returns cache (refreshed hourly by the
    // cron). Without an immediate refresh the cased rental keeps showing in the
    // hub for up to an hour, so opening a case LOOKS like it did nothing. Refresh
    // now so the rental leaves the hub the moment the case is opened.
    await ctx.scheduler.runAfter(0, internal.mv.due_returns.refresh, {});

    return { ok: true, claimId, flaggedRenter: renterDoc?.display_name ?? null };
  },
});

/** Update claim fields. */
export const update = mutation({
  args: {
    id: v.id("insurance_claims"),
    amount_gbp: v.optional(v.number()),
    claim_date: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(v.string()),
    item_name_canonical: v.optional(v.string()),
    /** Replace which units the case holds out of stock (empty array = none). */
    repair_item_ids: v.optional(v.array(v.id("items"))),
  },
  handler: async (ctx, { id, ...fields }) => {
    const record = await ctx.db.get(id);
    if (!record) throw Error("Claim not found");
    if (fields.status === "closed" && record.site_case_id)
      throw Error("Resolve website return cases at their source rental");
    if (fields.status === "closed" && (record.stage === "added_to_revenue" || record.status === "settled" || record.credited_at !== undefined))
      throw Error("Credited cases retain their financial settlement history");
    const auditClose = fields.status === "closed" && (record.status !== "closed" || record.stage !== "closed");
    const patch: Record<string, unknown> = {};
    for (const k of ["amount_gbp", "claim_date", "description", "status", "item_name_canonical", "repair_item_ids"] as const) {
      if (fields[k] !== undefined) patch[k] = fields[k];
    }
    if (fields.status === "closed") {
      // Neutral close: retain the estimate and evidence, release repair stock,
      // and create no payout, revenue credit or rental financial settlement.
      patch.stage = "closed";
      patch.repair_item_ids = [];
    }
    await patchStockInput(ctx, id, patch);
    if (auditClose)
      await ctx.db.insert("audit_log", {table_name:"insurance_claims",actor:"owner",op:"update",count:1,
        source_file:"insurance_claims.update",note:`Closed case ${id} without recording money; original claim amount and payout history retained; repair holds released.`,ts:Date.now()});
    return { ok: true };
  },
});

export const advanceStage = mutation({
  args: { id: v.id("insurance_claims") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row) return;
    const cur = stageOf(row);
    if (cur === "denied" || cur === "added_to_revenue" || cur === "closed") return;
    const idx = STAGES.indexOf(cur as (typeof STAGES)[number]);
    const next = STAGES[Math.min(STAGES.length - 1, idx + 1)];
    await patchStockInput(ctx, id, { stage: next, status: statusForStage(next) });
  },
});

export const revertStage = mutation({
  args: { id: v.id("insurance_claims") },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (!row) return;
    const cur = stageOf(row);
    if (cur === "denied" || cur === "closed") {
      await patchStockInput(ctx, id, { stage: "case_opened", status: "open" });
      return;
    }
    const idx = Math.max(0, STAGES.indexOf(cur as (typeof STAGES)[number]));
    const prev = STAGES[Math.max(0, idx - 1)];
    await patchStockInput(ctx, id, { stage: prev, status: statusForStage(prev) });
  },
});

export const markDenied = mutation({
  args: { id: v.id("insurance_claims") },
  handler: async (ctx, { id }) => {
    await patchStockInput(ctx, id, { stage: "denied", status: "denied" });
  },
});

export const creditToRevenue = mutation({
  args: { id: v.id("insurance_claims"), credited_to_month: v.string(), payout_amount_gbp: v.number() },
  handler: async (ctx, { id, credited_to_month, payout_amount_gbp }) => {
    const row = await ctx.db.get(id);
    if (!row) throw Error("Claim not found");
    if (row.revenue_excluded_at !== undefined) throw Error("This claim is excluded from revenue by the owner");
    if (row.duplicate_rental_invoice_id) throw Error("This entry duplicates rental proceeds already counted from its invoice");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(credited_to_month)) throw Error("Credited month must be YYYY-MM");
    if (!Number.isFinite(payout_amount_gbp) || payout_amount_gbp <= 0) throw Error("Payout must be greater than zero");
    const now = Date.now();
    await patchStockInput(ctx, id, {
      stage: "added_to_revenue",
      status: "settled",
      credited_to_month,
      payout_amount_gbp,
      credited_at: now,
    });
    await ctx.db.insert("audit_log", {
      table_name: "insurance_claims",
      actor: "owner",
      op: "update",
      count: 1,
      source_file: "insurance_claims.creditToRevenue",
      note: `Credited claim ${id}: £${payout_amount_gbp.toFixed(2)} to ${credited_to_month}`,
      ts: now,
    });
    await refreshClaimRevenue(ctx, row.account_slug);
  },
});

/** Apply an owner-confirmed invoice split while retaining both original claim records. */
export const reconcileInvoiceClaimSplit = internalMutation({
  args: {
    invoiceId: v.id("invoice_archive"), compensationClaimId: v.id("insurance_claims"),
    duplicateClaimId: v.id("insurance_claims"), month: v.string(),
    expectedCompensationPence: v.number(), expectedDuplicatePence: v.number(),
  },
  handler: async (ctx, args) => {
    if (args.compensationClaimId === args.duplicateClaimId) throw Error("Claims must be distinct");
    const [invoice, compensation, duplicate] = await Promise.all([
      ctx.db.get(args.invoiceId), ctx.db.get(args.compensationClaimId), ctx.db.get(args.duplicateClaimId),
    ]);
    if (!invoice || !compensation || !duplicate) throw Error("Invoice or claim missing");
    if (compensation.revenue_excluded_at !== undefined || duplicate.revenue_excluded_at !== undefined)
      throw Error("An excluded claim cannot be credited to revenue");
    const rentalPence = invoiceRentalNetPence(invoice);
    const compensationPence = invoice.amounts?.compensation;
    if (rentalPence === undefined || !Number.isSafeInteger(compensationPence) || !compensationPence ||
        Math.abs(args.expectedCompensationPence - compensationPence) > 50 ||
        Math.abs(args.expectedDuplicatePence - rentalPence) > 50) throw Error("Invoice does not match the confirmed claim split");
    if (compensation.credited_to_month !== args.month || duplicate.credited_to_month !== args.month ||
        Math.round((compensation.payout_amount_gbp ?? 0) * 100) !== args.expectedCompensationPence ||
        Math.round((duplicate.payout_amount_gbp ?? 0) * 100) !== args.expectedDuplicatePence ||
        compensation.status !== "settled" || duplicate.status !== "settled" || duplicate.duplicate_rental_invoice_id ||
        !compensation.item_name_canonical || compensation.item_name_canonical !== duplicate.item_name_canonical)
      throw Error("Claim records changed since confirmation");
    const linked = (await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q =>
      q.eq("hygglo_order_id", invoice.source_id)).collect()).filter(r => r.account_slug === invoice.account_slug);
    if (linked.length !== 1 || Math.round((linked[0].net_to_owner_gbp ?? 0) * 100) !== rentalPence)
      throw Error("Reconcile the invoice-backed rental first");
    const reservationId = linked[0]._id;
    if ((compensation.reservation_id && compensation.reservation_id !== reservationId) ||
        (duplicate.reservation_id && duplicate.reservation_id !== reservationId)) throw Error("Claim linked to another rental");
    const invoiceClaims = await ctx.db.query("insurance_claims").withIndex("by_invoice_compensation", q => q.eq("invoice_compensation_id", invoice._id)).take(2);
    if (invoiceClaims.some(c => c._id !== compensation._id) || invoiceClaims.length > 1) throw Error("Invoice already has a linked compensation claim");
    await patchStockInput(ctx, compensation._id, { payout_amount_gbp: compensationPence / 100, reservation_id: reservationId, invoice_compensation_id: invoice._id });
    await patchStockInput(ctx, duplicate._id, {
      status: "closed", stage: "closed", credited_to_month: undefined, reservation_id: reservationId,
      duplicate_rental_invoice_id: invoice._id,
      description: [duplicate.description, `Duplicate of rental proceeds on Hygglo invoice ${invoice.source_id}; original claim and payout retained.`].filter(Boolean).join("\n"),
    });
    await ctx.db.insert("audit_log", { table_name: "insurance_claims", actor: "owner", op: "update", count: 2,
      source_file: "insurance_claims.reconcileInvoiceClaimSplit", ts: Date.now(),
      note: `Owner confirmed invoice ${invoice.source_id}: claim ${compensation._id} £${(args.expectedCompensationPence / 100).toFixed(2)} → £${(compensationPence / 100).toFixed(2)}; claim ${duplicate._id} £${(args.expectedDuplicatePence / 100).toFixed(2)} removed from ${args.month} revenue as duplicate rental proceeds. Records retained.` });
    await refreshClaimRevenue(ctx, compensation.account_slug);
    if (duplicate.account_slug && duplicate.account_slug !== compensation.account_slug) await refreshClaimRevenue(ctx, duplicate.account_slug);
    return { applied: true };
  },
});

/** Record an explicitly reconciled invoice compensation once, linked to its rental. */
export const creditInvoiceCompensation = internalMutation({
  args: { invoiceId: v.id("invoice_archive"), payoutDate: v.string(), expectedPence: v.number() },
  handler: async (ctx, args) => {
    const invoice = await ctx.db.get(args.invoiceId);
    if (!invoice || invoice.date !== args.payoutDate || !/^\d{4}-\d{2}-\d{2}$/.test(args.payoutDate)) throw Error("Invoice date changed");
    const rentalPence = invoiceRentalNetPence(invoice);
    if (rentalPence === undefined || !Number.isSafeInteger(args.expectedPence) || args.expectedPence <= 0 ||
        invoice.amounts?.compensation !== args.expectedPence) throw Error("Invoice compensation does not reconcile");
    const existing = await ctx.db.query("insurance_claims").withIndex("by_invoice_compensation", q => q.eq("invoice_compensation_id", invoice._id)).take(2);
    if (existing.length === 1) {
      if (existing[0].credited_to_month !== args.payoutDate.slice(0, 7) ||
          Math.round((existing[0].payout_amount_gbp ?? 0) * 100) !== args.expectedPence)
        throw Error("Existing invoice compensation claim needs review");
      return { applied: false, id: existing[0]._id };
    }
    if (existing.length) throw Error("Invoice already has multiple linked claims");
    const linked = (await ctx.db.query("reservations").withIndex("by_hygglo_order_id", q => q.eq("hygglo_order_id", invoice.source_id)).collect())
      .filter(r => r.account_slug === invoice.account_slug);
    if (linked.length !== 1 || Math.round((linked[0].net_to_owner_gbp ?? 0) * 100) !== rentalPence ||
        linked[0].hygglo_income_review || Math.round((linked[0].hygglo_reported_income_gbp ?? 0) * 100) !== invoice.amounts?.payout)
      throw Error("Reconcile provider and invoice evidence first");
    const related = await ctx.db.query("insurance_claims").withIndex("by_reservation", q => q.eq("reservation_id", linked[0]._id)).take(51);
    if (related.length >= 51 || related.some(c => c.credited_to_month && Math.abs(Math.round((c.payout_amount_gbp ?? 0) * 100) - args.expectedPence) <= 50))
      throw Error("A related credited claim needs review before adding compensation");
    const now = Date.now();
    const id = await insertStockInput(ctx, "insurance_claims", {
      account_slug: invoice.account_slug, reservation_id: linked[0]._id, invoice_compensation_id: invoice._id,
      item_name_canonical: invoice.title, amount_gbp: args.expectedPence / 100, payout_amount_gbp: args.expectedPence / 100,
      claim_date: args.payoutDate, credited_to_month: args.payoutDate.slice(0, 7), credited_at: now,
      status: "settled", stage: "added_to_revenue", created_at: now,
      description: `Hygglo invoice ${invoice.source_id} compensation; date is Hygglo's reported payout date.`,
    });
    await ctx.db.insert("audit_log", { table_name: "insurance_claims", actor: "owner", op: "insert", count: 1,
      source_file: "insurance_claims.creditInvoiceCompensation", ts: now,
      note: `Recorded invoice ${invoice.source_id} compensation £${(args.expectedPence / 100).toFixed(2)} in ${args.payoutDate.slice(0, 7)}; linked claim ${id}.` });
    await refreshClaimRevenue(ctx, invoice.account_slug);
    return { applied: true, id };
  },
});

/** Preserve the original provider evidence while permanently excluding this claim from revenue. */
export const excludeInvoiceCompensation = internalMutation({
  args: { claimId: v.id("insurance_claims"), invoiceId: v.id("invoice_archive"), expectedPence: v.number() },
  handler: async (ctx, { claimId, invoiceId, expectedPence }) => {
    const [claim, invoice] = await Promise.all([ctx.db.get(claimId), ctx.db.get(invoiceId)]);
    if (!claim || !invoice || claim.invoice_compensation_id !== invoiceId ||
        !Number.isSafeInteger(expectedPence) || expectedPence <= 0 ||
        invoice.amounts?.compensation !== expectedPence || Math.round((claim.payout_amount_gbp ?? 0) * 100) !== expectedPence)
      throw Error("Claim and invoice no longer match the requested exclusion");
    if (claim.revenue_excluded_at !== undefined) return { applied: false };
    const now = Date.now();
    await patchStockInput(ctx, claimId, { revenue_excluded_at: now });
    await ctx.db.insert("audit_log", { table_name: "insurance_claims", actor: "owner", op: "update", count: 1,
      source_file: "insurance_claims.excludeInvoiceCompensation", ts: now,
      note: `Owner excluded invoice compensation claim ${claimId} (£${(expectedPence / 100).toFixed(2)}) from revenue; provider evidence and original credit retained.` });
    await refreshClaimRevenue(ctx, claim.account_slug);
    return { applied: true };
  },
});

export const remove = mutation({
  args: { id: v.id("insurance_claims") },
  handler: async (ctx, { id }) => {
    const record = await ctx.db.get(id);
    if (record?.revenue_excluded_at !== undefined) throw Error("Excluded compensation evidence must be retained");
    if (record?.site_case_id) throw Error("Website return cases are retained for audit. Resolve the source case instead of deleting it.");
    // Release any rentals this case pulled out of the Return Hub.
    const linked = (await ctx.db.query("reservations").collect()).filter( // check-patterns:ok — rare operator action; case_id has no index
      (r) => (r as { case_id?: string }).case_id === (id as string),
    );
    for (const r of linked) await patchRevenueReservation(ctx, r._id, { case_open: undefined, case_id: undefined });
    await deleteStockInput(ctx, id);
    // Same reason as openCaseFromReservation: refresh the Return Hub cache now so
    // the released rental reappears immediately instead of after the hourly cron.
    await ctx.scheduler.runAfter(0, internal.mv.due_returns.refresh, {});
    return { ok: true };
  },
});
