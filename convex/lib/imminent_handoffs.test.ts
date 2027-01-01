import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getImminentHandoffs } from "../replyInbox";
import { getImminentHandoffWindow } from "../handoff_window";
import { computeHandoffCandidates } from "../mv/widgets";
import {
  filterImminentHandoffs,
  handoffLondonClock,
  nearbyCalendarDates,
  nextHandoffWindowBoundary,
  type ImminentHandoffCandidate,
} from "./imminent_handoffs";

function handoff(date: string, time: string, thread_id: string): ImminentHandoffCandidate {
  return {
    thread_id,
    account_slug: "dbcinema",
    renter_name: `Renter ${thread_id}`,
    items: ["Sony FX3"],
    kind: "pickup",
    date,
    time,
  };
}

describe("imminent handoff window", () => {
  it("uses each exact Website handover and the real conversation ID in live and cached Reply Inbox", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-05T13:15:00Z")); // 14:15 London.
    try {
      const localDay = (day: number) => Date.UTC(2026, 9, day);
      const rows = [{
        _id: "web-booking", hygglo_order_id: "website-thread", account_slug: "dbcinema_web",
        status: "confirmed", booking_status: "active", renter_name: "Website renter",
        start_date: "2026-10-03", end_date: "2026-10-07", pickup_time: "09:00", return_time: "18:00",
        hygglo_items: [{ name: "Original kit listing" }],
        expanded_items: [
          { item_id: "camera", item_name_canonical: "Sony FX3" },
          { item_id: "lens", item_name_canonical: "GM Lens" },
          { item_id: "stand", item_name_canonical: "Light stand" },
          { item_id: "unknown", item_name_canonical: "Untimed equipment" },
        ],
        site_item_windows: [
          { item_id: "camera", start: localDay(3), end: localDay(5), qty: 2, pickupTime: "09:00", returnTime: "14:00" },
          { item_id: "lens", start: localDay(5), end: localDay(6), qty: 1, pickupTime: "14:30", returnTime: "13:00" },
          { item_id: "stand", start: localDay(5), end: localDay(7), qty: 2, pickupTime: "14:45", returnTime: "12:00" },
          { item_id: "unknown", start: localDay(5), end: localDay(7), qty: 1, pickupTime: null, returnTime: null },
        ],
      }];
      function context(cache?: unknown) {
        return { db: { query(table: string) {
          let selected = table === "reservations" ? rows : cache ? [{ key: "handoffs", generatedAt: Date.now(), payload: cache }] : [];
          const query = {
            withIndex(_index: string, range: (q: unknown) => void) {
              const filter = { eq: (field: string, value: unknown) => {
                selected = (selected as Record<string, unknown>[]).filter(row => row[field] === value) as typeof selected;
                return filter;
              } };
              range(filter);
              return query;
            },
            first: async () => selected[0] ?? null,
            collect: async () => selected,
          };
          return query;
        } } };
      }
      const read = (cache?: unknown) => (getImminentHandoffs as any)._handler(context(cache), {});
      const live = await read();
      expect(live).toMatchObject([
        { thread_id: "dbcinema:website-thread", date: "2026-10-05", time: "14:00", kind: "return", items: ["Sony FX3 ×2"] },
        { thread_id: "dbcinema:website-thread", date: "2026-10-05", time: "14:30", kind: "pickup", items: ["GM Lens"] },
        { thread_id: "dbcinema:website-thread", date: "2026-10-05", time: "14:45", kind: "pickup", items: ["Light stand ×2"] },
      ]);
      const cached = await (computeHandoffCandidates as any)._handler(context(), {});
      expect(await read(cached)).toEqual(live);
      expect(await read({ date: "2026-10-05", candidates: [] })).toEqual(live);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows exactly one hour before through one hour after, then removes cards", () => {
    const candidates = [
      handoff("2026-08-05", "13:00", "edge-future"),
      handoff("2026-08-05", "11:00", "edge-past"),
      handoff("2026-08-05", "13:01", "too-early"),
      handoff("2026-08-05", "10:59", "expired"),
    ];
    expect(filterImminentHandoffs(candidates, "2026-08-05", "12:00").map((x) => x.thread_id))
      .toEqual(["edge-past", "edge-future"]);
  });

  it("works across midnight instead of comparing time-of-day alone", () => {
    const candidates = [
      handoff("2026-08-06", "00:30", "tomorrow"),
      handoff("2026-08-05", "22:30", "too-old"),
    ];
    const result = filterImminentHandoffs(candidates, "2026-08-05", "23:45");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ thread_id: "tomorrow", minutes_away: 45 });
  });

  it("uses yesterday, today and tomorrow for the materialized candidate set", () => {
    expect([...nearbyCalendarDates("2026-08-05")]).toEqual([
      "2026-08-04", "2026-08-05", "2026-08-06",
    ]);
  });
});

describe("deadline-bounded imminent handoff window", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("RENTAL_MANAGER_ACCESS", "open");
    vi.setSystemTime(new Date("2027-01-01T12:00:30.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function context(options: { candidates?: ImminentHandoffCandidate[]; generatedAt?: number; version?: number; cacheDate?: string; reservations?: any[] } = {}) {
    const calls: string[] = [];
    const now = Date.now();
    const cache = options.candidates === undefined ? [] : [{
      key: "handoffs",
      generatedAt: options.generatedAt ?? now,
      payload: { version: options.version ?? 2, date: options.cacheDate ?? "2027-01-01", candidates: options.candidates },
    }];
    return {
      calls,
      db: { query(table: string) {
        calls.push(table);
        let selected: any[] = table === "mv_widgets" ? [...cache] : [...(options.reservations ?? [])];
        const q = {
          withIndex(_index: string, range: (filter: any) => void) {
            const filter = { eq(field: string, value: unknown) { selected = selected.filter(row => row[field] === value); return filter; } };
            range(filter); return q;
          },
          first: async () => selected[0] ?? null,
          collect: async () => selected,
        };
        return q;
      } },
    };
  }

  it("returns only the existing visible rows and refreshes exactly at the next membership change", async () => {
    const now = Date.now();
    const ctx = context({ candidates: [
      handoff("2027-01-01", "11:00", "leaving"),
      handoff("2027-01-01", "12:20", "visible"),
      handoff("2027-01-01", "13:01", "private-future"),
    ] });
    const result = await (getImminentHandoffWindow as any)._handler(ctx, { refreshToken: 1 });
    expect(result.rows.map((x: ImminentHandoffCandidate) => x.thread_id)).toEqual(["visible", "leaving"]);
    expect(JSON.stringify(result)).not.toContain("private-future");
    expect(result.serverNow).toBe(now);
    expect(result.nextRequeryAt).toBe(Date.parse("2027-01-01T12:01:00Z"));
    expect(ctx.calls).toEqual(["mv_widgets"]);
  });

  it("scopes membership and the deadline to the requested account", async () => {
    const other = { ...handoff("2027-01-01", "13:01", "other-account"), account_slug: "other" };
    const ctx = context({ candidates: [handoff("2027-01-01", "12:20", "own"), other] });
    const result = await (getImminentHandoffWindow as any)._handler(ctx, { accountSlug: "dbcinema" });
    expect(result.rows.map((x: ImminentHandoffCandidate) => x.thread_id)).toEqual(["own"]);
    expect(result.nextRequeryAt).toBe(Date.now() + 15 * 60_000);
  });

  it("matches the legacy visible rows, and its opaque refresh token never sets the clock", async () => {
    const candidates = [
      handoff("2027-01-01", "11:00", "past-edge"),
      handoff("2027-01-01", "12:20", "visible"),
      handoff("2027-01-01", "13:01", "outside"),
    ];
    const oldRows = await (getImminentHandoffs as any)._handler(context({ candidates }), {});
    const initial = await (getImminentHandoffWindow as any)._handler(context({ candidates }), { refreshToken: 0 });
    const refresh = await (getImminentHandoffWindow as any)._handler(context({ candidates }), { refreshToken: Number.MAX_SAFE_INTEGER });
    expect(initial.rows).toEqual(oldRows);
    expect(refresh).toEqual(initial);
    expect(refresh.serverNow).toBe(Date.now());
  });

  it("requeries for entry, inclusive exit, and the 15-minute backstop", () => {
    const now = Date.now();
    expect(nextHandoffWindowBoundary([handoff("2027-01-01", "13:03", "enter")], now))
      .toBe(Date.parse("2027-01-01T12:03:00Z"));
    expect(nextHandoffWindowBoundary([handoff("2027-01-01", "11:00", "exit")], now))
      .toBe(Date.parse("2027-01-01T12:01:00Z"));
    expect(nextHandoffWindowBoundary([handoff("2027-01-01", "13:16", "later")], now)).toBe(now + 15 * 60_000);
  });

  it.each([
    ["London midnight", "2027-07-01T22:59:30Z", "2027-07-01T23:00:00Z"],
    ["spring forward", "2027-03-28T00:59:30Z", "2027-03-28T01:00:00Z"],
    ["autumn repeated hour", "2027-10-31T00:59:30Z", "2027-10-31T01:00:00Z"],
  ])("requeries at %s even with no candidates", (_label, time, deadline) => {
    expect(nextHandoffWindowBoundary([], Date.parse(time))).toBe(Date.parse(deadline));
  });

  it.each([
    "2027-01-01T12:00:30Z",
    "2027-03-28T00:59:30Z",
    "2027-03-28T01:00:00Z",
    "2027-07-01T23:00:00Z",
    "2027-10-31T00:59:30Z",
    "2027-10-31T01:00:00Z",
  ])("matches legacy London date and time formatting at %s", (time) => {
    const date = new Date(time);
    expect(handoffLondonClock(date.getTime())).toEqual({
      date: date.toLocaleDateString("en-CA", { timeZone: "Europe/London" }),
      time: date.toLocaleString("en-GB", { timeZone: "Europe/London", hour12: false, hour: "2-digit", minute: "2-digit" }),
    });
  });

  it("constructs ISO dates from named parts regardless of their locale order", () => {
    const original = Intl.DateTimeFormat.prototype.formatToParts;
    const mock = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts").mockImplementation(function (this: Intl.DateTimeFormat, value?: number | Date) {
      return original.call(this, value).reverse();
    });
    try {
      expect(handoffLondonClock(Date.parse("2027-07-01T23:00:00Z"))).toEqual({ date: "2027-07-02", time: "00:00" });
    } finally {
      mock.mockRestore();
    }
  });

  it("expires the MV at the existing 45-minute age gate and falls back live after expiry", async () => {
    const now = Date.now();
    const booking = { _id: "r1", status: "confirmed", account_slug: "dbcinema", hygglo_order_id: "live", renter_name: "Live", start_date: "2027-01-01", end_date: "2027-01-01", pickup_time: "12:20", return_time: "15:00", hygglo_items: [{ name: "Camera" }] };
    const options = { candidates: [handoff("2027-01-01", "12:20", "cached")], generatedAt: now - 45 * 60_000, reservations: [booking] };
    const atLimit = await (getImminentHandoffWindow as any)._handler(context(options), {});
    expect(atLimit.rows[0].thread_id).toBe("cached");
    expect(atLimit.nextRequeryAt).toBe(now + 1);
    expect(atLimit.nextRequeryAt).toBeGreaterThan(atLimit.serverNow);
    vi.setSystemTime(now + 1);
    const ctx = context(options);
    const stale = await (getImminentHandoffWindow as any)._handler(ctx, {});
    expect(stale.rows[0].thread_id).toBe("live");
    expect(stale.nextRequeryAt).toBeGreaterThan(stale.serverNow);
    expect(ctx.calls).toContain("reservations");
  });

  it("falls back to live data for an old-version or previous-day cache", async () => {
    const booking = { _id: "r1", status: "confirmed", account_slug: "dbcinema", hygglo_order_id: "live", renter_name: "Live", start_date: "2027-01-01", end_date: "2027-01-01", pickup_time: "12:20", return_time: "15:00", hygglo_items: [{ name: "Camera" }] };
    for (const options of [{ version: 1 }, { cacheDate: "2026-12-31" }]) {
      const ctx = context({ ...options, candidates: [handoff("2027-01-01", "12:20", "stale")], reservations: [booking] });
      const result = await (getImminentHandoffWindow as any)._handler(ctx, {});
      expect(result.rows[0].thread_id).toBe("live");
      expect(ctx.calls).toContain("reservations");
    }
  });

  it("keeps legacy and deadline-window rows identical across cache, fallback and account scopes", async () => {
    const now = Date.now();
    const own = handoff("2027-01-01", "12:20", "own");
    const other = { ...handoff("2027-01-01", "12:30", "other"), account_slug: "other" };
    const reservations = [
      { _id: "r1", status: "confirmed", account_slug: "dbcinema", hygglo_order_id: "live-own", renter_name: "One", start_date: "2027-01-01", end_date: "2027-01-01", pickup_time: "12:20", return_time: "15:00", hygglo_items: [{ name: "Camera" }] },
      { _id: "r2", status: "ongoing", account_slug: "other", hygglo_order_id: "live-other", renter_name: "Two", start_date: "2027-01-01", end_date: "2027-01-01", pickup_time: "12:30", return_time: "15:00", hygglo_items: [{ name: "Lens" }] },
    ];
    const variants = [
      { candidates: [own, other], reservations },
      { candidates: [own, other], generatedAt: now - 45 * 60_000 - 1, reservations },
      { candidates: [own, other], version: 1, reservations },
      { candidates: [own, other], cacheDate: "2026-12-31", reservations },
      { reservations },
    ];
    for (const options of variants) {
      for (const accountSlug of [undefined, "dbcinema", "other"]) {
        const args = accountSlug ? { accountSlug } : {};
        const legacy = await (getImminentHandoffs as any)._handler(context(options), args);
        const next = await (getImminentHandoffWindow as any)._handler(context(options), args);
        expect(next.rows).toEqual(legacy);
      }
    }
  });

  it("retains the legacy live path for windows larger than one day", async () => {
    const reservation = { _id: "r1", status: "confirmed", account_slug: "dbcinema", hygglo_order_id: "live", renter_name: "Live", start_date: "2027-01-01", end_date: "2027-01-01", pickup_time: "12:20", return_time: "15:00", hygglo_items: [{ name: "Camera" }] };
    const ctx = context({ candidates: [handoff("2027-01-01", "12:20", "cached")], reservations: [reservation] });
    const rows = await (getImminentHandoffs as any)._handler(ctx, { windowMin: 2880 });
    expect(rows[0].thread_id).toBe("live");
    expect(ctx.calls).not.toContain("mv_widgets");
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])("rejects invalid refresh token %s", async (refreshToken) => {
    const ctx = context({ candidates: [] });
    await expect((getImminentHandoffWindow as any)._handler(ctx, { refreshToken })).rejects.toThrow("Invalid handoff refresh token");
    expect(ctx.calls).toEqual([]);
  });

  it("enforces the existing owner policy before reading candidate data", async () => {
    vi.stubEnv("RENTAL_MANAGER_ACCESS", "owner");
    const ctx = { ...context({ candidates: [] }), auth: { getUserIdentity: async () => null } };
    await expect((getImminentHandoffWindow as any)._handler(ctx, {})).rejects.toThrow("OWNER_AUTH_REQUIRED");
    expect(ctx.calls).toEqual([]);
  });

  it("preserves access for the existing authenticated service identity", async () => {
    vi.stubEnv("RENTAL_MANAGER_ACCESS", "owner");
    const ctx = { ...context({ candidates: [handoff("2027-01-01", "12:20", "visible")] }), auth: {
      getUserIdentity: async () => ({ issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" }),
    } };
    const result = await (getImminentHandoffWindow as any)._handler(ctx, {});
    expect(result.rows.map((row: ImminentHandoffCandidate) => row.thread_id)).toEqual(["visible"]);
  });
});
