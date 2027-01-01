import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmedForDemandWindow, computeMissedRevenue } from "./missed_revenue";
import { canonicalListingAllocation, reservedListingKeys } from "./canonical_listing_allocation";
import { bookedUnitsOnDate } from "./availability";
import { classifyRow } from "../demand_loss";
import { buildProductIndexMap, reservationItemUnits } from "./reservations/itemUnits";
import { OWNER_SHARE } from "./revenue_attribution";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const ACCOUNTS = ["dbcinema", "leo", "diogo", "dbcinema_web"] as const;

function iso(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

function demandValue(row: { net_to_owner_gbp?: number; gross_paid_gbp?: number }) {
  return row.net_to_owner_gbp ?? (row.gross_paid_gbp ?? 0) * OWNER_SHARE;
}

const INDEX_FIELDS: Record<string, string[]> = {
  by_status_return_date: ["status", "return_date"],
  by_status_return_end_date: ["status", "return_date", "end_date"],
  by_status_return_start: ["status", "return_date", "start_date"],
  by_status_return_pickup: ["status", "return_date", "pickup_date"],
  by_status_open_end_start: ["status", "return_date", "end_date", "start_date"],
  by_status_open_end_pickup: ["status", "return_date", "end_date", "pickup_date"],
  by_status_start_date: ["status", "start_date"],
  by_status_pickup_date: ["status", "pickup_date", "start_date"],
  by_account_obsolete_start: ["account_slug", "is_obsolete", "start_date"],
  by_account_status_start_date: ["account_slug", "status", "start_date"],
  by_account_created_at: ["account_id", "created_at"],
  by_is_obsolete_start_date: ["is_obsolete", "start_date"],
  by_created_at: ["created_at"],
  by_account_product: ["account_slug", "product_id"],
  by_name: ["item_name_canonical"],
  by_slug: ["slug"],
};

function compareField(left: unknown, right: unknown) {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  if (left === null) return -1;
  if (right === null) return 1;
  return (left as string | number) < (right as string | number) ? -1 : 1;
}

type Read = { table: string; index: string; count: number; ids: string[] };

function database(tables: Record<string, any[]>, options: { previousTailRanges?: boolean } = {}) {
  const reads: Read[] = [];
  const db = {
    query(table: string) {
      const filters: Array<(row: any) => boolean> = [];
      let index = "collect";
      let direction: "asc" | "desc" = "asc";
      const matching = () => (tables[table] ?? []).filter((row) => filters.every((test) => test(row)));
      const ordered = () => {
        const fields = INDEX_FIELDS[index] ?? ["_creationTime"];
        return [...matching()].sort((a, b) => {
          for (const field of fields) {
            const diff = compareField(a[field], b[field]);
            if (diff !== 0) return direction === "desc" ? -diff : diff;
          }
          return direction === "desc" ? b._creationTime - a._creationTime : a._creationTime - b._creationTime;
        });
      };
      const query: any = {
        withIndex(name: string, build?: (range: any) => void) {
          index = name;
          const range = {
            eq(key: string, value: unknown) { filters.push((row) => row[key] === value); return range; },
            gt(key: string, value: any) {
              // Reproduce the pre-fix tail ranges for full-result parity.
              if (!(options.previousTailRanges && value === undefined && [
                "by_status_return_start", "by_status_return_pickup",
                "by_status_open_end_start", "by_status_open_end_pickup",
              ].includes(index))) filters.push((row) => compareField(row[key], value) > 0);
              return range;
            },
            gte(key: string, value: any) { filters.push((row) => compareField(row[key], value) >= 0); return range; },
            lte(key: string, value: any) { filters.push((row) => compareField(row[key], value) <= 0); return range; },
          };
          build?.(range);
          return query;
        },
        order(next: "asc" | "desc") { direction = next; return query; },
        async collect() {
          const rows = ordered();
          reads.push({ table, index, count: rows.length, ids: rows.map((row) => String(row._id)) });
          return rows;
        },
        async first() {
          const row = ordered()[0] ?? null;
          reads.push({ table, index, count: row ? 1 : 0, ids: row ? [String(row._id)] : [] });
          return row;
        },
        async take(n: number) {
          const rows = ordered().slice(0, n);
          reads.push({ table, index, count: rows.length, ids: rows.map((row) => String(row._id)) });
          return rows;
        },
      };
      return query;
    },
  };
  return { db, reads };
}

function largeFixture() {
  const items = [
    { _id: "item-a", _creationTime: 1, name_canonical: "Blocked body", status: "active", is_marketing_only: false, qty: 1 },
    { _id: "item-b", _creationTime: 2, name_canonical: "Blocked lens", status: "active", is_marketing_only: false, qty: 1 },
    { _id: "item-c", _creationTime: 3, name_canonical: "Blocked light", status: "active", is_marketing_only: false, qty: 1 },
    { _id: "item-d", _creationTime: 4, name_canonical: "Blocked mic", status: "active", is_marketing_only: false, qty: 1 },
    { _id: "item-m", _creationTime: 5, name_canonical: "Listed only", status: "active", is_marketing_only: true, qty: 0 },
    { _id: "item-f", _creationTime: 6, name_canonical: "Spare stand", status: "active", is_marketing_only: false, qty: 8 },
  ];
  const products: any[] = [];
  const listings: any[] = [];
  const overrides: any[] = [];
  for (const account of ACCOUNTS) {
    for (let n = 0; n < 12; n++) {
      const productId = account.length * 1000 + n;
      const described = !(account === "dbcinema" && n === 0);
      products.push({
        _id: `ctx-${account}-${n}`, _creationTime: products.length + 1, account_slug: account, product_id: productId,
        name: `Listing ${n}`, description: described ? `Complete listing ${n}` : undefined,
        master_item_id: items[5]._id, projection_version: 2, source_product_id: `src-${account}-${n}`,
        source_last_synced_at: 1, image_urls: [],
      });
      listings.push({
        _id: `list-${account}-${n}`, _creationTime: listings.length + 1, account_slug: account, product_id: productId,
        description: "Included in this rental: • 1x Spare stand", name: `Listing ${n}`, is_published: true, updated_at: 1,
      });
      overrides.push({
        _id: `ov-${account}-${n}`, _creationTime: overrides.length + 1, account_slug: account, product_id: productId,
        components: [{ item_id: items[5]._id, qty: 1 }],
      });
    }
  }
  const held = (id: string, itemId: string, dates: Record<string, string | undefined>, extra: Record<string, unknown> = {}) => ({
    _id: id, _creationTime: 1000 + id.length, status: "confirmed", is_obsolete: false,
    resolved_items: [{ item_id: itemId, item_name_canonical: items.find((item) => item._id === itemId)?.name_canonical, qty: 1 }],
    ...dates, ...extra,
  });
  const reservations: any[] = [
    held("tail-return", "item-a", { account_slug: "leo", start_date: "2024-01-02", end_date: "2026-07-02", return_date: "2026-07-01" }),
    held("tail-anomaly", "item-b", {
      account_slug: "diogo", start_date: "2026-08-01", pickup_date: "2026-01-10", end_date: "2026-08-06", return_date: "2026-08-05",
    }),
    held("tail-end", "item-c", { account_slug: "dbcinema", start_date: "2024-05-01", end_date: "2026-07-15" }),
    held("web-window", "item-d", {
      account_slug: "dbcinema_web", start_date: "2026-06-01", end_date: "2026-06-03", pickup_date: "2026-06-01", return_date: "2026-06-03",
    }, {
      site_item_windows: [{ item_id: "item-d", qty: 1, start: Date.parse("2026-06-01T00:00:00Z"), end: Date.parse("2026-06-03T00:00:00Z") }],
    }),
  ];
  for (let n = 0; n < 24; n++) {
    const account = ACCOUNTS[n % ACCOUNTS.length];
    reservations.push(held(`in-${n}`, "item-f", {
      account_slug: account, start_date: "2026-06-01", end_date: "2026-06-02", return_date: "2026-06-02",
    }, { hygglo_items: [{ name: "Spare stand", product_id: account.length * 1000 + (n % 12), qty: 1 }] }));
  }
  for (const account of ACCOUNTS) {
    for (let n = 0; n < 40; n++) {
      const start = iso(Date.parse("2026-07-01T00:00:00Z") + n * DAY);
      reservations.push(held(`future-${account}-${n}`, "item-f", {
        account_slug: account, start_date: start, end_date: iso(Date.parse(`${start}T00:00:00Z`) + 3 * DAY),
        return_date: iso(Date.parse(`${start}T00:00:00Z`) + 3 * DAY),
      }, { hygglo_items: [{ name: "Future", product_id: account.length * 1000 + (n % 12), qty: 1 }] }));
    }
  }
  for (let n = 0; n < 120; n++) {
    reservations.push(held(`finished-${n}`, "item-f", {
      account_slug: ACCOUNTS[n % ACCOUNTS.length], start_date: "2023-02-01", end_date: "2023-02-04", return_date: "2023-02-04",
    }));
  }
  const demand = (id: string, account: string, itemId: string, name: string, extra: Record<string, unknown> = {}) => ({
    _id: id, _creationTime: 5000 + id.length, status: "cancelled", account_slug: account, is_obsolete: true,
    obsolete_reason: "owner_denied", start_date: "2026-06-01", end_date: "2026-06-03", net_to_owner_gbp: 25,
    resolved_items: [{ item_id: itemId, item_name_canonical: name, qty: 1 }],
    ...extra,
  });
  reservations.push(
    demand("lost-a", "dbcinema", "item-a", "Blocked body"),
    demand("lost-b", "leo", "item-b", "Blocked lens"),
    demand("lost-c", "diogo", "item-c", "Blocked light"),
    demand("lost-d", "dbcinema_web", "item-d", "Blocked mic"),
    demand("marketing", "dbcinema", "item-m", "Listed only", { net_to_owner_gbp: 18 }),
    demand("walked", "leo", "item-f", "Spare stand", {
      obsolete_reason: "renter_cancelled", gross_paid_gbp: 0, net_to_owner_gbp: 0,
      hygglo_items: [{ name: "Walked kit", product_id: 4242, qty: 1 }],
    }),
  );
  products.push({
    _id: "ctx-walked", _creationTime: 9, account_slug: "leo", product_id: 4242, name: "Walked kit",
    description: "Walked listing", master_item_id: items[5]._id, projection_version: 2,
    source_product_id: "src-walked", source_last_synced_at: 1, image_urls: [],
  });
  listings.push({
    _id: "list-walked", _creationTime: 9, account_slug: "leo", product_id: 4242, description: "fallback walked",
    name: "Walked kit", is_published: true, updated_at: 1,
  });
  for (let n = 0; n < 80; n++) {
    reservations.push({
      _id: `old-cancel-${n}`, _creationTime: 8000 + n, status: "cancelled", account_slug: ACCOUNTS[n % ACCOUNTS.length],
      start_date: "2025-01-01", end_date: "2025-01-03", is_obsolete: true, obsolete_reason: "owner_denied",
      net_to_owner_gbp: 25, resolved_items: [{ item_id: "item-a", item_name_canonical: "Blocked body", qty: 1 }],
    });
  }
  const denials = [{
    _id: "denial-1", _creationTime: 1, account_id: "acc", item_name: "Blocked body", reason: "booked",
    estimated_value: 20, created_at: NOW - 10 * DAY,
  }];
  return { reservations, items, products, listings, overrides, denials };
}

function legacyConfirmed(rows: any[], from: string, to: string) {
  const confirmed = rows.filter((row) => row.status === "confirmed");
  const groups = [
    confirmed.filter((row) => row.pickup_date === undefined && row.start_date >= from && row.start_date <= to),
    confirmed.filter((row) => row.pickup_date !== undefined && row.pickup_date >= from && row.pickup_date <= to),
    confirmed.filter((row) => row.return_date !== undefined && row.return_date >= from),
    confirmed.filter((row) => row.return_date === undefined && row.end_date !== undefined && row.end_date >= from),
  ];
  const kept = new Map<string, any>();
  for (const row of groups.flat()) {
    const start = row.pickup_date ?? row.start_date;
    const end = row.return_date ?? row.end_date;
    if (!start || !end || start > to || end < from) continue;
    kept.set(row._id, row);
  }
  return { kept: [...kept.values()], reads: groups.reduce((sum, group) => sum + group.length, 0) };
}

function cancellationRows(rows: any[], cutoff: string) {
  const groups = [
    rows.filter((row) => row.is_obsolete === true && row.start_date >= cutoff),
    rows.filter((row) => row.status === "cancelled" && row.start_date >= cutoff),
    rows.filter((row) => row.status === "declined" && row.start_date >= cutoff),
  ];
  const kept = new Map(groups.flat().map((row) => [row._id, row]));
  return { kept: [...kept.values()], reads: groups.reduce((sum, group) => sum + group.length, 0) };
}

function capacityBounds(rows: any[]) {
  const dates = rows.flatMap((row) => {
    if (classifyRow(row) !== "genuine_demand" || demandValue(row) <= 0) return [];
    const start = row.pickup_date ?? row.start_date;
    const end = row.return_date ?? row.end_date;
    return start && end ? [start, end] : [];
  });
  return { from: dates.reduce((a, b) => a < b ? a : b), to: dates.reduce((a, b) => a > b ? a : b) };
}

function legacyResult(fixture: ReturnType<typeof largeFixture>, confirmed: any[], cancelled: any[]) {
  const products = fixture.products.map((row) => ({
    accountSlug: row.account_slug, productId: row.product_id, name: row.name,
    description: row.description, masterItemId: row.master_item_id,
  }));
  const allocation = canonicalListingAllocation(fixture.items as any, fixture.overrides, products, fixture.listings);
  const productIndex = buildProductIndexMap([]);
  const itemById = new Map(fixture.items.map((item) => [item._id, item]));
  const ownedOf = (row: any) => [...reservationItemUnits(row, productIndex, allocation, fixture.items as any)].filter(([id]) => {
    const item = itemById.get(id);
    return item && !item.is_marketing_only && item.status === "active" && (item.qty ?? 0) > 0;
  });
  const lost: Array<{ name: string; value: number }> = [];
  const marketing: Array<{ name: string; value: number }> = [];
  for (const row of cancelled) {
    if (classifyRow(row) !== "genuine_demand") continue;
    const value = demandValue(row);
    if (value <= 0) continue;
    const owned = ownedOf(row);
    const name = row.resolved_items?.[0]?.item_name_canonical ?? "Unknown item";
    if (owned.length === 0) { marketing.push({ name, value }); continue; }
    const start = row.pickup_date ?? row.start_date;
    const end = row.return_date ?? row.end_date;
    if (!start || !end) continue;
    const others = confirmed.filter((candidate) => candidate._id !== row._id);
    let fullyBooked = false;
    let lostName = "";
    for (const [id, qty] of owned) {
      const total = itemById.get(id)?.qty ?? 0;
      let peak = 0;
      const first = Date.parse(`${start}T00:00:00Z`);
      const last = Date.parse(`${end}T00:00:00Z`);
      for (let t = first, n = 0; t <= last && n < 45; t += DAY, n += 1) {
        const date = new Date(t).toISOString().slice(0, 10);
        peak = Math.max(peak, bookedUnitsOnDate(others, id as any, date, { productIndex, overrides: allocation, inventory: fixture.items as any }));
      }
      if (total - peak < (qty as number)) { fullyBooked = true; lostName = itemById.get(id)?.name_canonical ?? name; break; }
    }
    if (fullyBooked) lost.push({ name: lostName || name, value });
  }
  const denialNet = parseFloat((fixture.denials[0].estimated_value * OWNER_SHARE).toFixed(2));
  lost.push({ name: "Blocked body", value: denialNet });
  const sum = (rows: Array<{ value: number }>) => parseFloat(rows.reduce((total, row) => total + row.value, 0).toFixed(2));
  return { totalMissed: sum(lost), missedMarketingTotal: sum(marketing), denialTotal: denialNet, lostCount: lost.length };
}

afterEach(() => { vi.useRealTimers(); });

describe("all-accounts 90-day missed revenue reads", () => {
  it("models Convex index ordering for absent, null and string values", async () => {
    const { db } = database({ reservations: [
      { _id: "missing", status: "confirmed", return_date: "2026-10-10" },
      { _id: "null", status: "confirmed", return_date: "2026-10-10", pickup_date: null },
      { _id: "before", status: "confirmed", return_date: "2026-10-10", pickup_date: "2026-09-01" },
      { _id: "after", status: "confirmed", return_date: "2026-10-10", pickup_date: "2026-10-01" },
    ] });
    const query = () => db.query("reservations").withIndex("by_status_return_pickup", (q: any) =>
      q.eq("status", "confirmed").eq("return_date", "2026-10-10").lte("pickup_date", "2026-09-30"));
    expect((await query().collect()).map((row: any) => row._id)).toEqual(["missing", "null", "before"]);
    const defined = await db.query("reservations").withIndex("by_status_return_pickup", (q: any) =>
      q.eq("status", "confirmed").eq("return_date", "2026-10-10").gt("pickup_date", undefined).lte("pickup_date", "2026-09-30")).collect();
    expect(defined.map((row: any) => row._id)).toEqual(["null", "before"]);
  });

  it("keeps cross-account overlaps while skipping future rows with missing pickup", async () => {
    const base = { status: "confirmed", is_obsolete: false, _creationTime: 1 };
    const reservations = [
      { ...base, _id: "return-missing", account_slug: "leo", start_date: "2026-09-01", return_date: "2026-10-10" },
      { ...base, _id: "return-null", account_slug: "dbcinema", start_date: "2026-09-02", pickup_date: null, return_date: "2026-10-10" },
      { ...base, _id: "return-negotiated", account_slug: "diogo", start_date: "2026-10-05", pickup_date: "2026-09-10", return_date: "2026-10-10" },
      { ...base, _id: "return-pickup-only", account_slug: "dbcinema_web", pickup_date: "2026-09-11", return_date: "2026-10-10" },
      { ...base, _id: "return-after", account_slug: "leo", start_date: "2026-09-01", pickup_date: "2026-10-01", return_date: "2026-10-10" },
      { ...base, _id: "return-future-missing", account_slug: "leo", start_date: "2026-10-02", return_date: "2026-10-10" },
      { ...base, _id: "end-missing", account_slug: "diogo", start_date: "2026-09-03", end_date: "2026-10-11" },
      { ...base, _id: "end-negotiated", account_slug: "dbcinema_web", start_date: "2026-10-05", pickup_date: "2026-09-12", end_date: "2026-10-11" },
      { ...base, _id: "end-future-missing", account_slug: "dbcinema", start_date: "2026-10-02", end_date: "2026-10-11" },
    ];
    const { db, reads } = database({ reservations });
    const rows = await confirmedForDemandWindow({ db } as any, "2026-09-01", "2026-09-30");
    const previous = database({ reservations }, { previousTailRanges: true });
    const previousRows = await confirmedForDemandWindow({ db: previous.db } as any, "2026-09-01", "2026-09-30");
    expect(rows.map((row) => row._id)).toEqual(previousRows.map((row) => row._id));
    expect(rows.map((row) => String(row._id)).sort()).toEqual([
      "end-missing", "end-negotiated", "return-missing", "return-negotiated", "return-null", "return-pickup-only",
    ]);
    const tailReads = reads.filter((read) => read.index === "by_status_return_pickup" || read.index === "by_status_open_end_pickup");
    expect(tailReads.flatMap((read) => read.ids)).not.toContain("return-future-missing");
    expect(tailReads.flatMap((read) => read.ids)).not.toContain("end-future-missing");
    expect(tailReads.flatMap((read) => read.ids)).not.toContain("return-missing");
    expect(tailReads.flatMap((read) => read.ids)).not.toContain("end-missing");
  });

  it("preserves every result field for 30/90 days across all account scopes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const fixture = largeFixture();
    const tables = {
      reservations: fixture.reservations,
      items: fixture.items,
      hygglo_product_context: fixture.products,
      hygglo_products: [],
      online_listings: fixture.listings,
      listing_resolution_override: fixture.overrides,
      hygglo_product_index: [],
      denial_records: fixture.denials,
      accounts: ACCOUNTS.map((slug, index) => ({ _id: index === 0 ? "acc" : `acc-${slug}`, slug })),
      pricing_catalog: [],
    };
    for (const account of [null, ...ACCOUNTS]) {
      for (const days of [30, 90]) {
        const previous = database(tables, { previousTailRanges: true });
        const optimized = database(tables);
        const expected = await computeMissedRevenue({ db: previous.db } as any, account, days);
        const actual = await computeMissedRevenue({ db: optimized.db } as any, account, days);
        expect(actual, `scope ${account ?? "all"}, ${days} days`).toEqual(expected);
        const readCount = (reads: Read[]) => reads.filter((read) => read.table === "reservations").reduce((n, read) => n + read.count, 0);
        expect(readCount(optimized.reads)).toBeLessThanOrEqual(readCount(previous.reads));
        if (account === null && days === 90) {
          console.log(JSON.stringify({ previousReservationReads: readCount(previous.reads), optimizedReservationReads: readCount(optimized.reads) }));
          expect(readCount(optimized.reads)).toBeLessThan(readCount(previous.reads));
        }
      }
    }
  });

  it("matches the live computation and skips future confirmed rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const fixture = largeFixture();
    const cutoff = iso(NOW - 90 * DAY);
    const cancellations = cancellationRows(fixture.reservations, cutoff);
    const bounds = capacityBounds(cancellations.kept);
    const legacy = legacyConfirmed(fixture.reservations, bounds.from, bounds.to);
    const legacyKeys = reservedListingKeys([...legacy.kept, ...cancellations.kept]);
    const before = {
      reservations: legacy.reads + cancellations.reads,
      listings: legacyKeys.length,
      context: legacyKeys.length,
    };

    const { db, reads } = database({
      reservations: fixture.reservations,
      items: fixture.items,
      hygglo_product_context: fixture.products,
      hygglo_products: [],
      online_listings: fixture.listings,
      listing_resolution_override: fixture.overrides,
      hygglo_product_index: [],
      denial_records: fixture.denials,
      accounts: [],
      pricing_catalog: [],
    });
    const result = await computeMissedRevenue({ db } as any, null, 90);
    const expected = legacyResult(fixture, legacy.kept, cancellations.kept);
    const reservationReads = reads.filter((read) => read.table === "reservations");
    const after = {
      reservations: reservationReads.reduce((sum, read) => sum + read.count, 0),
      listings: reads.filter((read) => read.table === "online_listings").reduce((sum, read) => sum + read.count, 0),
      context: reads.filter((read) => read.table === "hygglo_product_context").reduce((sum, read) => sum + read.count, 0),
    };
    const readIds = new Set(reservationReads.flatMap((read) => read.ids));
    console.log(JSON.stringify({ before, after, bounds, totalMissed: result.totalMissed, queries: reads.length }));

    expect(result.totalMissed).toBe(112.8);
    expect(result.missedMarketingTotal).toBe(18);
    expect(result.totalMissed).toBe(expected.totalMissed);
    expect(result.missedMarketingTotal).toBe(expected.missedMarketingTotal);
    expect(result.denialTotal).toBe(expected.denialTotal);
    expect(result.lostItems.map((item) => item.itemName).sort()).toEqual(
      ["Blocked body", "Blocked lens", "Blocked light", "Blocked mic"].sort(),
    );
    expect(after.reservations).toBeLessThan(before.reservations);
    expect(after.listings).toBeLessThan(before.listings);
    expect(after.context).toBeLessThan(before.context);
    const futureReads = reservationReads.flatMap((read) => read.ids.filter((id) => id.startsWith("future-")));
    expect(futureReads).toHaveLength(1);
    expect([...readIds].some((id) => id.startsWith("finished-") || id.startsWith("old-cancel-"))).toBe(false);
    expect(readIds.has("tail-return")).toBe(true);
    expect(readIds.has("tail-anomaly")).toBe(true);
    expect(readIds.has("tail-end")).toBe(true);
  });

  it("keeps a years-long overlap without probing every empty day", async () => {
    const longOverlap = {
      _id: "years", status: "confirmed", is_obsolete: false, account_slug: "leo",
      start_date: "2020-01-01", end_date: "2028-01-02", return_date: "2028-01-01",
    };
    const distant = [90, 200, 500].map((days) => ({
      _id: `far-${days}`, status: "confirmed", is_obsolete: false, account_slug: "dbcinema",
      start_date: iso(Date.parse("2026-10-01T00:00:00Z") + days * DAY),
      end_date: iso(Date.parse("2026-10-04T00:00:00Z") + days * DAY),
      return_date: iso(Date.parse("2026-10-04T00:00:00Z") + days * DAY),
    }));
    const { db, reads } = database({ reservations: [longOverlap, ...distant] });
    const rows = await confirmedForDemandWindow({ db } as any, "2026-09-01", "2026-09-30");
    const dayProbes = reads.filter((read) => read.index === "by_status_return_start");
    expect(rows.map((row) => String(row._id))).toEqual(["years"]);
    expect(dayProbes.length).toBeLessThan(12);
    expect(dayProbes.reduce((sum, read) => sum + read.count, 0)).toBe(1);
  });
});
