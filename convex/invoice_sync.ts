"use node";
import { action, internalAction, requireOwner } from "./owner_functions";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import {
  getAccountCredentials,
  getHyggloAccessToken,
  hyggloAuthHeaders,
  HYGGLO_API_BASE,
} from "../src/hygglo-core/auth";
import { PDFParse } from "pdf-parse";
import { createHash } from "node:crypto";
import { invoiceAmounts } from "./lib/finance/invoices";
import { providerReturnCompleted } from "../src/lib/provider-return-evidence";
import { isLiveRentalDeployment } from "./lib/live_deployment";
async function auth(account: string) {
  return getHyggloAccessToken({
    ...(await getAccountCredentials(account)),
    accountSlug: account,
    country: "GB",
  });
}
export const discover = internalAction({
  args: {},
  handler: async (ctx) => {
    for (const account of await ctx.runQuery(internal.invoices.accounts, {})) {
      try {
        const token = await auth(account);
        const response = await fetch(
          HYGGLO_API_BASE + "/v4/my/orders/paid-out",
          {
            headers: hyggloAuthHeaders(token, "GB"),
            signal: AbortSignal.timeout(30000),
          },
        );
        if (!response.ok)
          throw Error(`Hygglo invoice list HTTP ${response.status}`);
        const rows: unknown = await response.json();
        if (!Array.isArray(rows)) throw Error("Unexpected invoice list format");
        let added = 0;
        for (let i = 0; i < rows.length; i += 100) {
          const batch = rows.slice(i, i + 100).map((r: any) => {
            if (!r.id) throw Error("Invoice source ID missing");
            return {
              id: String(r.id),
              title: Array.isArray(r.productNames)
                ? r.productNames.join(", ")
                : String(r.productNames ?? "Rental"),
              date: String(r.estimatedPayoutDate ?? ""),
              price: String(r.priceLabel ?? ""),
            };
          });
          added += await ctx.runMutation(internal.invoices.ingest, {
            account,
            rows: batch,
          });
        }
        await ctx.runMutation(internal.invoices.log, {
          account,
          message: `Discovered ${rows.length} invoices; ${added} new PDFs queued`,
          count: added,
        });
      } catch (error) {
        await ctx.runMutation(internal.invoices.log, {
          account,
          message:
            error instanceof Error &&
            /^Hygglo invoice list HTTP|^Unexpected|^Invoice source/.test(
              error.message,
            )
              ? error.message
              : "Invoice discovery failed: check account credentials/connectivity",
          count: 0,
        });
      }
    }
    await ctx.scheduler.runAfter(0, internal.invoice_sync.drain, {});
  },
});
export const syncNow = action({
  args: {},
  handler: async (ctx) => {
    await requireOwner(ctx, true);
    await ctx.scheduler.runAfter(0, internal.invoice_sync.discover, {});
    return { queued: true };
  },
});

/** Recheck a saved invoice and its current provider order without changing provider data. */
export const reparseArchivedInvoice = internalAction({
  args: { id: v.id("invoice_archive"), attempt: v.optional(v.number()) },
  handler: async (ctx, { id, attempt = 0 }): Promise<{ applied: boolean }> => {
    const retry = async () => {
      if (Number.isInteger(attempt) && attempt >= 0 && attempt < 2) {
        await ctx.scheduler.runAfter(30000 * 2 ** attempt, internal.invoice_sync.reparseArchivedInvoice, { id, attempt: attempt + 1 });
      }
      return { applied: false };
    };
    const source = await ctx.runQuery(internal.invoices.archivedInvoiceSource, { id });
    if (!source) return { applied: false };
    if (source.busy) return await retry();
    const blob = await ctx.storage.get(source.textId);
    if (!blob) return { applied: false };
    const parsed = invoiceAmounts(await blob.text());
    if (!parsed.verified) return { applied: false };
    let response: Response, paidOutResponse: Response;
    const observedAt = Date.now();
    try {
      const token = await auth(source.account);
      [response, paidOutResponse] = await Promise.all([
        fetch(`${HYGGLO_API_BASE}/v4/my/orders/${encodeURIComponent(source.order)}?timezone=Europe/London`, {
          headers: hyggloAuthHeaders(token, "GB"), signal: AbortSignal.timeout(30000),
        }),
        fetch(`${HYGGLO_API_BASE}/v4/my/orders/paid-out`, {
          headers: hyggloAuthHeaders(token, "GB"), signal: AbortSignal.timeout(30000),
        }),
      ]);
    } catch (error) {
      if (error instanceof Error && /\b(?:401|403)\b/.test(error.message)) return { applied: false };
      return await retry();
    }
    if (!response.ok) return response.status === 429 || response.status >= 500 ? await retry() : { applied: false };
    if (!paidOutResponse.ok) return paidOutResponse.status === 429 || paidOutResponse.status >= 500 ? await retry() : { applied: false };
    const paidOut: unknown = await paidOutResponse.json();
    if (!Array.isArray(paidOut)) return { applied: false };
    const payout = paidOut.find((entry: { id?: number | string } | null) => entry && String(entry.id) === source.order) as { estimatedPayoutDate?: string } | undefined;
    const payoutDate = typeof payout?.estimatedPayoutDate === "string" ? payout.estimatedPayoutDate.slice(0, 10) : undefined;
    if (!payoutDate || !/^\d{4}-\d{2}-\d{2}$/.test(payoutDate)) return { applied: false };
    const order: { id?: number | string; price?: { currency?: string; ownerEarnings?: number; breakdown?: { lenderEarnings?: { amount?: number }; orderPrice?: { amount?: number } } };
      steps?: Array<{ key?: string; active?: boolean; completed?: boolean; failure?: boolean }> } = await response.json();
    if (String(order.id) !== source.order || !Array.isArray(order.steps) || !order.steps.length) return { applied: false };
    const providerNet = order.price?.breakdown?.lenderEarnings?.amount ?? order.price?.ownerEarnings;
    const providerRental = order.price?.breakdown?.orderPrice?.amount;
    if (order.price?.currency !== "GBP" || typeof providerNet !== "number" || !Number.isFinite(providerNet)) return { applied: false };
    const providerNetPence = Math.round(providerNet * 100);
    const providerRentalPence = typeof providerRental === "number" && Number.isFinite(providerRental) ? Math.round(providerRental * 100) : undefined;
    const providerSteps = order.steps.filter(s => typeof s.key === "string").map(s => ({
      key: s.key!, active: s.active === true, completed: s.completed === true, failure: s.failure === true,
    }));
    if (!providerReturnCompleted({ steps: providerSteps }) &&
        !providerSteps.some(s => s.active && ["CANCELED", "DENIED", "VERIFICATION_FAILED"].includes(s.key))) return { applied: false };
    const result = await ctx.runMutation(internal.invoices.reconcileArchivedInvoice, {
      id, textId: source.textId, sha: source.sha, amounts: parsed.amounts, providerSteps, reservations: source.reservations, observedAt,
      expectedDate: source.date, payoutDate, providerNetPence, ...(providerRentalPence !== undefined && { providerRentalPence }),
    });
    return result.applied ? result : "reason" in result && result.reason === "amount_mismatch" ? { applied: false } : await retry();
  },
});
export const drain = internalAction({
  args: {},
  handler: async (ctx) => {
    if (!isLiveRentalDeployment()) return;
    const rows = await ctx.runMutation(internal.invoices.claim, {});
    const tokens = new Map<string, string>();
    for (const row of rows) {
      let pdfId: Awaited<ReturnType<typeof ctx.storage.store>> | undefined;
      let textId: typeof pdfId;
      try {
        let token = tokens.get(row.account_slug);
        if (!token) {
          token = await auth(row.account_slug);
          tokens.set(row.account_slug, token);
        }
        const url =
          HYGGLO_API_BASE +
          "/v4/orders/" +
          encodeURIComponent(row.source_id) +
          "/invoice-pdf?token=" +
          encodeURIComponent(token);
        const response = await fetch(url, {
          headers: hyggloAuthHeaders(token, "GB"),
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        });
        if (!response.ok) throw Error(`Invoice PDF HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (
          bytes.length > 15000000 ||
          Buffer.from(bytes.subarray(0, 5)).toString() !== "%PDF-"
        )
          throw Error("Invalid or oversized PDF");
        const sha = createHash("sha256").update(bytes).digest("hex");
        pdfId = await ctx.storage.store(
          new Blob([bytes], { type: "application/pdf" }),
        );
        let text = "";
        let parseError: string | undefined;
        try {
          const parser = new PDFParse({ data: bytes });
          try {
            text = (await parser.getText()).text;
          } finally {
            await parser.destroy();
          }
          if (!text.trim())
            parseError = "No extractable text; review original PDF";
        } catch {
          parseError =
            "Text extraction failed; original PDF retained for review";
        }
        textId = await ctx.storage.store(
          new Blob([text || parseError!], { type: "text/plain;charset=utf-8" }),
        );
        const parsed = invoiceAmounts(text);
        await ctx.runMutation(internal.invoices.finish, {
          id: row._id,
          lease: row.lease_until,
          pdf: pdfId,
          text: textId,
          sha,
          verified: parsed.verified,
          amounts: parsed.amounts,
          ...(parseError ? { error: parseError } : {}),
        });
        pdfId = undefined;
        textId = undefined;
      } catch (error) {
        if (pdfId) await ctx.storage.delete(pdfId);
        if (textId) await ctx.storage.delete(textId);
        const message =
          error instanceof Error &&
          /^Invoice PDF HTTP|^Invalid or oversized|^PDF contains/.test(
            error.message,
          )
            ? error.message
            : "PDF import or extraction failed; retry available";
        await ctx.runMutation(internal.invoices.fail, {
          id: row._id,
          lease: row.lease_until,
          message,
        });
      }
    }
    if (rows.length === 3)
      await ctx.scheduler.runAfter(10000, internal.invoice_sync.drain, {});
  },
});
