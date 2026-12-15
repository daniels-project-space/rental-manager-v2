import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({
  authComponent: { safeGetAuthUser: vi.fn(async () => ({ _id: "owner" })) },
}));
vi.mock("../src/hygglo-core/auth", () => ({
  getAccountCredentials: vi.fn(async () => ({ email: "test", password: "test", clientSecret: "test" })),
  getHyggloAccessToken: vi.fn(async () => "test-token"), hyggloAuthHeaders: vi.fn(() => ({})), HYGGLO_API_BASE: "https://example.invalid",
}));
import { freeze, overview, saveEntry } from "./finance";
import { list, retry, ingest, claim, finish, fail, stats, archivedInvoiceSource, queueChangedProviderInvoice, reconcileArchivedInvoice } from "./invoices";
import { reparseArchivedInvoice } from "./invoice_sync";
import { creditInvoiceCompensation, creditToRevenue, excludeInvoiceCompensation, reconcileInvoiceClaimSplit, remove as removeClaim } from "./insurance_claims";
import { refreshInvoiceIfPayoutChanged } from "./lib/invoice_refresh";
import { isRealisedMonthRow } from "./lib/reservations/monthRevenue";
import { netOf, revenueDate } from "./lib/reservations/predicates";
import { backfill, verify, deactivate } from "./invoice_stats";
function database(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = structuredClone({
    owner_access: [{ auth_user_id: "owner" }],
    ...seed,
  });
  let counter = 0;
  const ctx: any = {
    auth: {
      getUserIdentity: async () => ({
        subject: "owner",
        issuer: "https://owner.convex.site",
      }),
    },
    storage: {
      delete: vi.fn(),
      getUrl: vi.fn(async (id) => `https://storage.example/${id}`),
    },
    scheduler: { runAfter: vi.fn() },
    db: {
      normalizeId: (table: string, id: string) => (tables[table] ?? []).some(row => row._id === id) ? id : null,
      query: (table: string) => {
        let rows = [...(tables[table] ?? [])];
        const chain: any = {
          withIndex: (_name: string, fn?: any) => {
            const q: any = {
              eq: (key: string, value: any) => {
                rows = rows.filter((r) => r[key] === value);
                return q;
              },
              gte: (key: string, value: any) => {
                rows = rows.filter((r) => r[key] >= value);
                return q;
              },
              lt: (key: string, value: any) => {
                rows = rows.filter((r) => r[key] < value);
                return q;
              },
              lte: (key: string, value: any) => {
                rows = rows.filter((r) => r[key] <= value);
                return q;
              },
            };
            fn?.(q);
            return chain;
          },
          order: (direction: string) => {
            if (direction === "desc") rows.reverse();
            return chain;
          },
          first: async () => rows[0] ?? null,
          collect: async () => rows,
          take: async (n: number) => rows.slice(0, n),
          unique: async () => rows[0] ?? null,
          paginate: async ({ cursor, numItems }: { cursor: string | null; numItems: number }) => {
            const offset = Number(cursor ?? 0);
            return { page: rows.slice(offset, offset + numItems), continueCursor: String(offset + numItems), isDone: offset + numItems >= rows.length };
          },
        };
        return chain;
      },
      get: async (id: string) =>
        Object.values(tables)
          .flat()
          .find((r) => r._id === id) ?? null,
      insert: async (table: string, value: any) => {
        const id = `${table}-${++counter}`;
        (tables[table] ??= []).push({
          ...value,
          _id: id,
          _creationTime: Date.now(),
        });
        return id;
      },
      patch: async (id: string, value: any) => {
        const row = Object.values(tables)
          .flat()
          .find((r) => r._id === id);
        if (!row) throw Error("Missing row");
        for (const [k, v] of Object.entries(value))
          if (v === undefined) delete row[k];
          else row[k] = v;
      },
    },
  };
  return { ctx, tables };
}
const invoke = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);
beforeEach(() => {
  vi.stubEnv("CONVEX_SITE_URL", "https://owner.convex.site");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function rental(id: string, net: number, extra: any = {}) {
  return {
    _id: id,
    status: "confirmed",
    start_date: "2026-10-01",
    end_date: "2026-10-02",
    net_to_owner_gbp: net,
    account_slug: "leo",
    ...extra,
  };
}
describe("real finance registrations", () => {
  it("includes website payment dates and verified cancellation proceeds in the correct finance month once", async () => {
    const seed = { reservations: [
      rental("website", 65, { account_slug: "dbcinema_web", status: "pending_review", booking_status: "pending_verification",
        start_date: "2026-12-03", end_date: "2026-12-04", revenue_date: "2026-11-16", site_rental_revenue: { complete: true } }),
      rental("review", 20, { account_slug: "dbcinema_web", status: "pending_review", booking_status: "pending_verification",
        start_date: undefined, end_date: undefined, revenue_date: "2026-11-20", site_stock_review: true, site_rental_revenue: { complete: true } }),
      rental("cancelled", 999, { status: "cancelled", is_obsolete: true, start_date: "2026-10-01", end_date: "2026-10-02",
        cancellation_revenue_date: "2026-11-03", hygglo_cancellation_revenue: { invoiceId: "invoice", date: "2026-11-03", amountPence: 1880 } }),
      rental("ordinary", 10, { start_date: "2026-11-01", end_date: "2026-11-02", pickup_date: "2026-11-01" }),
    ] };
    const { ctx } = database(seed);
    expect((await invoke(overview, ctx, { month: "2026-11" })).source).toBe(11380);
  });
  it("retains an owner-excluded invoice claim without allowing replay or recredit", async () => {
    const seed = { invoice_archive: [{ _id: "invoice", status: "ready", date: "2026-12-01", amounts: { currency: "GBP", revenue: 10000, lender_fee: 2000, compensation: 330000, payout: 338000 } }],
      insurance_claims: [{ _id: "claim", invoice_compensation_id: "invoice", account_slug: "leo", status: "settled",
        stage: "added_to_revenue", credited_to_month: "2026-12", payout_amount_gbp: 3300 }] };
    const { ctx, tables } = database(seed);
    const args = { claimId: "claim", invoiceId: "invoice", expectedPence: 330000 };
    await expect(invoke(excludeInvoiceCompensation, ctx, { ...args, expectedPence: 1 })).rejects.toThrow(/no longer match/);
    expect(await invoke(excludeInvoiceCompensation, ctx, args)).toEqual({ applied: true });
    expect(tables.insurance_claims[0]).toMatchObject({ payout_amount_gbp: 3300, credited_to_month: "2026-12", revenue_excluded_at: expect.any(Number) });
    expect(await invoke(excludeInvoiceCompensation, ctx, args)).toEqual({ applied: false });
    expect(await invoke(creditInvoiceCompensation, ctx, { invoiceId: "invoice", payoutDate: "2026-12-01", expectedPence: 330000 })).toEqual({ applied: false, id: "claim" });
    expect(tables.audit_log).toHaveLength(1);
    await expect(invoke(creditToRevenue, ctx, { id: "claim", credited_to_month: "2026-12", payout_amount_gbp: 3300 })).rejects.toThrow(/excluded/);
    await expect(invoke(removeClaim, ctx, { id: "claim" })).rejects.toThrow(/retained/);
    expect((await invoke(overview, ctx, { month: "2026-12" })).source).toBe(0);
  });
  it("corrects an owner-confirmed duplicate claim once and prevents it being recredited", async () => {
    const seed = {
      invoice_archive: [{ _id: "invoice", account_slug: "diogo", source_id: "4302532", status: "ready",
        amounts: { currency: "GBP", revenue: 39600, lender_fee: 7920, compensation: 97533, payout: 129213 } }],
      reservations: [rental("reservation", 316.8, { account_slug: "diogo", hygglo_order_id: "4302532", status: "completed" })],
      insurance_claims: [
        { _id: "comp", status: "settled", stage: "added_to_revenue", item_name_canonical: "Sony lens", credited_to_month: "2026-11", payout_amount_gbp: 975 },
        { _id: "dup", status: "settled", stage: "added_to_revenue", item_name_canonical: "Sony lens", credited_to_month: "2026-11", payout_amount_gbp: 317 },
      ],
    };
    const args = { invoiceId: "invoice", compensationClaimId: "comp", duplicateClaimId: "dup", month: "2026-11", expectedCompensationPence: 97500, expectedDuplicatePence: 31700 };
    const stale = database(seed);
    await expect(invoke(reconcileInvoiceClaimSplit, stale.ctx, { ...args, expectedDuplicatePence: 31800 })).rejects.toThrow();
    expect(stale.tables.insurance_claims).toEqual(seed.insurance_claims);
    const { ctx, tables } = database(seed);
    expect(await invoke(reconcileInvoiceClaimSplit, ctx, args)).toEqual({ applied: true });
    expect(tables.insurance_claims[0]).toMatchObject({ payout_amount_gbp: 975.33, reservation_id: "reservation", invoice_compensation_id: "invoice" });
    expect(tables.insurance_claims[1]).toMatchObject({ status: "closed", payout_amount_gbp: 317, duplicate_rental_invoice_id: "invoice", reservation_id: "reservation" });
    expect(tables.insurance_claims[1].credited_to_month).toBeUndefined();
    expect(tables.audit_log).toHaveLength(1);
    await expect(invoke(reconcileInvoiceClaimSplit, ctx, args)).rejects.toThrow();
    await expect(invoke(creditToRevenue, ctx, { id: "dup", credited_to_month: "2026-11", payout_amount_gbp: 317 })).rejects.toThrow(/duplicates rental proceeds/);
  });
  it("credits verified invoice compensation once and rejects a conflicting linked claim", async () => {
    const seed = {
      invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "4260480", status: "ready", date: "2026-11-05", title: "Drone",
        amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, compensation: 61677, payout: 73437 } }],
      reservations: [rental("reservation", 117.6, { account_slug: "leo", hygglo_order_id: "4260480", status: "completed", hygglo_reported_income_gbp: 734.37 })],
      insurance_claims: [],
    };
    const args = { invoiceId: "invoice", payoutDate: "2026-11-05", expectedPence: 61677 };
    const { ctx, tables } = database(seed);
    const first = await invoke(creditInvoiceCompensation, ctx, args);
    expect(first.applied).toBe(true);
    expect(tables.insurance_claims[0]).toMatchObject({ invoice_compensation_id: "invoice", reservation_id: "reservation", credited_to_month: "2026-11", payout_amount_gbp: 616.77 });
    expect(await invoke(creditInvoiceCompensation, ctx, args)).toEqual({ applied: false, id: first.id });
    expect(tables.insurance_claims).toHaveLength(1);
    tables.insurance_claims[0].payout_amount_gbp = 600;
    await expect(invoke(creditInvoiceCompensation, ctx, args)).rejects.toThrow(/needs review/);
    const conflicting = database({ ...seed, insurance_claims: [{ _id: "existing", reservation_id: "reservation", credited_to_month: "2026-11", payout_amount_gbp: 617 }] });
    await expect(invoke(creditInvoiceCompensation, conflicting.ctx, args)).rejects.toThrow(/related credited claim/);
    expect(conflicting.tables.insurance_claims).toHaveLength(1);
  });
  it("refreshes a changed provider payout at most once per day", async () => {
    const { ctx, tables } = database({ invoice_archive: [{ _id: "invoice", account_slug: "leo", status: "ready", attempts: 1, next_retry: 0,
      amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, payout: 11760 } }] });
    const row = tables.invoice_archive[0];
    expect(await refreshInvoiceIfPayoutChanged(ctx, row, 73437, 100000)).toBe(true);
    expect(row).toMatchObject({ status: "queued", provider_refresh_after: 86500000 });
    expect(await refreshInvoiceIfPayoutChanged(ctx, row, 73437, 100001)).toBe(false);
    row.status = "ready";
    expect(await refreshInvoiceIfPayoutChanged(ctx, row, 73437, 100002)).toBe(false);
    expect(await refreshInvoiceIfPayoutChanged(ctx, row, 11760, 86500001)).toBe(false);
    expect(await refreshInvoiceIfPayoutChanged(ctx, row, 73437, 86500001)).toBe(true);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(2);
  });
  it("only queues a targeted stale invoice when the saved provider amount and archive identity agree", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "4260480", status: "ready", sha256: "old-sha", attempts: 1, next_retry: 0,
        amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, payout: 11760 } }],
      reservations: [rental("reservation", 734.37, { account_slug: "leo", status: "completed", hygglo_order_id: "4260480" })],
    });
    expect(await invoke(queueChangedProviderInvoice, ctx, { id: "invoice", expectedSha: "wrong", reportedPence: 73437 })).toEqual({ queued: false });
    expect(await invoke(queueChangedProviderInvoice, ctx, { id: "invoice", expectedSha: "old-sha", reportedPence: 1 })).toEqual({ queued: false });
    expect(await invoke(queueChangedProviderInvoice, ctx, { id: "invoice", expectedSha: "old-sha", reportedPence: 73437 })).toEqual({ queued: true });
    expect(tables.invoice_archive[0].status).toBe("queued");
  });
  it("retains the old archived invoice when Hygglo changes its contents", async () => {
    const { ctx, tables } = database({ invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "4260480", status: "downloading", date: "2026-11-05", lease_until: 123,
      attempts: 1, pdf_id: "old-pdf", text_id: "old-text", sha256: "old-sha", amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, payout: 11760 } }] });
    await invoke(finish, ctx, { id: "invoice", lease: 123, pdf: "new-pdf", text: "new-text", sha: "new-sha", verified: true,
      amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, compensation: 61677, payout: 73437 } });
    expect(tables.invoice_archive_revisions).toMatchObject([{ invoice_id: "invoice", pdf_id: "old-pdf", text_id: "old-text", sha256: "old-sha", amounts: { payout: 11760 } }]);
    expect(ctx.storage.delete).not.toHaveBeenCalled();
    expect(tables.invoice_archive[0]).toMatchObject({ sha256: "new-sha", amounts: { compensation: 61677, payout: 73437 } });
  });
  it("blocks anonymous access before database access", async () => {
    vi.stubEnv("OWNER_AUTH_REQUIRED", "true");
    vi.stubEnv("CONVEX_SITE_URL", "https://owner.convex.site");
    for (const fn of [freeze, overview, saveEntry, list, retry])
      await expect(
        invoke(fn, { auth: { getUserIdentity: async () => null } }, {}),
      ).rejects.toThrow("OWNER_AUTH_REQUIRED");
  });
  it("keeps finance private when the global owner gate is disabled", async () => {
    vi.stubEnv("OWNER_AUTH_REQUIRED", "false");
    for (const fn of [freeze, overview, saveEntry, list, retry]) {
      await expect(
        invoke(fn, { auth: { getUserIdentity: async () => null } }, {}),
      ).rejects.toThrow("OWNER_AUTH_REQUIRED");
    }
  });
  it("uses canonical revenue plus claims and refreezes without double counting", async () => {
    vi.stubEnv("OWNER_AUTH_REQUIRED", "false");
    const { ctx, tables } = database({
      reservations: [
        rental("a", 1000),
        rental("b", 1000, { account_slug: "dbcinema" }),
        rental("c", 500, { status: "cancelled" }),
        rental("d", 20, {
          start_date: "2026-09-30",
          pickup_date: "2026-10-01",
        }),
      ],
      insurance_claims: [
        { credited_to_month: "2026-10", payout_amount_gbp: 80 },
      ],
      finance_entries: [
        {
          _id: "insurance",
          kind: "expense",
          month: "2026-09",
          recurring: true,
          amount: 10000,
          voided: false,
        },
      ],
    });
    await invoke(freeze, ctx, {
      month: "2026-10",
      danielBps: 5000,
      note: "Initial",
      expectedRevision: 0,
    });
    const first = tables.finance_snapshots[0];
    expect(first.source_revenue).toBe(210000);
    expect(first.profit).toBe(200000);
    await invoke(saveEntry, ctx, {
      kind: "withdrawal",
      month: "2026-10",
      person: "Leo",
      amountGbp: 1800,
      label: "Leo withdrawal",
      recurring: false,
      voided: false,
      reason: "Bank transfer",
    });
    await invoke(freeze, ctx, {
      month: "2026-10",
      danielBps: 5000,
      note: "Revised",
      expectedRevision: 1,
    });
    const data = await invoke(overview, ctx, { month: "2026-10" });
    expect(data.months).toHaveLength(1);
    expect(data.revisions).toHaveLength(2);
    expect(data.totals.Daniel.owed).toBe(80000);
    expect(data.totals.cash).toBe(20000);
    await expect(
      invoke(freeze, ctx, {
        month: "2026-10",
        danielBps: 5000,
        note: "Stale",
        expectedRevision: 1,
      }),
    ).rejects.toThrow("Snapshot changed");
  });
  it("keeps correction audit and excludes voided withdrawals", async () => {
    vi.stubEnv("OWNER_AUTH_REQUIRED", "false");
    const { ctx, tables } = database({
      finance_snapshots: [
        { month: "2026-10", revision: 1, daniel: 100000, leo: 100000 },
      ],
      finance_entries: [],
    });
    const args = {
      kind: "withdrawal",
      person: "Leo",
      month: "2026-10",
      amountGbp: 1800,
      label: "Transfer",
      recurring: false,
      voided: false,
      reason: "Added",
    };
    const id = await invoke(saveEntry, ctx, args);
    const row = tables.finance_entries[0];
    await expect(
      invoke(saveEntry, ctx, { ...args, id, expectedUpdatedAt: 0 }),
    ).rejects.toThrow("Entry changed");
    await invoke(saveEntry, ctx, {
      ...args,
      id,
      expectedUpdatedAt: row.updated_at,
      voided: true,
      reason: "Duplicate transfer",
    });
    expect(
      (await invoke(overview, ctx, { month: "2026-10" })).totals.Daniel.owed,
    ).toBe(0);
    expect(tables.finance_audit).toHaveLength(2);
    expect(tables.finance_audit[1].before.amount).toBe(180000);
  });
});
describe("invoice durability", () => {
  it("flags a provider and invoice mismatch without guessing the missing amount or retrying", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "12345", status: "ready", date: "2026-10-06", lease_until: 0,
        attempts: 1, text_id: "saved-text", sha256: "sha-original", pdf_id: "saved-pdf" }],
      reservations: [rental("reservation", 50, { _creationTime: 1, account_slug: "leo", status: "completed", hygglo_order_id: "12345", order_step: "REVIEWED" })],
    });
    ctx.storage.get = async () => new Blob(["Hygglo Ltd\nOrder value incl. VAT 23.50\nCommission incl. VAT -4.70\nNet payout 18.80"]);
    ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
    ctx.runMutation = async (_ref: unknown, args: unknown) => invoke(reconcileArchivedInvoice, ctx, args);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("paid-out")
      ? [{ id: 12345, estimatedPayoutDate: "2026-10-06" }]
      : { id: 12345, price: { currency: "GBP", ownerEarnings: 60, breakdown: { orderPrice: { amount: 75 } } }, steps: [{ key: "RETURNED", completed: true }] }))));
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: false });
    expect(tables.reservations[0]).toMatchObject({ net_to_owner_gbp: 50, hygglo_income_review: true, hygglo_reported_income_gbp: 60 });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });
  it("retries a transient provider failure within a limit and does not retry an access denial", async () => {
    const { ctx } = database({ invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "12345", status: "ready", date: "2026-10-06",
      lease_until: 0, text_id: "saved-text", sha256: "sha-original" }] });
    ctx.storage.get = async () => new Blob(["Hygglo Ltd\nOrder value incl. VAT 23.50\nCommission incl. VAT -4.70\nNet payout 18.80"]);
    ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice", attempt: 0 })).toEqual({ applied: false });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    await invoke(reparseArchivedInvoice, ctx, { id: "invoice", attempt: 2 });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 403 })));
    await invoke(reparseArchivedInvoice, ctx, { id: "invoice", attempt: 0 });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
  });
  it("keeps unexplained provider earnings separate when the full rental price matches its invoice", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "4260480", status: "ready", date: "2026-11-05", lease_until: 0,
        attempts: 1, text_id: "saved-text", sha256: "sha-original", pdf_id: "saved-pdf" }],
      reservations: [rental("reservation", 734.37, { _creationTime: 1, account_slug: "leo", status: "completed", hygglo_order_id: "4260480", order_step: "REVIEWED" })],
    });
    ctx.storage.get = async () => new Blob(["Hygglo Ltd\nOrder value incl. VAT 147.00\nCommission incl. VAT -29.40\nNet payout 117.60"]);
    ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
    ctx.runMutation = async (_ref: unknown, args: unknown) => invoke(reconcileArchivedInvoice, ctx, args);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("paid-out")
      ? [{ id: 4260480, estimatedPayoutDate: "2026-11-05" }]
      : { id: 4260480, price: { currency: "GBP", ownerEarnings: 734.37, breakdown: { orderPrice: { amount: 147 } } }, steps: [{ key: "RETURNED", completed: true }] }))));
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: true });
    expect(tables.reservations[0]).toMatchObject({ net_to_owner_gbp: 117.6, hygglo_income_review: true, hygglo_reported_income_gbp: 734.37 });
    expect(tables.insurance_claims).toBeUndefined();
    await invoke(reparseArchivedInvoice, ctx, { id: "invoice" });
    expect(tables.audit_log).toHaveLength(1);
  });
  it("separates an actual cancellation payout from a returned rental mislabelled as cancelled", async () => {
    for (const returned of [false, true]) {
      const { ctx, tables } = database({
        invoice_archive: [{ _id: "invoice", account_slug: "leo", source_id: "12345", status: "ready", date: "2026-10-06", lease_until: 0,
          attempts: 1, text_id: "saved-text", sha256: "sha-original", pdf_id: "saved-pdf" }],
        reservations: [rental("reservation", 18.8, { _creationTime: 1, account_slug: "leo", status: "cancelled", is_obsolete: true,
          hygglo_order_id: "12345", order_step: "CANCELED", start_date: "2026-10-04", end_date: "2026-10-04" })],
      });
      ctx.storage.get = async () => new Blob(["Hygglo Ltd\nOrder value incl. VAT 23.50\nCommission incl. VAT -4.70\nNet payout 18.80"]);
      ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
      ctx.runMutation = async (_ref: unknown, args: unknown) => invoke(reconcileArchivedInvoice, ctx, args);
      const steps = returned ? [{ key: "RETURNED", completed: true }] : [{ key: "CANCELED", active: true }];
      vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("paid-out")
        ? [{ id: 12345, estimatedPayoutDate: "2026-10-06" }] : { id: 12345, price: { currency: "GBP", ownerEarnings: 18.8 }, steps }))));
      expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: true });
      const reservation = tables.reservations[0];
      expect(isRealisedMonthRow(reservation)).toBe(true);
      expect(netOf(reservation)).toBe(18.8);
      expect(revenueDate(reservation)).toBe(returned ? "2026-10-04" : "2026-10-06");
      expect(reservation.status).toBe(returned ? "completed" : "cancelled");
      expect(reservation.hygglo_cancellation_revenue?.amountPence).toBe(returned ? undefined : 1880);
      expect(tables.audit_log).toHaveLength(1);
      await invoke(reparseArchivedInvoice, ctx, { id: "invoice" });
      expect(tables.audit_log).toHaveLength(1);
      if (!returned) {
        tables.invoice_archive[0].status = "downloading";
        tables.invoice_archive[0].lease_until = 456;
        await invoke(finish, ctx, { id: "invoice", lease: 456, pdf: "new-pdf", text: "new-text", sha: "new-sha",
          verified: false, amounts: { currency: "GBP" } });
        expect(reservation.hygglo_cancellation_revenue).toBeUndefined();
        expect(isRealisedMonthRow(reservation)).toBe(false);
      }
    }
  });
  it("reparses the archived invoice and repairs the source only once, rejecting stale evidence", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "diogo", source_id: "4398222", status: "review", date: "2026-12-02", lease_until: 0,
        attempts: 1, text_id: "saved-text", sha256: "sha-original", pdf_id: "saved-pdf" }],
      reservations: [rental("reservation", 33.4, { _creationTime: 1, account_slug: "diogo", status: "completed", hygglo_order_id: "4398222", order_step: "REVIEWED" })],
    });
    ctx.storage.get = async () => new Blob(["Hygglo Ltd\nOrder value incl. VAT 50.00\nCommission incl. VAT -10.00\nCompensation from Hygglo 3,300.00\nNet payout 3,340.00"]);
    ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
    ctx.runMutation = async (_ref: unknown, args: unknown) => invoke(reconcileArchivedInvoice, ctx, args);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("paid-out")
      ? [{ id: 4398222, estimatedPayoutDate: "2026-12-02" }] : { id: 4398222, price: { currency: "GBP", ownerEarnings: 3340 }, steps: [{ key: "RETURNED", completed: true }] }))));
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: true });
    expect(tables.reservations[0].net_to_owner_gbp).toBe(40);
    expect(tables.invoice_archive[0]).toMatchObject({ status: "ready", amounts: { compensation: 330000, payout: 334000 } });
    expect(tables.audit_log).toHaveLength(1);
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: true });
    expect(tables.audit_log).toHaveLength(1);
    expect(await invoke(reconcileArchivedInvoice, ctx, { id: "invoice", textId: "saved-text", sha: "stale", amounts: tables.invoice_archive[0].amounts,
      providerSteps: [], reservations: [], observedAt: Date.now(), expectedDate: "2026-12-02", payoutDate: "2026-12-02" })).toEqual({ applied: false });
    expect(tables.reservations[0].net_to_owner_gbp).toBe(40);
  });
  it("separates an October rental from its later compensation without creating claims", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "diogo", source_id: "4302532", status: "review", date: "2026-11-27", lease_until: 0,
        attempts: 1, text_id: "saved-text", sha256: "sha-original", pdf_id: "saved-pdf" }],
      reservations: [rental("reservation", 1292.13, { _creationTime: 1, account_slug: "diogo", status: "completed", hygglo_order_id: "4302532", order_step: "REVIEWED" })],
      insurance_claims: [{ _id: "existing-claim", payout_amount_gbp: 975, credited_to_month: "2026-11" }],
    });
    ctx.storage.get = async () => new Blob(["Hygglo Ltd\nCompensation from Hygglo 975.33\n-- 1 of 2 --\nOrder value incl. VAT 396.00\nCommission incl. VAT -79.20\nCompensation from Hygglo 975.33\nNet payout 1,292.13"]);
    ctx.runQuery = async (_ref: unknown, args: unknown) => invoke(archivedInvoiceSource, ctx, args);
    ctx.runMutation = async (_ref: unknown, args: unknown) => invoke(reconcileArchivedInvoice, ctx, args);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.includes("paid-out")
      ? [{ id: 4302532, estimatedPayoutDate: "2026-11-27" }] : { id: 4302532, price: { currency: "GBP", ownerEarnings: 1292.13 }, steps: [{ key: "RETURNED", completed: true }] }))));
    expect(await invoke(reparseArchivedInvoice, ctx, { id: "invoice" })).toEqual({ applied: true });
    expect(tables.reservations[0].net_to_owner_gbp).toBe(316.8);
    expect(tables.invoice_archive[0]).toMatchObject({ status: "ready", amounts: { compensation: 97533, payout: 129213 } });
    expect(tables.insurance_claims).toEqual([{ _id: "existing-claim", payout_amount_gbp: 975, credited_to_month: "2026-11" }]);
  });
  it("queues provider verification before changing a rental from a compensation invoice", async () => {
    const { ctx, tables } = database({
      invoice_archive: [{ _id: "invoice", account_slug: "diogo", source_id: "4398222", status: "downloading", lease_until: 123, attempts: 1 }],
      reservations: [
        rental("reservation", 33.4, { _creationTime: 1, account_slug: "diogo", status: "completed", hygglo_order_id: "4398222", order_step: "REVIEWED", hygglo_income_review: true }),
        rental("other-account", 90, { _creationTime: 2, account_slug: "leo", status: "completed", hygglo_order_id: "4398222", order_step: "REVIEWED" }),
      ],
    });
    const args = { id: "invoice", lease: 123, pdf: "pdf-real", text: "text-real", sha: "abc", verified: true,
      amounts: { currency: "GBP", revenue: 5000, lender_fee: 1000, compensation: 330000, payout: 334000 } };
    await invoke(finish, ctx, args);
    expect(tables.invoice_archive[0]).toMatchObject({ status: "ready", amounts: args.amounts });
    expect(tables.reservations[0]).toMatchObject({ net_to_owner_gbp: 33.4, hygglo_income_review: true });
    expect(tables.reservations[1].net_to_owner_gbp).toBe(90);
    expect(tables.reservation_revenue_facts).toBeUndefined();
    expect(ctx.scheduler.runAfter).toHaveBeenCalled();
    expect(tables.insurance_claims).toBeUndefined();
    await invoke(finish, ctx, { ...args, pdf: "stale-pdf", text: "stale-text" });
    expect(tables.reservations[0].net_to_owner_gbp).toBe(33.4);
  });
  it("is idempotent per account", async () => {
    const { ctx, tables } = database();
    const args = {
      account: "leo",
      rows: [
        { id: "order", title: "Camera", date: "2026-10-01", price: "£48" },
      ],
    };
    expect(await invoke(ingest, ctx, args)).toBe(1);
    expect(await invoke(ingest, ctx, args)).toBe(0);
    expect(await invoke(ingest, ctx, { ...args, account: "dbcinema" })).toBe(1);
    expect(tables.invoice_archive).toHaveLength(2);
  });
  it("leases only three downloads and rejects stale completion", async () => {
    const { ctx, tables } = database({
      invoice_archive: Array.from({ length: 4 }, (_, i) => ({
        _id: `invoice-${i}`,
        account_slug: "leo",
        status: "queued",
        next_retry: 0,
        attempts: 0,
        lease_until: 0,
      })),
    });
    const rows = await invoke(claim, ctx, {});
    expect(rows).toHaveLength(3);
    expect(await invoke(claim, ctx, {})).toHaveLength(1);
    await invoke(finish, ctx, {
      id: rows[0]._id,
      lease: 0,
      pdf: "pdf-stale",
      text: "text-stale",
      sha: "abc",
      verified: true,
      amounts: { currency: "GBP" },
    });
    expect(ctx.storage.delete).toHaveBeenCalledWith("pdf-stale");
    expect(tables.invoice_archive[0].status).toBe("downloading");
    await invoke(finish, ctx, {
      id: rows[0]._id,
      lease: rows[0].lease_until,
      pdf: "pdf-real",
      text: "text-real",
      sha: "abc",
      verified: false,
      error: "Needs review",
      amounts: { currency: "GBP" },
    });
    expect(tables.invoice_archive[0]).toMatchObject({
      status: "review",
      pdf_id: "pdf-real",
      error: "Needs review",
    });
  });
});

describe("incremental invoice totals", () => {
  const archived = (id: string, extra: Record<string, unknown> = {}) => ({
    _id: id, account_slug: "leo", source_id: id, title: "Invoice", date: "2026-10-01", price_label: "£10",
    status: "ready", attempts: 1, next_retry: 0, lease_until: 0, pdf_id: `pdf-${id}`,
    amounts: { currency: "GBP", revenue: 10.01, lender_fee: 2.03, payout: 7.98 }, ...extra,
  });

  it("matches the original calculation and stops reading the archive only after verification", async () => {
    const { ctx, tables } = database({ invoice_archive: [
      archived("a"), archived("b", { account_slug: "dbcinema", amounts: { currency: "GBP", revenue: 0, payout: 0 } }),
      archived("c", { status: "review" }), archived("d", { amounts: { currency: "USD", revenue: 500 } }),
      archived("e", { pdf_id: undefined }), archived("f", { status: "queued" }),
    ] });
    const original = await invoke(stats, ctx, {});
    expect(await invoke(backfill, ctx, {})).toMatchObject({ complete: true, processed: 6 });
    expect(tables.invoice_stats_state[0].verified).toBeUndefined();
    expect(await invoke(stats, ctx, {})).toEqual(original);
    expect(await invoke(verify, ctx, {})).toMatchObject({ equal: true, invoices: 6 });
    const reads = vi.spyOn(ctx.db, "query");
    expect(await invoke(stats, ctx, {})).toEqual(original);
    expect(reads.mock.calls.map(args => args[0])).not.toContain("invoice_archive");
    expect(await invoke(backfill, ctx, {})).toMatchObject({ complete: true, processed: 0 });
    await invoke(deactivate, ctx, {});
    reads.mockClear();
    expect(await invoke(stats, ctx, {})).toEqual(original);
    expect(reads.mock.calls.map(args => args[0])).toContain("invoice_archive");
  });

  it("is correct when live transitions interleave with paginated backfill and retries", async () => {
    const rows = Array.from({ length: 103 }, (_, i) => archived(`i-${i}`, {
      status: "queued", pdf_id: undefined, amounts: undefined,
    }));
    const { ctx, tables } = database({ invoice_archive: rows });
    expect(await invoke(backfill, ctx, {})).toMatchObject({ complete: false, processed: 100 });
    const leases = await invoke(claim, ctx, {});
    await invoke(finish, ctx, { id: leases[0]._id, lease: leases[0].lease_until, pdf: "pdf", text: "text", sha: "hash",
      verified: true, amounts: { currency: "GBP", revenue: 4801, lender_fee: 1001, payout: 3800 } });
    await invoke(fail, ctx, { id: leases[1]._id, lease: leases[1].lease_until, message: "Transient" });
    // Insert after the first page, while the backfill is still incomplete.
    await invoke(ingest, ctx, { account: "dbcinema", rows: [{ id: "new", title: "New", date: "2026-10-07", price: "£5" }] });
    const before = await invoke(stats, ctx, {});
    expect(await invoke(backfill, ctx, {})).toMatchObject({ complete: true, processed: 4 });
    expect(await invoke(verify, ctx, {})).toMatchObject({ equal: true, invoices: 104 });
    expect(await invoke(stats, ctx, {})).toEqual(before);
    expect(tables.invoice_stats_ledger).toHaveLength(104);
    await invoke(retry, ctx, { id: leases[0]._id });
    const result = await invoke(stats, ctx, {});
    expect(result.groups.leo).toMatchObject({ count: 103, ready: 0, queued: 103, revenue: 0, revenueKnown: 0, payout: 0 });
    expect(await invoke(verify, ctx, {})).toMatchObject({ equal: true });
    // Stale completion must not change totals or replace the current lease.
    await invoke(finish, ctx, { id: leases[0]._id, lease: leases[0].lease_until, pdf: "stale", text: "stale-text", sha: "old",
      verified: true, amounts: { currency: "GBP", revenue: 999 } });
    expect(await invoke(stats, ctx, {})).toEqual(result);
  });

  it("fails closed to the original scan when the verification detects a mismatch", async () => {
    const { ctx, tables } = database({ invoice_archive: [archived("a")] });
    await invoke(backfill, ctx, {});
    tables.invoice_stats_groups[0].totals.revenue += 1;
    expect(await invoke(verify, ctx, {})).toMatchObject({ equal: false, mismatches: ["leo:revenue"] });
    expect(tables.invoice_stats_state[0].verified).toBe(false);
    expect((await invoke(stats, ctx, {})).groups.leo.revenue).toBe(10.01);
  });
});
