import { expect, it } from "vitest";
import { groupByReservation, websiteCalendarTiming } from "./CalendarGantt";

it("tracks the actual London handover window during British Summer Time", () => {
  const day = "2026-10-05";
  const block = { start_date: day, end_date: day, return_date: day, pickup_time: "09:00", return_time: "12:00" };
  const before = Date.parse(`${day}T07:59:00Z`);
  const after = Date.parse(`${day}T11:00:00Z`);
  expect(websiteCalendarTiming(block, Date.parse(`${day}T08:30:00Z`))).toEqual({
    pickupMs: Date.parse(`${day}T08:00:00Z`), returnMs: after, progress: 17,
  });
  expect(websiteCalendarTiming(block, before).progress).toBeNull();
  expect(websiteCalendarTiming(block, after).progress).toBeNull();
});

it("does not invent a Website handover instant for an absent or ambiguous clock", () => {
  const day = "2026-10-25";
  const block = { start_date: day, end_date: day, return_date: day, pickup_time: "01:30", return_time: null };
  expect(websiteCalendarTiming(block, Date.parse(`${day}T01:45:00Z`))).toEqual({
    pickupMs: null, returnMs: null, progress: null,
  });
});

it("keeps exact equipment quantities and source IDs for disjoint website periods", () => {
  const reservationId = "reservation-1";
  const blocks = [
    { date: "2030-01-08", pickup: "09:00", returnTime: "14:00", qty: 2 },
    { date: "2030-01-10", pickup: "11:00", returnTime: "17:00", qty: 1 },
  ].map(({ date, pickup, returnTime, qty }) => ({
    reservation_id: reservationId,
    logical_group_id: `${reservationId}:${date}`,
    start_date: date,
    end_date: date,
    return_date: date,
    pickup_time: pickup,
    return_time: returnTime,
    pickup_method: "delivery",
    return_method: "collection",
    account_slug: "dbcinema_web",
    order_step: "BOOKED_AFTER_VERIFIED",
    renter_name: "Test renter",
    progress_percent: null,
    qty,
  }));
  const rows = groupByReservation([{
    item_id: "camera",
    item_name: "Camera",
    image_url: null,
    account_slug: "dbcinema_web",
    account_color: "emerald",
    blocks,
  }, {
    item_id: "lens",
    item_name: "Lens",
    image_url: null,
    account_slug: "dbcinema_web",
    account_color: "emerald",
    blocks: [{ ...blocks[0], qty: 1 }],
  }], "2030-01-07", day => day * 100, "2030-01-07");

  expect(rows.map(row => row.reservationId)).toEqual(blocks.map(block => block.logical_group_id));
  expect(rows.map(row => row.block.reservation_id)).toEqual([reservationId, reservationId]);
  expect(rows.map(row => [row.block.pickup_time, row.block.return_time])).toEqual([
    ["09:00", "14:00"], ["11:00", "17:00"],
  ]);
  expect(rows.map(row => row.items.map(({ name, qty }) => [name, qty]))).toEqual([
    [["Camera ×2", 2], ["Lens", 1]], [["Camera", 1]],
  ]);
});

it("keeps each distinct legacy listing as one displayed item", () => {
  const [row] = groupByReservation([{
    item_id: "legacy-camera",
    item_name: "Legacy camera",
    image_url: null,
    account_slug: "leo",
    account_color: "purple",
    blocks: [{
      reservation_id: "legacy-booking",
      start_date: "2030-01-08",
      end_date: "2030-01-09",
      return_date: "2030-01-09",
      pickup_time: null,
      return_time: null,
      pickup_method: null,
      return_method: null,
      order_step: null,
      renter_name: "Test renter",
      progress_percent: null,
      set_tiles: [{ name: "Legacy kit", image_url: null }],
    }],
  }], "2030-01-07", day => day * 100, "2030-01-07");

  expect(row.items).toEqual([{ name: "Legacy kit", image: null, qty: 1 }]);
});
