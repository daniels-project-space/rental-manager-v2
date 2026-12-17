import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
vi.mock("../auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
import { beginRefreshRequest, finishRefreshRequest, getRevisions, refresh, requestRefresh, write } from "./lifetime_revenue";
import { __service_getLifetimeScopes, __service_getLifetimeScopesFor } from "../revenue";
import { publicLifetimePayload } from "./lifetime_parts";

const payload = (revenue: number) => ({
  currentMonth: "2026-12", realisedHistoryVersion: 1,
  months: [{ month: "2026-11", revenue, damageClaims: 10, byAccount: { leo: revenue - 10 }, count: 2 }],
});

function fixture() {
  let current = { _id: "snapshot", generatedAt: 100, payload: payload(100) };
  const revisions: unknown[] = [];
  const ctx = { db: {
    query: () => ({ withIndex: () => ({
      first: async () => current,
      order: () => ({ paginate: async ({ numItems }: { numItems: number }) => ({ page: revisions.slice(-numItems).reverse(), isDone: true, continueCursor: "" }) }),
    }) }),
    insert: async (_table: string, value: unknown) => { revisions.push(value); },
    patch: async (_id: string, value: Partial<typeof current>) => { current = { ...current, ...value }; },
  } };
  return { ctx, revisions, current: () => current };
}

type TestHandler = { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<any> };
const runHandler = (fn: unknown, ctx: unknown, args: Record<string, unknown> = {}) =>
  (fn as TestHandler)._handler(ctx, args);
afterEach(() => { vi.useRealTimers(); });

function requestCtx() {
  const rows: Record<string, any>[] = [];
  const scheduled: unknown[][] = [];
  const ctx = { db: {
    query: () => ({ withIndex: () => ({ first: async () => rows[0] ?? null }) }),
    insert: async (_table: string, value: Record<string, unknown>) => { const row = { ...value, _id: "request" }; rows[0] = row; return row._id; },
    patch: async (_id: string, value: Record<string, unknown>) => { rows[0] = { ...rows[0], ...value }; },
    delete: async () => { rows.length = 0; },
  }, scheduler: {
    runAfter: async (...args: unknown[]) => { scheduled.push(args); return "job"; },
    runAt: async (...args: unknown[]) => { scheduled.push(args); return "job"; },
  }, runMutation: async () => ({ queued: true, coalesced: false }) };
  return { ctx, rows, scheduled };
}

describe("lifetime revenue refresh requests", () => {
  it("coalesces a daytime burst into one 10 minute rebuild", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
    const { ctx, scheduled } = requestCtx();
    const run = () => runHandler(requestRefresh, ctx, {});
    for (let n = 0; n < 8; n++) await run();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0][0]).toBe(10 * 60 * 1000);
    expect(getFunctionName(scheduled[0][1] as never)).toBe("mv/lifetime_revenue:refreshQueued");
    expect(await runHandler(beginRefreshRequest, ctx)).toMatchObject({ generation: 8, accounts: null });
    expect(await runHandler(beginRefreshRequest, ctx)).toBeNull();
  });

  it("coalesces affected scopes for 10 minutes and schedules one trailing rebuild", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-15T11:00:00Z"));
    const { ctx, rows, scheduled } = requestCtx();
    const run = (accounts?: string[]) => runHandler(requestRefresh, ctx, accounts ? { accounts } : {});
    await run(["dbcinema"]);
    await run(["leo"]);
    await run(["dbcinema"]);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0][0]).toBe(10 * 60 * 1000);
    expect([...rows[0].payload.accounts].sort()).toEqual(["dbcinema", "leo"]);
    const ticket = await runHandler(beginRefreshRequest, ctx);
    expect(ticket).toMatchObject({ generation: 3 });
    await run(["diogo"]);
    expect(scheduled).toHaveLength(1);
    expect(await runHandler(finishRefreshRequest, ctx, { runGeneration: ticket.generation })).toEqual({ queued: true });
    expect(scheduled).toHaveLength(2);
    expect(scheduled[1][0]).toBe(10 * 60 * 1000);
    expect([...rows[0].payload.accounts].sort()).toEqual(["dbcinema", "diogo", "leo"]);
    await run();
    expect(rows[0].payload.accounts).toBeNull();
    expect(scheduled).toHaveLength(2);
  });

  it("schedules exactly one 07:00 London catch-up for a night burst", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T02:00:00Z"));
    const { ctx, rows, scheduled } = requestCtx();
    for (let n = 0; n < 6; n++) await runHandler(requestRefresh, ctx, { accounts: ["dbcinema_web"] });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0][0]).toBe(Date.parse("2026-01-15T07:00:00Z"));
    expect(getFunctionName(scheduled[0][1] as never)).toBe("mv/lifetime_revenue:refreshQueued");
    expect(rows[0].payload.scheduledAt).toBe(Date.parse("2026-01-15T07:00:00Z"));
    expect(rows[0].payload.generation).toBe(6);
    vi.setSystemTime(new Date("2026-07-15T01:00:00Z"));
    rows.length = 0;
    scheduled.length = 0;
    await runHandler(requestRefresh, ctx, {});
    expect(scheduled[0][0]).toBe(Date.parse("2026-07-15T06:00:00Z"));
  });

  it("turns the day-boundary refresh into the morning catch-up during London night", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T00:05:00Z"));
    const calls: unknown[] = [];
    const ctx = { runMutation: async (_ref: unknown, args: unknown) => { calls.push(args); return { queued: true }; } };
    expect(await runHandler(refresh, ctx)).toMatchObject({ ok: true, written: 0 });
    expect(calls).toEqual([{}]);
  });
});

describe("lifetime revenue refresh", () => {
  it("records changes once and rejects stale or replayed refreshes", async () => {
    const f = fixture();
    const run = (generatedAt: number, revenue: number) =>
      (write as unknown as TestHandler)._handler(f.ctx, { account: "all", generatedAt, payload: payload(revenue) });
    await run(200, 80);
    await run(200, 80);
    await run(150, 90);
    await run(300, 80);
    expect(f.revisions).toHaveLength(1);
    expect(f.revisions[0]).toMatchObject({
      account: "all", month: "2026-11", generatedAt: 200,
      before: { revenuePence: 10000, claimsPence: 1000 },
      after: { revenuePence: 8000, claimsPence: 1000 },
    });
    expect(f.current()).toMatchObject({ generatedAt: 300, payload: payload(80) });
    expect(await (getRevisions as unknown as TestHandler)._handler(f.ctx, { account: "all", paginationOpts: { cursor: null, numItems: 25 } })).toMatchObject({ page: [expect.objectContaining({ month: "2026-11" })], isDone: true });
  });
});

const rental = (id: string, account: string, date: string, amount: number) => ({
  _id: id, _creationTime: 1, account_slug: account, hygglo_order_id: id, status: "confirmed",
  order_step: "BOOKED_AFTER_VERIFIED", start_date: date, end_date: date, net_to_owner_gbp: amount, gross_paid_gbp: amount,
});

function scopeDb(reservations: any[]) {
  const tables: Record<string, any[]> = {
    reservations, mv_lifetime_revenue: [], historical_revenue: [], website_cash_months: [],
    insurance_claims: [], ai_decision: [], ai_decision_audit: [], settings: [],
  };
  return { db: { query(table: string) {
    let index = "";
    const filters: Array<(row: any) => boolean> = [];
    const q: any = {
      withIndex(name: string, build?: (range: any) => void) {
        index = name;
        const range = { eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; }, gte() { return range; } };
        build?.(range);
        return q;
      },
      async collect() { return (tables[table] ?? []).filter((row) => filters.every((test) => test(row))); },
      async take(n: number) { return (await q.collect()).slice(0, n); },
      async first() {
        let rows = await q.collect();
        if (index === "by_start_date") rows = [...rows].sort((a, b) => String(a.start_date).localeCompare(String(b.start_date)));
        return rows[0] ?? null;
      },
    };
    return q;
  } }, tables };
}

describe("scoped lifetime refresh", () => {
  it("matches a full refresh for one account and still runs the full path without accounts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));
    const reservations = [
      rental("db-old", "dbcinema", "2026-09-01", 100), rental("db-now", "dbcinema", "2026-10-01", 250),
      rental("leo-old", "leo", "2026-09-01", 70), rental("leo-now", "leo", "2026-10-01", 120),
    ];
    const { db, tables } = scopeDb(reservations);
    const full = await runHandler(__service_getLifetimeScopes, { db });
    for (const [account, payload] of Object.entries(full)) tables.mv_lifetime_revenue.push({ account, payload, generatedAt: 1 });
    const partial = await runHandler(__service_getLifetimeScopesFor, { db }, { accounts: ["dbcinema"] });
    expect(publicLifetimePayload(partial.dbcinema)).toEqual(publicLifetimePayload(full.dbcinema));
    expect(publicLifetimePayload(partial.all)).toEqual(publicLifetimePayload(full.all));
    expect(partial.leo).toBeUndefined();
    reservations[1].net_to_owner_gbp = 300;
    reservations[1].gross_paid_gbp = 300;
    const fullAgain = await runHandler(__service_getLifetimeScopes, { db });
    const changed = await runHandler(__service_getLifetimeScopesFor, { db }, { accounts: ["dbcinema"] });
    expect(publicLifetimePayload(changed.dbcinema)).toEqual(publicLifetimePayload(fullAgain.dbcinema));
    expect(publicLifetimePayload(changed.all)).toEqual(publicLifetimePayload(fullAgain.all));
    const unscoped = await runHandler(__service_getLifetimeScopesFor, { db }, {});
    expect(Object.keys(unscoped).sort()).toEqual(Object.keys(fullAgain).sort());
    expect(publicLifetimePayload(unscoped.all)).toEqual(publicLifetimePayload(fullAgain.all));
  });
});
