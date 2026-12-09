import { describe, expect, it, vi } from "vitest";
import { getImminentHandoffs } from "../replyInbox";
import { computeHandoffCandidates } from "../mv/widgets";
import {
  filterImminentHandoffs,
  nearbyCalendarDates,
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
