import { describe, expect, it, vi } from "vitest";

vi.mock("./auth", () => ({ authComponent: { safeGetAuthUser: vi.fn() } }));

import { getActiveVerificationStates, getActiveWebsiteBookingGroups, getStatsDrawerData, getRentalHeadlineStats } from "./dashboard";
import { authComponent } from "./auth";
import * as headlineOrder from "./lib/confirmed_headline_order";
import { confirmedForDemandWindow } from "./lib/missed_revenue";

type FilterSet = Record<string, Array<{ op: string; value: unknown }>>;

function makeEmptyContext(reservationRows: any[] = [], insuranceClaimRows: any[] = [], stockReviews: any[] = [], options: { legacyWeeklyCutoff?: string } = {}) {
  const reservationReads: Array<{ index: string; filters: FilterSet }> = [];
  const collectedReads: Array<{ table: string; index: string; filters: FilterSet }> = [];
  const reservationReturned: Array<{ index: string; filters: FilterSet; count: number }> = [];
  const db = {
    query(table: string) {
      let index = "table_scan";
      const filters: FilterSet = {};
      const builder = {
        eq(field: string, value: unknown) {
          (filters[field] ??= []).push({ op: "eq", value });
          return builder;
        },
        gte(field: string, value: unknown) {
          (filters[field] ??= []).push({ op: "gte", value });
          return builder;
        },
        lte(field: string, value: unknown) {
          (filters[field] ??= []).push({ op: "lte", value });
          return builder;
        },
        lt(field: string, value: unknown) {
          (filters[field] ??= []).push({ op: "lt", value });
          return builder;
        },
        gt(field: string, value: unknown) {
          (filters[field] ??= []).push({ op: "gt", value });
          return builder;
        },
      };
      const query = {
        withIndex(name: string, range?: (q: typeof builder) => unknown) {
          index = name;
          range?.(builder);
          return query;
        },
        withSearchIndex(name: string, range?: (q: typeof builder) => unknown) {
          index = name;
          range?.(builder);
          return query;
        },
        filter() { return query; },
        order() { return query; },
        async collect() {
          collectedReads.push({ table, index, filters: structuredClone(filters) });
          if (table === "reservations") reservationReads.push({ index, filters: structuredClone(filters) });
          if (table === "insurance_claims") return insuranceClaimRows;
          if (table === "website_stock_review_alerts") return stockReviews;
          if (table !== "reservations") return [];
          const legacyWeekly = index === "by_account_obsolete_start" && options.legacyWeeklyCutoff !== undefined &&
            filters.start_date?.some(entry => entry.value === options.legacyWeeklyCutoff);
          const compare = (a: any, b: any) => a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a < b ? -1 : 1;
          const matches = reservationRows.filter((row) => Object.entries(filters).every(([field, entries]) =>
            legacyWeekly && field === "account_slug" ? true : entries.every(({ op, value }) => op === "eq" ? row[field] === value
              : op === "gte" ? compare(row[field], value) >= 0
              : op === "lte" ? compare(row[field], value) <= 0
              : op === "gt" ? compare(row[field], value) > 0 : compare(row[field], value) < 0),
          ));
          reservationReturned.push({ index, filters: structuredClone(filters), count: matches.length });
          const dates = index.includes("pickup_date") ? ["pickup_date", "start_date"]
            : index.includes("return_date") ? ["return_date"]
            : index.includes("end_date") ? ["end_date"] : ["start_date"];
          return matches.sort((a, b) => {
            for (const field of dates) {
              if (a[field] === b[field]) continue;
              if (a[field] === undefined) return -1;
              if (b[field] === undefined) return 1;
              return a[field] < b[field] ? -1 : 1;
            }
            return a._creationTime - b._creationTime;
          });
        },
        async first() { return null; },
        async unique() { return null; },
        async take(limit: number) { return (await query.collect()).slice(0, limit); },
        async paginate() { return { page: [], isDone: true, continueCursor: "" }; },
      };
      return query;
    },
    async get() { return null; },
  };
  return { ctx: { db } as any, reservationReads, collectedReads, reservationReturned };
}

describe("cached verification rows in Active Rentals", () => {
  const pending = {
    account_slug: "dbcinema_web",
    status: "pending_review",
    booking_status: "pending_verification",
    order_step: "VERIFIED",
  };
  const resolve = (rows: Record<string, unknown>, reservationIds: string[], accountSlug: string | null = "dbcinema_web") => {
    const get = vi.fn(async (id: string) => rows[id] ?? null);
    const result = (getActiveVerificationStates as any)._handler({ db: { get } }, { accountSlug, reservationIds });
    return { get, result };
  };

  it("uses the current booking lifecycle and preserves every live verification path", async () => {
    const rows = {
      replied: { ...pending, last_sender: "owner" },
      resubmit: { ...pending, site_verification: { status: "requires_input" } },
      review: { ...pending, site_verification: { status: "manual_review" } },
      documents_approved: { ...pending, site_verification: { status: "verified", documentsApproved: true, approved: false } },
      legacy: { ...pending, booking_status: undefined },
      cancelled: { ...pending, status: "cancelled", booking_status: "cancelled" },
      confirmed: { ...pending, status: "confirmed", booking_status: "confirmed" },
      completed: { ...pending, status: "completed", booking_status: "returned" },
      obsolete: { ...pending, is_obsolete: true },
      failed: { ...pending, order_step: "VERIFICATION_FAILED" },
      site_cancelled: { ...pending, booking_status: "cancelled" },
      other_account: { ...pending, account_slug: "leo", booking_status: "pending_review" },
    };
    const expected = ["cancelled", "confirmed", "completed", "obsolete", "failed", "site_cancelled", "other_account", "deleted"];
    const { get, result } = resolve(rows, [...Object.keys(rows), "deleted", "cancelled", "replied"]);
    expect((await result).filter((row: any) => !row.pending).map((row: any) => row.reservationId)).toEqual(expected);
    expect(get).toHaveBeenCalledTimes(Object.keys(rows).length + 1);
    await expect(resolve(rows, ["other_account", "cancelled"], null).result).resolves.toEqual([
      { reservationId: "other_account", pending: true, website: null },
      { reservationId: "cancelled", pending: false },
    ]);
  });

  it("refreshes the physical kit and clears it after release while the booking is still pending", async () => {
    const booking = {
      ...pending,
      site_item_windows: [{ item_id: "fx3", qty: 2, start: Date.UTC(2035, 0, 1, 10), end: Date.UTC(2035, 0, 2, 18) }],
      expanded_items: [{ item_id: "fx3", item_name_canonical: "Sony FX3", qty: 2 }],
      image_hints: [{ item_name: "Sony FX3", image_url: "/fx3.jpg", source: "manual_override" }],
      site_verification: { status: "requires_input", approved: false, documentsApproved: false, sessionId: "private-fixture" },
    };
    const held = await resolve({ booking }, ["booking"]).result;
    expect(held).toMatchObject([{
      reservationId: "booking", pending: true,
      website: {
        items: ["Sony FX3"], item_names_summary: "Sony FX3 ×2", photo_url: "/fx3.jpg",
        site_verification: { status: "requires_input", documentsApproved: false, approved: false },
      },
    }]);
    expect(held[0].website.site_verification).not.toHaveProperty("sessionId");

    const released = { ...booking, site_item_windows: [], site_verification: { ...booking.site_verification, status: "rejected" } };
    await expect(resolve({ booking: released }, ["booking"]).result).resolves.toEqual([{
      reservationId: "booking", pending: true,
      website: {
        authoritative_website_kit: true, items: [], item_names_summary: "No equipment reserved",
        item_image_tiles: [], item_tiles: [], extra_text_items: [], photo_url: null, master_image_url: null,
        pickup_date: null, pickup_method: null, pickup_time: null,
        return_date: null, return_method: null, return_time: null, website_handover_period_count: 0,
        site_stock_review: false, site_verification: { status: "rejected", documentsApproved: false, approved: false },
      },
    }]);
  });

  it("bounds its point reads to the active drawer's 30 rows", async () => {
    const ids = Array.from({ length: 30 }, (_, index) => String(index));
    const maximum = resolve({}, ids);
    await expect(maximum.result).resolves.toEqual(ids.map((reservationId) => ({ reservationId, pending: false })));
    expect(maximum.get).toHaveBeenCalledTimes(30);
    const overLimit = resolve({}, [...ids, "overflow"]);
    await expect(overLimit.result).rejects.toThrow("Too many Active Rentals verification rows");
    expect(overLimit.get).not.toHaveBeenCalled();
  });
});

describe("owner Active Rentals Website booking groups", () => {
  const day = Date.UTC(2026, 11, 12);
  const window = (pickupTime: string | null, returnTime: string | null, extra: Record<string, unknown> = {}) => ({
    item_id: "unit", qty: 1, start: day, end: day, pickupTime, returnTime, ...extra,
  });
  const booking = (id: string, windows: unknown[], fields: Record<string, unknown> = {}) => ({
    _id: id, _creationTime: 1, hygglo_order_id: id, account_slug: "dbcinema_web", status: "confirmed",
    booking_status: "confirmed", order_step: "BOOKED_AFTER_VERIFIED", renter_name: "Same Name",
    start_date: "2026-12-12", end_date: "2026-12-12", site_verification: { accountId: "private-account" },
    site_item_windows: windows, ...fields,
  });
  function fixture(rows: Record<string, unknown>[]) {
    const lookup = vi.fn(async (id: string) => rows.find(row => row._id === id) ?? null);
    const ctx = { auth: { getUserIdentity: vi.fn(async () => ({ issuer: "https://owner.example.invalid", subject: "owner" })) },
      db: { get: lookup, query: vi.fn(() => ({ first: async () => ({ auth_user_id: "owner" }) })) } };
    return { ctx, lookup };
  }
  it("groups only overlapping signed periods of the same linked Website account across lifecycle stages", async () => {
    vi.stubEnv("CONVEX_SITE_URL", "https://owner.example.invalid");
    vi.mocked(authComponent.safeGetAuthUser).mockResolvedValue({ _id: "owner" } as never);
    try {
      const rows = [
        booking("body", [window("09:00", "11:00"), window("17:00", "18:00")]),
        booking("lens", [window("10:00", "11:30")], { booking_status: "active", order_step: "DELIVERED" }),
        booking("pending", [window("11:00", "12:00")], { status: "pending_review", booking_status: "pending_verification", order_step: "VERIFIED" }),
        booking("gap", [window("14:00", "16:00")]),
        booking("touching", [window("12:00", "13:00")]),
        booking("other-account", [window("10:00", "11:00")], { site_verification: { accountId: "other-private-account" } }),
        booking("guest", [window("10:00", "11:00")], { site_verification: null }),
        booking("unknown", [window("10:00", null)]),
        booking("returned", [window("10:00", "11:00")], { status: "completed", booking_status: "returned" }),
        booking("hygglo", [window("10:00", "11:00")], { account_slug: "dbcinema" }),
        booking("buffered", [window("19:00", "20:00", { start: day + 19 * 3600000, end: day + 21 * 3600000, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 })]),
        booking("after-buffered-return", [window("20:15", "20:45")]),
      ];
      const { ctx, lookup } = fixture(rows);
      const ids = [...rows.map(row => row._id), "body"];
      const groups = await (getActiveWebsiteBookingGroups as any)._handler(ctx, { reservationIds: ids });
      expect(groups).toEqual([["body", "lens", "pending"]]);
      expect(lookup).toHaveBeenCalledTimes(rows.length);
      expect(JSON.stringify(groups)).not.toContain("private-account");
    } finally { vi.unstubAllEnvs(); vi.mocked(authComponent.safeGetAuthUser).mockReset(); }
  });
  it("rejects anonymous grouping before reading any booking even when general Manager access is open", async () => {
    vi.stubEnv("RENTAL_MANAGER_ACCESS", "open");
    try {
      const { ctx, lookup } = fixture([]);
      ctx.auth.getUserIdentity = vi.fn(async () => null) as never;
      await expect((getActiveWebsiteBookingGroups as any)._handler(ctx, { reservationIds: ["rent1", "rent2"] })).rejects.toThrow("OWNER_AUTH_REQUIRED");
      expect(lookup).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("getStatsDrawerData reservation read sharing", () => {
  it.each([true, false])("keeps full scoped output and undated/old rows while reducing weekly reads (bypass=%s)", async bypass => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2027-01-02T12:00:00Z"));
    try {
      const when = Date.now() - 86_400_000;
      const row = (id: string, account_slug: string, start_date: string | undefined, net: number, creation: number) => ({
        _id: id, _creationTime: creation, account_slug, start_date, status: "cancelled", is_obsolete: true,
        order_step: "CANCELED", hygglo_order_id: id, hygglo_system_signal: "renter_cancelled",
        obsolete_at: when, net_to_owner_gbp: net,
      });
      const rows = [
        row("leo-recent", "leo", "2026-03-01", 10, 1),
        row("leo-boundary", "leo", "2026-01-02", 20, 2),
        row("leo-old", "leo", "2025-12-31", 30, 3),
        row("leo-undated", "leo", undefined, 40, 4),
        row("other-recent", "diogo", "2026-03-01", 100, 5),
        row("other-old", "dbcinema", "2024-12-31", 200, 6),
        row("other-undated", "diogo", undefined, 300, 7),
      ];
      const candidate = makeEmptyContext(rows);
      // Simulate the old global indexes + post-filter at the real handler's
      // weekly read boundary; all other paths and returned objects are shared.
      const legacy = makeEmptyContext(rows, [], [], { legacyWeeklyCutoff: "2026-01-02" });
      const args = { accountSlug: "leo", _bypassMv: bypass };
      const actual = await (getStatsDrawerData as any)._handler(candidate.ctx, args);
      const expected = await (getStatsDrawerData as any)._handler(legacy.ctx, args);
      expect(actual).toEqual(expected);
      expect(actual.missed_revenue.operational_losses).toMatchObject({ renter_cancelled_pending_count: 4, expected_rent_lost_gbp: 100 });
      const weekly = (f: typeof candidate) => f.reservationReturned.filter(read =>
        read.index === "by_account_obsolete_start" && read.filters.start_date?.some(entry => entry.value === "2026-01-02"));
      expect(weekly(candidate)).toHaveLength(2);
      expect(weekly(candidate).reduce((n, read) => n + read.count, 0)).toBe(4);
      expect(weekly(legacy).reduce((n, read) => n + read.count, 0)).toBe(7);
      expect(weekly(candidate).map(read => read.filters.start_date[0].op)).toEqual(["gte", "lt"]);
    } finally { vi.useRealTimers(); }
  });

  it("retains global weekly reads for the all-account view", async () => {
    const f = makeEmptyContext();
    await (getStatsDrawerData as any)._handler(f.ctx, { accountSlug: null, _bypassMv: true });
    const weekly = f.reservationReads.filter(read => read.index === "by_is_obsolete_start_date" && read.filters.is_obsolete?.some(entry => entry.value === true));
    expect(weekly.some(read => read.filters.start_date?.some(entry => entry.op === "gte"))).toBe(true);
    expect(weekly.some(read => read.filters.start_date?.some(entry => entry.op === "lt"))).toBe(true);
  });
  it.each([null, "dbcinema"] as const)("reads each %s reservation once by its effective date", async (accountSlug) => {
    const { ctx, reservationReads } = makeEmptyContext();

    await (getStatsDrawerData as any)._handler(ctx, {
      accountSlug,
      _bypassMv: true,
    });

    const effectiveDateIndex = accountSlug ? "by_account_status_pickup_date" : "by_status_pickup_date";
    const statusReads = (status: string) => reservationReads.filter(({ index, filters }) =>
      index === effectiveDateIndex && filters.status?.some((entry) => entry.value === status),
    );
    const projectionStart = new Date();
    projectionStart.setDate(1);
    projectionStart.setMonth(projectionStart.getMonth() - 3);
    const projectionStartIso = projectionStart.toISOString().slice(0, 10);
    const monthEnd = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0)
      .toISOString().slice(0, 10);
    const confirmedReads = statusReads("confirmed");
    const completedReads = statusReads("completed");
    const confirmedPickupWindow = confirmedReads.filter(({ filters }) =>
      filters.pickup_date?.some((entry) => entry.op === "gte" && entry.value === projectionStartIso),
    );
    const confirmedStartFallback = confirmedReads.filter(({ filters }) =>
      filters.pickup_date?.some((entry) => entry.op === "eq" && entry.value === undefined) &&
      filters.start_date?.some((entry) => entry.op === "gte" && entry.value === projectionStartIso),
    );
    const completedPickupWindow = completedReads.filter(({ filters }) =>
      filters.pickup_date?.some((entry) => entry.op === "gte" && entry.value === projectionStartIso),
    );
    const completedStartFallback = completedReads.filter(({ filters }) =>
      filters.pickup_date?.some((entry) => entry.op === "eq" && entry.value === undefined) &&
      filters.start_date?.some((entry) => entry.op === "gte" && entry.value === projectionStartIso),
    );

    expect(confirmedPickupWindow).toHaveLength(1);
    expect(confirmedStartFallback).toHaveLength(1);
    expect(confirmedPickupWindow[0].filters.pickup_date).not.toContainEqual(
      expect.objectContaining({ op: "lte" }),
    );
    expect(confirmedStartFallback[0].filters.start_date).not.toContainEqual(
      expect.objectContaining({ op: "lte" }),
    );
    expect(completedPickupWindow).toHaveLength(1);
    expect(completedStartFallback).toHaveLength(1);
    expect(completedPickupWindow[0].filters.pickup_date).toContainEqual({ op: "lte", value: monthEnd });
    expect(completedStartFallback[0].filters.start_date).toContainEqual({ op: "lte", value: monthEnd });
  });

  it("uses blacklist indexes and avoids scanning the audit history", async () => {
    const { ctx, collectedReads } = makeEmptyContext();

    await (getStatsDrawerData as any)._handler(ctx, {
      accountSlug: null,
      _bypassMv: true,
    });

    const renterIndexes = collectedReads
      .filter(({ table }) => table === "renters")
      .map(({ index }) => index)
      .sort();
    expect(renterIndexes).toEqual(["by_blacklist", "by_blacklisted"]);

    // No reservation in the four-month attribution window has a decision in
    // this fixture, so no historical audit rows should be read at all.
    expect(collectedReads.filter(({ table }) => table === "ai_decision_audit")).toEqual([]);
  });
});

function reservation(
  id: string,
  dates: { start_date: string; pickup_date?: string; end_date: string; return_date?: string },
) {
  return { _id: id, status: "confirmed", ...dates } as any;
}

describe("missed-revenue capacity reservation reads", () => {
  it("uses negotiated dates first and reads source-date fallbacks only when absent", async () => {
    const negotiatedDates = reservation("pickup-return", {
      start_date: "2026-09-10",
      pickup_date: "2026-09-12",
      end_date: "2026-10-10",
      return_date: "2026-10-12",
    });
    const sourceDates = reservation("start-end", {
      start_date: "2026-09-18",
      end_date: "2026-10-04",
    });
    const returnOnly = reservation("return-only", {
      start_date: "2026-08-12",
      pickup_date: "2026-08-14",
      end_date: "2026-10-01",
      return_date: "2026-10-03",
    });
    const endOnly = reservation("end-only", {
      start_date: "2026-08-15",
      end_date: "2026-10-05",
    });
    const future = reservation("future", {
      start_date: "2026-11-01",
      pickup_date: "2026-11-01",
      end_date: "2026-11-05",
      return_date: "2026-11-04",
    });
    const stored = [negotiatedDates, sourceDates, returnOnly, endOnly, future];

    const reads: Array<{ index: string; filters: FilterSet; ids: string[] }> = [];
    const ctx = {
      db: {
        query() {
          let index = "table_scan";
          const filters: FilterSet = {};
          let direction: "asc" | "desc" = "asc";
          const builder = {
            eq(field: string, value: unknown) {
              (filters[field] ??= []).push({ op: "eq", value });
              return builder;
            },
            gt(field: string, value: unknown) {
              (filters[field] ??= []).push({ op: "gt", value });
              return builder;
            },
            gte(field: string, value: unknown) {
              (filters[field] ??= []).push({ op: "gte", value });
              return builder;
            },
            lte(field: string, value: unknown) {
              (filters[field] ??= []).push({ op: "lte", value });
              return builder;
            },
          };
          const matching = () => stored.filter((row) => Object.entries(filters).every(([field, entries]) =>
            entries.every(({ op, value }) => {
              const cell = row[field];
              if (op === "eq") return cell === value;
              // Convex orders missing values before null and stored strings.
              const cmp = cell === value ? 0
                : cell === undefined ? -1 : value === undefined ? 1
                : cell === null ? -1 : value === null ? 1
                : cell < (value as string | number) ? -1 : 1;
              if (op === "gt") return cmp > 0;
              if (op === "gte") return cmp >= 0;
              return cmp <= 0;
            })));
          const query = {
            withIndex(name: string, range?: (q: typeof builder) => unknown) {
              index = name;
              range?.(builder);
              return query;
            },
            order(next: "asc" | "desc") {
              direction = next;
              return query;
            },
            async collect() {
              const rows = matching();
              reads.push({ index, filters: structuredClone(filters), ids: rows.map((row) => String(row._id)) });
              return rows;
            },
            async first() {
              const fields = index.includes("end_date") ? ["end_date"] : index.includes("return_date") ? ["return_date"] : ["start_date"];
              const ordered = [...matching()].sort((a, b) => {
                for (const field of fields) {
                  if (a[field] === b[field]) continue;
                  if (a[field] === undefined) return -1;
                  if (b[field] === undefined) return 1;
                  return a[field] < b[field] ? -1 : 1;
                }
                return 0;
              });
              const row = (direction === "desc" ? ordered.at(-1) : ordered[0]) ?? null;
              reads.push({ index, filters: structuredClone(filters), ids: row ? [String(row._id)] : [] });
              return row;
            },
          };
          return query;
        },
      },
    } as any;

    const rows = await confirmedForDemandWindow(ctx, "2026-09-01", "2026-09-30");

    expect(rows.map((row) => String(row._id)).sort()).toEqual([
      "end-only",
      "pickup-return",
      "return-only",
      "start-end",
    ]);
    expect(reads.filter(({ index }) => index === "by_status_pickup_date")).toHaveLength(2);
    expect(reads.find(({ index, filters }) =>
      index === "by_status_pickup_date" &&
      filters.pickup_date?.some(({ op, value }) => op === "eq" && value === undefined),
    )?.filters.start_date).toEqual([
      { op: "gte", value: "2026-09-01" },
      { op: "lte", value: "2026-09-30" },
    ]);
    expect(reads.find(({ index, filters }) => index === "by_status_return_end_date" && filters.end_date?.some(({ op }) => op === "lte"))?.filters)
      .toEqual({
        status: [{ op: "eq", value: "confirmed" }],
        return_date: [{ op: "eq", value: undefined }],
        end_date: [{ op: "gte", value: "2026-09-01" }, { op: "lte", value: "2026-09-30" }],
      });
    const openReturn = reads.find(({ index, filters }) =>
      index === "by_status_return_date" &&
      filters.return_date?.some(({ op, value }) => op === "gte" && value === "2026-09-01") &&
      !filters.return_date?.some(({ op }) => op === "lte"));
    expect(openReturn).toBeUndefined();
    const futureReads = reads.filter(({ ids }) => ids.includes("future"));
    expect(futureReads.map(({ index }) => index)).toEqual(["by_status_return_date"]);
  });
});


describe("actual headline handler reuses confirmed pickup rows", () => {
  it("shows a bounded stock-review count without exposing booking identifiers", async () => {
    const reviews = Array.from({ length: 22 }, (_, i) => ({ bookingId: `private-${i}`, updatedAt: i }));
    const { ctx } = makeEmptyContext([], [], reviews);
    const result = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: null });
    expect(result.website_stock_review).toEqual({ count: 20, hasMore: true });
    expect(JSON.stringify(result.website_stock_review)).not.toContain('private-');
    const other = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: 'leo' });
    expect(other.website_stock_review).toEqual({ count: 0, hasMore: false });
  });
  it("keeps exact website handover endpoints consistent across live and cached Active Rentals", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const row = {
        _id: "website-differing-clocks", hygglo_order_id: "website-periods", _creationTime: 1,
        status: "confirmed", booking_status: "confirmed", order_step: "BOOKED_AFTER_VERIFIED", account_slug: "dbcinema_web",
        start_date: "2026-12-12", end_date: "2026-12-16", pickup_date: "2026-12-12", return_date: "2026-12-16",
        pickup_time: "15:00", return_time: "18:00", pickup_method: "delivery", return_method: "collection",
        items: [{ item_name: "Sony FX3", qty: 1 }, { item_name: "GM Lens", qty: 1 }],
        expanded_items: [
          { item_id: "camera", item_name_canonical: "Sony FX3", qty: 1 },
          { item_id: "lens", item_name_canonical: "GM Lens", qty: 1 },
        ],
        site_item_windows: [
          { item_id: "camera", qty: 1, start: Date.UTC(2026, 11, 12), end: Date.UTC(2026, 11, 13), pickupTime: "09:00", returnTime: "18:00" },
          { item_id: "lens", qty: 1, start: Date.UTC(2026, 11, 15), end: Date.UTC(2026, 11, 16), pickupTime: "15:00", returnTime: "21:00" },
        ],
      };
      const expected = {
        pickup_date: "2026-12-12", pickup_time: "09:00", return_date: "2026-12-16", return_time: "21:00",
        pickup_method: "delivery", return_method: "collection", website_handover_period_count: 2,
      };
      const displayedRows = async (booking: any) => {
        const { ctx } = makeEmptyContext([booking]);
        const headline = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: null });
        const snapshot = await (getStatsDrawerData as any)._handler(ctx, { accountSlug: null, _bypassMv: true });
        return [headline.active.rentals[0], snapshot.active.rentals[0]];
      };
      for (const displayed of await displayedRows(row)) expect(displayed).toMatchObject(expected);

      const unknownEndpoint = {
        ...row,
        site_item_windows: [...row.site_item_windows, { ...row.site_item_windows[1], item_id: "lights", returnTime: null }],
      };
      for (const displayed of await displayedRows(unknownEndpoint)) {
        expect(displayed).toMatchObject({ ...expected, website_handover_period_count: 3, return_time: null });
      }
      for (const displayed of await displayedRows({ ...row, site_item_windows: undefined })) {
        expect(displayed).toMatchObject({ ...expected, website_handover_period_count: null, pickup_time: "15:00", return_time: "18:00" });
      }
      for (const displayed of await displayedRows({ ...row, account_slug: "leo", site_item_windows: undefined })) {
        expect(displayed).toMatchObject({ pickup_time: "15:00", return_time: "18:00" });
        expect(displayed).not.toHaveProperty("website_handover_period_count");
      }

      const pending = { ...row, status: "pending_review", booking_status: "pending_verification", order_step: "VERIFIED" };
      const { ctx } = makeEmptyContext([pending]);
      const snapshot = await (getStatsDrawerData as any)._handler(ctx, { accountSlug: null, _bypassMv: true });
      expect(snapshot.active.rentals[0]).toMatchObject({ ...expected, kind: "pending" });
      ctx.db.get = async () => pending;
      const refresh = () => (getActiveVerificationStates as any)._handler(ctx, { accountSlug: "dbcinema_web", reservationIds: [pending._id] });
      expect(await refresh()).toMatchObject([{ pending: true, website: expected }]);
      pending.site_item_windows = [];
      expect(await refresh()).toMatchObject([{ pending: true, website: { ...expected, website_handover_period_count: 0, pickup_time: null, return_time: null } }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses Website collection state for active cards and retains an unreturned old Website rental", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    try {
      const booking = (id: string, fields: Record<string, unknown> = {}) => ({
        _id: id, hygglo_order_id: id, _creationTime: 1, account_slug: "dbcinema_web", status: "confirmed",
        booking_status: "confirmed", order_step: "BOOKED_AFTER_VERIFIED", start_date: "2026-12-12", end_date: "2026-12-13",
        pickup_time: "09:00", return_time: "17:00", items: [{ item_name: "Fixture camera", qty: 1 }], ...fields,
      });
      const rows = [
        booking("uncollected"),
        booking("collected-early", { booking_status: "active", order_step: "DELIVERED", pickup_time: "18:00" }),
        booking("overdue", { booking_status: "active", order_step: "DELIVERED", start_date: "2026-05-01", end_date: "2026-05-02" }),
        booking("final-return-not-yet-due", { booking_status: "active", order_step: "DELIVERED", end_date: "2026-12-12", return_time: "09:00",
          site_item_windows: [{ item_id: "camera", qty: 1, start: Date.UTC(2026, 11, 12), end: Date.UTC(2026, 11, 12), pickupTime: "09:00", returnTime: "21:00" }] }),
        booking("returned", { booking_status: "returned", order_step: "REVIEWED", status: "completed" }),
        booking("legacy", { booking_status: undefined }),
        booking("hygglo", { account_slug: "leo", booking_status: undefined, pickup_time: "18:00" }),
      ];
      const { ctx, reservationReads } = makeEmptyContext(rows);
      const headline = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: null });
      const snapshot = await (getStatsDrawerData as any)._handler(ctx, { accountSlug: null, _bypassMv: true });
      const scoped = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: "dbcinema_web" });
      const kinds = (result: any) => Object.fromEntries(result.active.rentals.map((row: any) => [row.reservation_id, row.kind]));
      for (const result of [headline, snapshot]) {
        expect(kinds(result)).toEqual({ uncollected: "upcoming", "collected-early": "ongoing", overdue: "ongoing",
          "final-return-not-yet-due": "ongoing", legacy: "ongoing", hygglo: "upcoming" });
        expect(result.active).toMatchObject({ ongoing_count: 4, upcoming_count: 2 });
        const shown = Object.fromEntries(result.active.rentals.map((row: any) => [row.reservation_id, row]));
        expect(shown.uncollected).toMatchObject({ website_handover_attention: "pickup_not_recorded" });
        expect(shown.overdue).toMatchObject({ website_handover_attention: "return_not_recorded" });
        expect(shown["final-return-not-yet-due"]).toMatchObject({ return_time: "21:00", website_handover_attention: null });
      }
      expect(kinds(scoped)).not.toHaveProperty("hygglo");
      expect(scoped.active).toMatchObject({ ongoing_count: 4, upcoming_count: 1 });
      expect(reservationReads.filter(read => read.index === "by_account_order_step_start").slice(0, 3)).toEqual(Array.from({ length: 3 }, () => ({
        index: "by_account_order_step_start", filters: { account_slug: [{ op: "eq", value: "dbcinema_web" }], order_step: [{ op: "eq", value: "DELIVERED" }] },
      })));
    } finally { vi.useRealTimers(); }
  });

  it("uses the physical website kit and handover methods in live and snapshot drawers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const start = Date.UTC(2026, 11, 12);
      const end = Date.UTC(2026, 11, 13);
      const context = makeEmptyContext([{
        _id: "web-kit", hygglo_order_id: "website-kit", _creationTime: 1, status: "confirmed",
        booking_status: "confirmed", order_step: "BOOKED_AFTER_VERIFIED", account_slug: "dbcinema_web",
        start_date: "2026-12-12", end_date: "2026-12-13", pickup_date: "2026-12-12",
        pickup_time: "09:00", return_time: "18:00", pickup_method: "delivery", return_method: "collection",
        items: [{ item_name: "Sony FX3", qty: 2 }, { item_name: "GM Lens", qty: 1 }, { item_name: "Tripod", qty: 1 }],
        hygglo_items: [{ product_id: 42, name: "Tripod", qty: 1, image_url: "https://media.example/tripod.jpg", type: "item" }],
        expanded_items: [
          { item_id: "camera", item_name_canonical: "Sony FX3", qty: 2 },
          { item_id: "lens", item_name_canonical: "GM Lens", qty: 1 },
          { item_id: "tripod", item_name_canonical: "Tripod", qty: 1 },
        ],
        site_item_windows: [
          { item_id: "camera", qty: 2, start, end },
          { item_id: "lens", qty: 1, start, end },
          { item_id: "tripod", qty: 1, start, end },
        ],
        image_hints: [
          { item_name: "Sony FX3", image_url: "https://media.example/camera.jpg", source: "manual_override" },
          { item_name: "GM Lens", image_url: "https://media.example/lens.jpg", source: "manual_override" },
        ],
      }]);
      const headline = await (getRentalHeadlineStats as any)._handler(context.ctx, { accountSlug: null });
      const snapshot = await (getStatsDrawerData as any)._handler(context.ctx, { accountSlug: null, _bypassMv: true });
      for (const drawer of [headline.active.rentals, snapshot.active.rentals]) {
        expect(drawer).toHaveLength(1);
        expect(drawer[0]).toMatchObject({
          authoritative_website_kit: true,
          pickup_method: "delivery", return_method: "collection",
          pickup_time: "09:00", return_time: "18:00",
          item_names_summary: "Sony FX3 ×2, GM Lens, Tripod",
          item_image_tiles: [
            { name: "Sony FX3", image_url: "https://media.example/camera.jpg", qty: 2 },
            { name: "GM Lens", image_url: "https://media.example/lens.jpg", qty: 1 },
          ],
          extra_text_items: ["Tripod"],
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes paid website bookings in the month they were paid, even when hire dates are later", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const context = makeEmptyContext([
        { _id: "web-paid", hygglo_order_id: "website-order-1", _creationTime: 1, status: "pending_review", booking_status: "pending_verification", account_slug: "dbcinema_web", start_date: "2026-12-12", end_date: "2026-12-13", pickup_date: "2026-12-12", revenue_date: "2026-11-19", net_to_owner_gbp: 925.96, site_rental_revenue: { complete: true, cashPence: 92596, creditPence: 10000 }, items: [] },
        { _id: "web-cancelled", hygglo_order_id: "website-order-2", _creationTime: 2, status: "cancelled", is_obsolete: true, booking_status: "cancelled", account_slug: "dbcinema_web", start_date: "2026-12-12", end_date: "2026-12-13", revenue_date: "2026-11-19", net_to_owner_gbp: 74.04, site_rental_revenue: { complete: true, cashPence: 7404, creditPence: 0 }, items: [] },
        { _id: "web-undated", _creationTime: 3, status: "completed", booking_status: "returned", account_slug: "dbcinema_web", start_date: "2026-11-24", end_date: "2026-11-24", net_to_owner_gbp: 1000, site_rental_revenue: { complete: true, cashPence: 100000, creditPence: 0 }, items: [] },
      ]);
      const result = await (getRentalHeadlineStats as any)._handler(context.ctx, { accountSlug: null });
      expect(result.monthly.confirmed_revenue).toBe(1000);
      const drawer = await (getStatsDrawerData as any)._handler(context.ctx, { accountSlug: null, _bypassMv: true });
      expect(drawer.monthly.confirmed_revenue).toBe(1000);
      expect(drawer.confirmed.daily_breakdown.find((bucket: any) => bucket.date === "2026-11-19").revenue).toBe(1000);
      expect(context.reservationReads.some(({ index, filters }) => index === "by_account_revenue_date" &&
        filters.account_slug?.some(({ value }) => value === "dbcinema_web") &&
        filters.revenue_date?.some(({ op, value }) => op === "gte" && value === "2026-08-01"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the same reporting month in the headline and drawer when the London hire day changes first", async () => {
    vi.useFakeTimers();
    try {
      const website = (id: string, date: string, amount: number, creationTime: number) => ({
        _id: id, hygglo_order_id: id, _creationTime: creationTime,
        account_slug: "dbcinema_web", status: "confirmed", booking_status: "active", order_step: "DELIVERED",
        start_date: "2026-10-01", end_date: "2026-10-02", pickup_date: "2026-10-01", pickup_time: "00:00", items: [],
        revenue_date: date, net_to_owner_gbp: amount, site_rental_revenue: { complete: true, cashPence: amount * 100, creditPence: 0 },
      });
      const rows = [website("september", "2026-09-30", 100, 1), website("october", "2026-10-01", 5, 2)];
      const read = async (now: string) => {
        vi.setSystemTime(new Date(now));
        const { ctx } = makeEmptyContext(rows);
        const accountSlug = "dbcinema_web";
        const headline = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug });
        const drawer = await (getStatsDrawerData as any)._handler(ctx, { accountSlug, _bypassMv: true });
        return { headline, drawer };
      };
      const before = await read("2026-09-30T23:30:00Z");
      expect(before.drawer.monthly.confirmed_revenue).toBe(100);
      expect(before.headline.monthly.confirmed_revenue).toBe(100);
      expect(before.headline.monthly.month).toBe("2026-09");
      expect(before.drawer.monthly.month).toBe("2026-09");
      expect(before.headline.active.ongoing_count).toBe(2);
      const after = await read("2026-10-01T00:01:00Z");
      expect(after.drawer.monthly).toMatchObject({ month: "2026-10", confirmed_revenue: 5 });
      expect(after.headline.monthly).toMatchObject({ month: "2026-10", confirmed_revenue: 5 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("excludes unpaid marketplace bookings consistently from both confirmed widgets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const rental = (id: string, order_step: string, amount: number) => ({
        _id: id, _creationTime: 1, hygglo_order_id: id, account_slug: "leo", status: "confirmed",
        start_date: "2026-11-12", end_date: "2026-11-13", order_step, net_to_owner_gbp: amount, items: [],
      });
      const { ctx } = makeEmptyContext([
        rental("paid", "BOOKED_AFTER_VERIFIED", 100), rental("approved", "APPROVED", 300),
        rental("reserved", "FUNDS_RESERVED", 500),
      ]);
      const headline = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: null });
      const drawer = await (getStatsDrawerData as any)._handler(ctx, { accountSlug: null, _bypassMv: true });
      expect(headline.monthly.confirmed_revenue).toBe(100);
      expect(drawer.monthly.confirmed_revenue).toBe(100);
      expect(drawer.confirmed.month_revenue).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes a verified Hygglo cancellation payout in its invoice month across both widgets", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const { ctx } = makeEmptyContext([{
        _id: "cancelled", _creationTime: 1, hygglo_order_id: "order", account_slug: "leo", status: "cancelled", is_obsolete: true,
        start_date: "2026-12-01", end_date: "2026-12-02", net_to_owner_gbp: 999, items: [],
        cancellation_revenue_date: "2026-11-20", hygglo_cancellation_revenue: { invoiceId: "invoice", date: "2026-11-20", amountPence: 1880 },
      }]);
      const headline = await (getRentalHeadlineStats as any)._handler(ctx, { accountSlug: null });
      const drawer = await (getStatsDrawerData as any)._handler(ctx, { accountSlug: null, _bypassMv: true });
      expect(headline.monthly.confirmed_revenue).toBe(18.8);
      expect(drawer.monthly.confirmed_revenue).toBe(18.8);
      expect(drawer.confirmed.month_revenue).toBe(18.8);
    } finally { vi.useRealTimers(); }
  });

  it("counts a credited insurance payout once in month confirmed revenue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T12:00:00Z"));
    try {
      const context = makeEmptyContext([
        { _id: "confirmed-rental", _creationTime: 1, status: "confirmed", account_slug: "dbcinema_web", start_date: "2026-11-12", end_date: "2026-11-13", pickup_date: "2026-11-12", net_to_owner_gbp: 4_017.56, order_step: "REVIEWED", items: [] },
      ], [
        { _id: "insurance-payout", _creationTime: 2, account_slug: "dbcinema_web", claim_date: "2026-11-14", amount_gbp: 1_292, payout_amount_gbp: 1_292, credited_to_month: "2026-11", status: "added_to_revenue", stage: "added_to_revenue", created_at: "2026-11-14T12:00:00.000Z" },
        { _id: "excluded-payout", _creationTime: 3, account_slug: "dbcinema_web", claim_date: "2026-11-14", amount_gbp: 3300, payout_amount_gbp: 3300, credited_to_month: "2026-11", revenue_excluded_at: 1, status: "added_to_revenue", stage: "added_to_revenue", created_at: "2026-11-14T12:00:00.000Z" },
      ]);

      const headlineHandler = Reflect.get(getRentalHeadlineStats, "_handler") as (
        ctx: unknown,
        args: { accountSlug: null },
      ) => Promise<{ monthly: { confirmed_revenue: number; current_earnings: number } }>;
      const fallbackHandler = Reflect.get(getStatsDrawerData, "_handler") as (
        ctx: unknown,
        args: { accountSlug: null; _bypassMv: true },
      ) => Promise<{ confirmed: { month_revenue: number; claims_value_gbp: number } }>;
      const headline = await headlineHandler(context.ctx, { accountSlug: null });
      const fallback = await fallbackHandler(context.ctx, { accountSlug: null, _bypassMv: true });

      expect(headline.monthly.confirmed_revenue).toBe(5_309.56);
      expect(headline.monthly.current_earnings).toBe(5_309.56);
      expect(fallback.confirmed.month_revenue).toBe(5_309.56);
      expect(fallback.confirmed.claims_value_gbp).toBe(1_292);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains the source pickup query for tied creation times", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    try {
      const context = makeEmptyContext([
        { _id: "later-start", _creationTime: 1, status: "confirmed", account_slug: "dbcinema", start_date: "2026-10-11", end_date: "2026-10-21", pickup_date: "2026-10-12", net_to_owner_gbp: 11.123456789, items: [] },
        { _id: "earlier-start", _creationTime: 1, status: "confirmed", account_slug: "dbcinema", start_date: "2026-10-10", end_date: "2026-10-20", pickup_date: "2026-10-12", net_to_owner_gbp: 22.987654321, items: [] },
      ]);
      await (getRentalHeadlineStats as any)._handler(context.ctx, { accountSlug: "dbcinema" });
      expect(context.reservationReads.filter(({ index, filters }) => index === "by_account_status_pickup_date" &&
        filters.status?.some(({ value }) => value === "confirmed") &&
        filters.pickup_date?.some(({ op, value }) => op === "gte" && value === "2026-07-01"))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([null, "dbcinema", "leo", "unknown", ""])("preserves every field for account %s", async (accountSlug) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
    const rows = [
      { _id: "one", _creationTime: 1, status: "confirmed", account_slug: "dbcinema", start_date: "2026-10-10", end_date: "2026-10-20", pickup_date: "2026-10-11", net_to_owner_gbp: 123.456789, items: [] },
      { _id: "two", _creationTime: 2, status: "confirmed", account_slug: "leo", start_date: "2026-07-01", end_date: "2026-07-02", pickup_date: "2026-07-01", net_to_owner_gbp: 17.123456789, items: [] },
      { _id: "three", _creationTime: 3, status: "confirmed", account_slug: "dbcinema", start_date: "2026-11-01", end_date: "2026-11-02", pickup_date: "2026-10-31", net_to_owner_gbp: 22.987654321, items: [] },
      { _id: "completed", _creationTime: 4, status: "completed", account_slug: "dbcinema", start_date: "2026-10-01", end_date: "2026-10-02", pickup_date: "2026-10-01", net_to_owner_gbp: 31.23456789, items: [] },
      { _id: "missing", _creationTime: 5, status: "confirmed", account_slug: "dbcinema", start_date: "2026-09-01", end_date: "2026-09-02", net_to_owner_gbp: 4.56789, items: [] },
    ];
    const optimized = makeEmptyContext(rows), original = makeEmptyContext(rows);
    let restore: (() => void) | undefined;
    try {
      const actual = await (getRentalHeadlineStats as any)._handler(optimized.ctx, { accountSlug });
      const spy = vi.spyOn(headlineOrder, "confirmedPickupWindow").mockReturnValue(null);
      restore = () => { spy.mockRestore(); };
      const expected = await (getRentalHeadlineStats as any)._handler(original.ctx, { accountSlug });
      expect(actual).toEqual(expected);
      const confirmedPickupReads = (context: typeof optimized) => context.reservationReads.filter(({ index, filters }) =>
        index.includes("pickup_date") && filters.status?.some(({ value }) => value === "confirmed"));
      // The forced tie-break path reads the confirmed pickup window a second
      // time; the normal path reuses the bounded pickup rows for monthly totals.
      expect(confirmedPickupReads(original)).toHaveLength(2);
      expect(confirmedPickupReads(optimized)).toHaveLength(1);
    } finally {
      restore?.();
      vi.useRealTimers();
    }
  });
});
