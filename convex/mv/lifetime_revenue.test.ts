import { describe, expect, it, vi } from "vitest";
vi.mock("../auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
import { write, getRevisions } from "./lifetime_revenue";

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

type TestHandler = { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<unknown> };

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
