import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { registerRoutes: vi.fn(), safeGetAuthUser: vi.fn() }, createAuth: vi.fn() }));
vi.mock("./lib/shared_stock_cache", () => ({
  readSharedStock: async () => ({ version: 2, turnaroundBufferMinutes: 60, checkedAt: 1_800_000_000_000, units: [
    { masterItemId: "cam", active: true, quantityOwned: 2, windows: [{ start: Date.parse("2027-01-10T00:00:00Z"), end: Date.parse("2027-01-12T00:00:00Z"), qty: 1 }] },
    { masterItemId: "lens", active: true, quantityOwned: 1, windows: [] },
  ] }),
}));
vi.mock("./lib/listing_inventory", () => ({
  resolveListingComponents: (_items: unknown, override: { item_id: string; qty: number }[] | undefined, primary?: string) => {
    const components = (override?.length ? override : primary ? [{ item_id: primary, qty: 1 }] : [])
      .map(c => ({ item_id: c.item_id, units_per_listing: c.qty, stock_required: true }));
    return { components, complete: components.length > 0, owned: true };
  },
}));
import http from "./http";
import { hmStockRead, read, parseRequest, assertAllowlisted } from "./hm_stock_read";
import { getFunctionName } from "convex/server";

const TOKEN = "fixture-token-0123456789abcdef0123456789abcdef";
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const LEAK = "MUST NOT LEAK";
const request = (body: unknown, token: string | null = TOKEN) => new Request("https://fixture.convex.site/hygglo-manager/stock-read", {
  method: "POST", headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const invoke = (ctx: unknown, req: Request) => (hmStockRead as any)._handler(ctx, req);
const enable = () => { vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", `${"0".repeat(64)},${DIGEST}`); vi.stubEnv("HM_STOCK_READ_ENABLED", "true"); };
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

// Minimal read-only fake of the Convex db reader.
function fakeDb(rows: Record<string, any[]>) {
  return { query: (table: string) => {
    let values = [...(rows[table] ?? [])];
    const q: any = {
      withIndex: (_name: string, fn?: (b: any) => any) => {
        const b: any = { eq: (k: string, v: unknown) => { values = values.filter(r => r[k] === v); return b; } };
        if (fn) fn(b);
        return q;
      },
      collect: async () => values, first: async () => values[0] ?? null, take: async (n: number) => values.slice(0, n),
    };
    return q;
  } };
}
const fixtureRows = () => ({
  items: [
    { _id: "cam", name_canonical: "Fixture FX3", kind: "camera", unit_kind: "unit", qty: 2, status: "active", is_marketing_only: false,
      owner_verified_kit: { source: "owner", contents: ["3x batteries", "128GB card"] }, notes: LEAK, replacement_cost_gbp: 4000, acquisition_cost_gbp: 3000 },
    { _id: "lens", name_canonical: "Fixture 24-70", kind: "lens", unit_kind: "unit", qty: 1, status: "active", is_marketing_only: false, delivery_notes: LEAK },
  ],
  hygglo_products: [
    { accountSlug: "leo", productId: 101, name: "FX3 kit", isPublished: true, isMarketingOnly: false, minimumRentalDays: 1, masterItemId: "cam",
      description: `${LEAK} pickup at private address`, prices: [{ days: 1, pricePerDay: 80 }, { days: 3, pricePerDay: 66.67 }],
      listings: [{ publicUrl: "https://hygglo.example/101", location: { street: LEAK } }] },
    { accountSlug: "diogo", productId: 202, name: "Diogo only listing", isPublished: true, isMarketingOnly: false, masterItemId: "lens", prices: [{ days: 1, pricePerDay: 30 }] },
  ],
  listing_resolution_override: [],
  insurance_claims: [{ stage: "in_for_repair", repair_item_ids: ["lens"], notes: LEAK }],
  owner_unavailability: [{ item_id: "cam", start_date: "2027-02-01", end_date: "2027-02-02", reason: LEAK }],
  vacation_periods: [{ start_date: "2027-03-01", end_date: "2027-03-05", reason: LEAK, is_active: true }],
  storefront_checkout_stock: [{ key: "website", receivedAt: Date.now(), rows: [{ bookingId: LEAK, item_id: "cam", start: Date.parse("2027-01-11T00:00:00Z"), end: Date.parse("2027-01-11T12:00:00Z"), qty: 1, expiresAt: Date.now() + 60_000 }] }],
  dbcinema_shared_stock_claims: [],
  reservations: [
    { _id: "r1", account_slug: "leo", status: "pending_review", hygglo_order_id: "1234567", start_date: "2027-01-20", end_date: "2027-01-21",
      resolved_items: [{ item_id: "cam", item_name_canonical: "Fixture FX3", qty: 1, confidence: 1 }], renter_name: LEAK, loc_street: LEAK, notes: LEAK,
      gross_paid_gbp: 999, net_to_owner_gbp: 888, platform_fee_gbp: 77, items: [{ item_name: "FX3 kit", qty: 1, product_id: 101 }] },
    { _id: "r2", account_slug: "dbcinema", status: "confirmed", hygglo_order_id: "7654321", start_date: "2027-01-10", end_date: "2027-01-11", renter_name: LEAK },
  ],
});

describe("source safety", () => {
  it("contains no write capability (CI guard)", () => {
    const source = readFileSync(new URL("./hm_stock_read.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/mutation/i);
    expect(source).not.toMatch(/runAction|scheduler|internalAction|\baction\(/);
    expect(source).not.toMatch(/\.(insert|patch|replace|delete)\(/);
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).toMatch(/internalQuery\(/);
  });
});

describe("POST /hygglo-manager/stock-read", () => {
  it("is routed as POST only", () => {
    expect(http.lookup("/hygglo-manager/stock-read", "POST")?.[0]).toBe(hmStockRead);
    expect(http.lookup("/hygglo-manager/stock-read", "GET")).toBeNull();
  });
  it("returns 401 without its own token, before configuration or the kill switch", async () => {
    const runQuery = vi.fn();
    for (const setup of [() => {}, enable, () => vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", DIGEST)]) {
      vi.unstubAllEnvs(); setup();
      expect((await invoke({ runQuery }, request({ version: 1, op: "snapshot", account: "leo" }, null))).status).toBe(401);
    }
    enable();
    for (const token of ["wrong", "x".repeat(64), DIGEST]) expect((await invoke({ runQuery }, request({ version: 1, op: "snapshot", account: "leo" }, token))).status).toBe(401);
    expect(runQuery).not.toHaveBeenCalled();
  });
  it("fails closed when unconfigured and honours the kill switch", async () => {
    const runQuery = vi.fn();
    vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", "");
    expect((await invoke({ runQuery }, request({ version: 1, op: "snapshot", account: "leo" }))).status).toBe(503);
    for (const flag of ["", "false", "TRUE", "1"]) {
      vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", DIGEST); vi.stubEnv("HM_STOCK_READ_ENABLED", flag);
      const res = await invoke({ runQuery }, request({ version: 1, op: "snapshot", account: "leo" }));
      expect(res.status).toBe(503); expect((await res.json()).error).toBe("disabled");
    }
    expect(runQuery).not.toHaveBeenCalled();
  });
  it.each([
    "not json", [], { op: "snapshot", account: "leo" }, { version: 1, op: "dump", account: "leo" },
    { version: 1, op: "snapshot", account: "vertus" }, { version: 1, op: "snapshot", account: "dbcinema_web" },
    { version: 1, op: "snapshot", account: "leo", path: "renters:list" }, { version: 1, op: "booking", account: "leo" },
    { version: 1, op: "booking", account: "leo", hyggloOrderId: "__probe__1" },
    { version: 1, op: "quote", account: "leo", start: "2027-01-02", end: "2027-01-01", lines: [{ productId: 1, qty: 1 }] },
    { version: 1, op: "quote", account: "leo", start: "2027-01-01", end: "2027-01-02", lines: [] },
    { version: 1, op: "quote", account: "leo", start: "2027-01-01", end: "2027-01-02", lines: [{ productId: 1, qty: 21 }] },
    { version: 1, op: "quote", account: "leo", start: "2027-01-01", end: "2027-01-02", lines: [{ productId: 1, qty: 1, write: true }] },
  ])("rejects %j without reading", async body => {
    enable(); const runQuery = vi.fn();
    expect((await invoke({ runQuery }, request(body))).status).toBe(400);
    expect(runQuery).not.toHaveBeenCalled();
  });
  it("bounds the body and hides source errors", async () => {
    enable();
    expect((await invoke({ runQuery: vi.fn() }, request("x".repeat(3000)))).status).toBe(413);
    const res = await invoke({ runQuery: async () => { throw Error("PRIVATE SOURCE DETAIL"); } }, request({ version: 1, op: "snapshot", account: "leo" }));
    expect(res.status).toBe(503); expect(await res.text()).not.toContain("PRIVATE");
  });
  it("refuses to return a response that carries a forbidden key", async () => {
    enable();
    const res = await invoke({ runQuery: async () => ({ items: [{ renter_name: LEAK }] }) }, request({ version: 1, op: "snapshot", account: "leo" }));
    expect(res.status).toBe(503); expect(await res.text()).not.toContain(LEAK);
  });
  it("dispatches only the internal read query, once, with validated args", async () => {
    enable();
    const runQuery = vi.fn(async () => ({ op: "snapshot" }));
    const res = await invoke({ runQuery }, request({ version: 1, op: "snapshot", account: "diogo" }));
    expect(res.status).toBe(200); expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(runQuery).toHaveBeenCalledTimes(1);
    const [ref, args] = runQuery.mock.calls[0] as unknown as [any, any];
    expect(getFunctionName(ref)).toBe("hm_stock_read:read");
    expect(args).toEqual({ op: "snapshot", account: "diogo" });
  });
});

describe("internal read query", () => {
  const run = (args: any) => (read as any)._handler({ db: fakeDb(fixtureRows()) }, args);
  it("snapshot is account-scoped, complete for stock, and free of private data", async () => {
    const value = await run({ op: "snapshot", account: "leo" });
    expect(() => assertAllowlisted(value)).not.toThrow();
    const text = JSON.stringify(value);
    expect(text).not.toContain(LEAK); expect(text).not.toContain("999"); expect(text).not.toContain("888");
    expect(text).not.toContain("1234567"); expect(text).not.toContain("Diogo only listing");
    expect(value.listings.map((l: any) => l.productId)).toEqual([101]);
    expect(value.listings[0]).toMatchObject({ components: [{ masterItemId: "cam", qty: 1 }], kitContents: ["3x batteries", "128GB card"], priceTiers: [{ days: 1, pricePerDay: 80 }, { days: 3, pricePerDay: 66.67 }] });
    const cam = value.items.find((i: any) => i.masterItemId === "cam"), lens = value.items.find((i: any) => i.masterItemId === "lens");
    expect(cam).toMatchObject({ quantityOwned: 2, blackouts: [{ start: "2027-02-01", end: "2027-02-02" }] });
    expect(cam.windows).toHaveLength(1); expect(cam.heldWebsite).toHaveLength(1); expect(cam.pending).toHaveLength(1);
    expect(lens.repairUnits).toBe(1);
    expect(value.vacations).toEqual([{ start: "2027-03-01", end: "2027-03-05" }]);
    expect(value.freshness.websiteHoldsFresh).toBe(true);
  });
  it("quote prices with the manager tier rules and checks the basket jointly", async () => {
    const free = await run({ op: "quote", account: "leo", start: "2027-01-05", end: "2027-01-08", lines: [{ productId: 101, qty: 1 }] });
    expect(free.days).toBe(4); expect(free.lines[0].quote.listed_total_gbp).toBe(267); expect(free.basketAvailable).toBe(true);
    const busy = await run({ op: "quote", account: "leo", start: "2027-01-10", end: "2027-01-11", lines: [{ productId: 101, qty: 2 }] });
    expect(busy.basketAvailable).toBe(false); expect(busy.components[0].freeAfterConfirmed).toBe(0);
    const blackout = await run({ op: "quote", account: "leo", start: "2027-02-01", end: "2027-02-01", lines: [{ productId: 101, qty: 1 }] });
    expect(blackout.basketAvailable).toBe(false);
    const otherAccount = await run({ op: "quote", account: "leo", start: "2027-01-05", end: "2027-01-06", lines: [{ productId: 202, qty: 1 }] });
    expect(otherAccount.lines[0].found).toBe(false); expect(otherAccount.basketAvailable).toBeNull();
    expect(JSON.stringify([free, busy, blackout, otherAccount])).not.toContain(LEAK);
  });
  it("booking returns only the named account's booking, without renter or money fields", async () => {
    const own = await run({ op: "booking", account: "leo", hyggloOrderId: "1234567" });
    expect(own.booking).toMatchObject({ hyggloOrderId: "1234567", status: "pending_review", startDate: "2027-01-20", listingIds: [101], physicalItems: [{ masterItemId: "cam", qty: 1 }] });
    expect(() => assertAllowlisted(own)).not.toThrow();
    expect(JSON.stringify(own)).not.toContain(LEAK); expect(JSON.stringify(own)).not.toContain("999");
    expect((await run({ op: "booking", account: "leo", hyggloOrderId: "7654321" })).booking).toBeNull();
  });
  it("parseRequest never forwards unknown keys", () => {
    expect(parseRequest({ version: 1, op: "snapshot", account: "leo" })).toEqual({ args: { op: "snapshot", account: "leo" } });
    expect(parseRequest({ version: 1, op: "booking", account: "dbcinema", hyggloOrderId: "1234567" })).toEqual({ args: { op: "booking", account: "dbcinema", hyggloOrderId: "1234567" } });
  });
});
