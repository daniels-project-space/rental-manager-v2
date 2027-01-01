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
const listingResolve = vi.hoisted(() => {
  const defaultResolveListingComponents = (_items: unknown, override: { item_id: string; qty: number }[] | undefined, primary?: string) => {
    const components = (override?.length ? override : primary ? [{ item_id: primary, qty: 1 }] : [])
      .map(c => ({ item_id: c.item_id, units_per_listing: c.qty, stock_required: true }));
    return { components, complete: components.length > 0, owned: true };
  };
  return { defaultResolveListingComponents, resolveListingComponents: vi.fn(defaultResolveListingComponents) };
});
vi.mock("./lib/listing_inventory", () => ({ resolveListingComponents: listingResolve.resolveListingComponents }));
import http from "./http";
import { hmStockRead, read, parseRequest, assertAllowlisted } from "./hm_stock_read";
import { GO_LIVE_CLEARED_LISTINGS, GO_LIVE_HELD_LISTINGS } from "./lib/go_live_listing_default";
import { resolvedMarketingOnly } from "./lib/power_listing_identity";
import { resolveListingComponents } from "./lib/listing_inventory";
import { resolveListingComponents as realResolveListingComponents } from "./lib/listing_components";
import { getFunctionName } from "convex/server";

const TOKEN = "fixture-token-0123456789abcdef0123456789abcdef";
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const LEAK = "MUST NOT LEAK";
// Preserve whole-JSON leak checks, while excluding just the exact timestamp
// field verified by this fixture. Other numeric values and object keys remain
// subject to the original substring checks.
const COLLISION_TIMESTAMP = 1798840999893;
function assertPrivateFixtureValuesAbsent(value: unknown): void {
  const sanitized = structuredClone(value) as any;
  if (sanitized?.freshness?.websiteHoldsReceivedAt === COLLISION_TIMESTAMP) {
    sanitized.freshness.websiteHoldsReceivedAt = null;
  }
  const text = JSON.stringify(sanitized);
  for (const sentinel of ["999", "888", "1234567"]) expect(text).not.toContain(sentinel);
}
const request = (body: unknown, token: string | null = TOKEN) => new Request("https://fixture.convex.site/hygglo-manager/stock-read", {
  method: "POST", headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const invoke = (ctx: unknown, req: Request) => (hmStockRead as any)._handler(ctx, req);
const enable = () => { vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", `${"0".repeat(64)},${DIGEST}`); vi.stubEnv("HM_STOCK_READ_ENABLED", "true"); };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.mocked(resolveListingComponents).mockImplementation(listingResolve.defaultResolveListingComponents as never);
});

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
    const clock = vi.spyOn(Date, "now").mockReturnValue(COLLISION_TIMESTAMP);
    let value;
    try { value = await run({ op: "snapshot", account: "leo" }); }
    finally { clock.mockRestore(); }
    expect(value.freshness.websiteHoldsReceivedAt).toBe(COLLISION_TIMESTAMP);
    expect(() => assertAllowlisted(value)).not.toThrow();
    const text = JSON.stringify(value);
    expect(text).not.toContain(LEAK); expect(text).not.toContain("Diogo only listing");
    assertPrivateFixtureValuesAbsent(value);
    expect(value.listings.map((l: any) => l.productId)).toEqual([101]);
    expect(value.listings[0]).toMatchObject({ components: [{ masterItemId: "cam", qty: 1 }], mappingComplete: true, mappingGaps: null, kitContents: ["3x batteries", "128GB card"], priceTiers: [{ days: 1, pricePerDay: 80 }, { days: 3, pricePerDay: 66.67 }] });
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
  it("detects fixture private amounts and order ids without mistaking a timestamp for one", () => {
    expect(() => assertPrivateFixtureValuesAbsent({ freshness: { websiteHoldsReceivedAt: COLLISION_TIMESTAMP } })).not.toThrow();
    for (const value of [999, 1999, 888, 1234567, "£999.00", "888", "order 1234567"]) {
      expect(() => assertPrivateFixtureValuesAbsent({ nested: [{ value }] })).toThrow();
    }
    expect(() => assertPrivateFixtureValuesAbsent({ nested: { "order-1234567": true } })).toThrow();
    expect(() => assertPrivateFixtureValuesAbsent({ otherTimestamp: COLLISION_TIMESTAMP })).toThrow();
  });
  it("booking returns only the named account's booking, without renter or money fields", async () => {
    const own = await run({ op: "booking", account: "leo", hyggloOrderId: "1234567" });
    expect(own.booking).toMatchObject({ hyggloOrderId: "1234567", status: "pending_review", startDate: "2027-01-20", listingIds: [101], physicalItems: [{ masterItemId: "cam", qty: 1 }] });
    expect(() => assertAllowlisted(own)).not.toThrow();
    expect(JSON.stringify(own)).not.toContain(LEAK); expect(JSON.stringify(own)).not.toContain("999");
    expect((await run({ op: "booking", account: "leo", hyggloOrderId: "7654321" })).booking).toBeNull();
  });
  it("reports mapping gaps for an unmatched description line and null when the mapping is complete", async () => {
    vi.mocked(resolveListingComponents).mockImplementation(realResolveListingComponents as never);
    const rows = fixtureRows() as Record<string, any[]>;
    // Declared contents only fill a partial override when every line is explicitly not marketing-only.
    // Leave the lens unset so a body-only override still reports it as missing.
    rows.items = rows.items.map(item => item._id === "lens" ? { ...item, is_marketing_only: undefined } : item);
    rows.hygglo_products = [
      { accountSlug: "leo", productId: 301, name: "FX3 body", isPublished: true, isMarketingOnly: false, masterItemId: "cam", prices: [{ days: 1, pricePerDay: 80 }] },
      { accountSlug: "leo", productId: 302, name: "Widget kit", isPublished: true, isMarketingOnly: false, masterItemId: "cam",
        description: "Included in this rental: • 1x Foo Bar widget", prices: [{ days: 1, pricePerDay: 40 }] },
      { accountSlug: "leo", productId: 303, name: "FX3 and lens", isPublished: true, isMarketingOnly: false, masterItemId: "cam",
        description: "Included in this rental: • 1x Fixture FX3 • 1x Fixture 24-70", prices: [{ days: 1, pricePerDay: 90 }] },
    ];
    rows.listing_resolution_override = [
      { account_slug: "leo", product_id: 301, components: [{ item_id: "cam", qty: 1 }] },
      { account_slug: "leo", product_id: 303, components: [{ item_id: "cam", qty: 1 }] },
    ];
    const value = await (read as any)._handler({ db: fakeDb(rows) }, { op: "snapshot", account: "leo" });
    expect(() => assertAllowlisted(value)).not.toThrow();
    const text = JSON.stringify(value);
    expect(text).not.toContain(LEAK);
    const byId = Object.fromEntries(value.listings.map((listing: any) => [listing.productId, listing]));
    expect(byId[301]).toMatchObject({ mappingComplete: true, mappingGaps: null, components: [{ masterItemId: "cam", qty: 1 }] });
    expect(byId[302].mappingComplete).toBe(false);
    expect(byId[302].mappingGaps).toEqual({
      unresolved: ["1x Foo Bar widget"], missing: [], blockers: ["no_override_or_declared_contents"],
    });
    expect(JSON.stringify(byId[302].mappingGaps)).not.toContain("item_id");
    expect(byId[303].mappingComplete).toBe(false);
    expect(byId[303].mappingGaps).toEqual({ unresolved: [], missing: [{ name: "Fixture 24-70", qty: 1 }], blockers: [] });
    expect(JSON.stringify(byId[303].mappingGaps)).not.toContain("item_id");
    expect(JSON.stringify(byId[303].mappingGaps)).not.toContain("lens");
  });
  it("derives blocker codes from each completeness failure", async () => {
    const stocked = { item_id: "cam", units_per_listing: 1, stock_required: true, owned: true as boolean | null };
    const resolved = (patch: Record<string, unknown>) => ({
      components: [stocked], complete: false, owned: null, valid_quantity: true, source: "listing_override",
      coverage: { missing: [] as { name: string; qty: number; item_id: string }[], unresolved: [] as string[], structured: true },
      unresolved_default_adapters: [] as string[], applied_stock_rules: [] as { stock_review_required?: boolean }[],
      ...patch,
    });
    vi.mocked(resolveListingComponents).mockImplementation(((_items: unknown, _override: unknown, _primary: unknown, _qty: unknown, _description: unknown, _ctx: unknown, name?: string) => {
      if (name === "Stock review") return resolved({ applied_stock_rules: [{ stock_review_required: true }] });
      if (name === "Adapter gap") return resolved({ unresolved_default_adapters: ["Supplied stock cam (1)"] });
      if (name === "Loose prose") return resolved({ coverage: { missing: [], unresolved: ["1x loose prose"], structured: false } });
      if (name === "Bad quantity") return resolved({ valid_quantity: false });
      if (name === "Unknown component") return resolved({ components: [{ ...stocked, owned: null }] });
      if (name === "Known unowned") return resolved({ complete: true, owned: false, components: [{ ...stocked, owned: false }] });
      if (name === "Accessory only") return resolved({ complete: true, components: [{ ...stocked, stock_required: false }] });
      if (name === "4x V-Mount 150Wh") return resolved({ source: "primary_item_only", applied_stock_rules: [{ stock_review_required: true }] });
      return resolved({ complete: true });
    }) as never);
    const rows = fixtureRows() as Record<string, any[]>;
    rows.items = [...rows.items, { _id: "vmount", name_canonical: "V-mount 150Wh", kind: "power", unit_kind: "unit", qty: 4, status: "active", is_marketing_only: false }];
    rows.hygglo_products = ["Stock review", "Adapter gap", "Loose prose", "Bad quantity", "Unknown component", "Known unowned", "Accessory only", "4x V-Mount 150Wh"]
      .map((name, index) => ({ accountSlug: "leo", productId: 400 + index, name, isPublished: true, isMarketingOnly: false, masterItemId: "cam" }));
    const value = await (read as any)._handler({ db: fakeDb(rows) }, { op: "snapshot", account: "leo" });
    expect(() => assertAllowlisted(value)).not.toThrow();
    const gaps = Object.fromEntries(value.listings.map((listing: any) => [listing.title, listing.mappingGaps]));
    expect(value.listings.find((listing: any) => listing.title === "Known unowned")).toMatchObject({ mappingComplete: true, owned: false, mappingGaps: null });
    expect(gaps["Stock review"].blockers).toEqual(["stock_review_required"]);
    expect(gaps["Adapter gap"]).toEqual({ unresolved: [], missing: [], blockers: ["unresolved_default_adapters"] });
    expect(JSON.stringify(gaps["Adapter gap"])).not.toContain("Supplied stock");
    expect(gaps["Loose prose"]).toEqual({ unresolved: ["1x loose prose"], missing: [], blockers: ["not_structured"] });
    expect(gaps["Bad quantity"].blockers).toEqual(["invalid_quantity"]);
    expect(gaps["Unknown component"].blockers).toEqual(["component_unowned"]);
    expect(gaps["Accessory only"]).toEqual({ unresolved: [], missing: [], blockers: ["no_stock_components"] });
    expect(gaps["4x V-Mount 150Wh"].blockers).toEqual(["stock_review_required"]);
    expect(JSON.stringify(value)).not.toContain(LEAK);
  });
  it("reports resolver_error when component resolution throws, without the thrown detail", async () => {
    vi.mocked(resolveListingComponents).mockImplementation(() => { throw new Error("PRIVATE RESOLVER DETAIL"); });
    const value = await run({ op: "snapshot", account: "leo" });
    expect(value.listings[0]).toMatchObject({
      mappingComplete: false, components: [{ masterItemId: "cam", qty: 1 }],
      mappingGaps: { unresolved: [], missing: [], blockers: ["resolver_error"] },
    });
    expect(() => assertAllowlisted(value)).not.toThrow();
    const text = JSON.stringify(value);
    expect(text).not.toContain("PRIVATE RESOLVER DETAIL");
    expect(text).not.toContain(LEAK);
  });
  it("reports go-live marketing clearance from resolvedMarketingOnly", async () => {
    const rows = fixtureRows() as Record<string, any[]>;
    const product = (account: string, productId: number, name: string, flags: { isMarketingOnly: boolean; isMarketingOnlyOverride?: boolean }) => ({
      accountSlug: account, productId, name, isPublished: true, masterItemId: "cam", ...flags,
    });
    const cleared = GO_LIVE_CLEARED_LISTINGS.map(listing => product(listing.account, listing.productId, listing.code, { isMarketingOnly: true, isMarketingOnlyOverride: true }));
    const held = GO_LIVE_HELD_LISTINGS.map(listing => product(listing.account, listing.productId, listing.code, { isMarketingOnly: true, isMarketingOnlyOverride: true }));
    const explicitHold = product("leo", 999001, "explicit hold", { isMarketingOnly: false, isMarketingOnlyOverride: true });
    const retiredLeoA6d = product("leo", 1107041, "retired LEO_A6D id", { isMarketingOnly: true });
    rows.hygglo_products = [...cleared, ...held, explicitHold, retiredLeoA6d];
    const flagsFor = async (account: "leo" | "diogo" | "dbcinema") => {
      const value = await (read as any)._handler({ db: fakeDb(rows) }, { op: "snapshot", account });
      expect(() => assertAllowlisted(value)).not.toThrow();
      return Object.fromEntries(value.listings.map((listing: { productId: number; marketingOnly: boolean }) => [listing.productId, listing.marketingOnly]));
    };
    const flags = { leo: await flagsFor("leo"), diogo: await flagsFor("diogo"), dbcinema: await flagsFor("dbcinema") };
    const resolved = { complete: true, owned: true, components: [{ item_id: "cam" }] };
    for (const listing of GO_LIVE_CLEARED_LISTINGS) {
      const row = cleared.find(item => item.accountSlug === listing.account && item.productId === listing.productId)!;
      expect(flags[listing.account][listing.productId], listing.code).toBe(resolvedMarketingOnly(row, resolved, rows.items));
      expect(flags[listing.account][listing.productId], listing.code).toBe(false);
    }
    for (const listing of GO_LIVE_HELD_LISTINGS) {
      const row = held.find(item => item.accountSlug === listing.account && item.productId === listing.productId)!;
      expect(flags[listing.account][listing.productId], listing.code).toBe(resolvedMarketingOnly(row, resolved, rows.items));
      expect(flags[listing.account][listing.productId], listing.code).toBe(true);
    }
    expect(flags.leo[1172496]).toBe(false);
    expect(flags.leo[1107041]).toBe(true);
    expect(flags.leo[999001]).toBe(resolvedMarketingOnly(explicitHold, resolved, rows.items));
    expect(flags.leo[999001]).toBe(true);
  });
  it("parseRequest never forwards unknown keys", () => {
    expect(parseRequest({ version: 1, op: "snapshot", account: "leo" })).toEqual({ args: { op: "snapshot", account: "leo" } });
    expect(parseRequest({ version: 1, op: "booking", account: "dbcinema", hyggloOrderId: "1234567" })).toEqual({ args: { op: "booking", account: "dbcinema", hyggloOrderId: "1234567" } });
  });
});
