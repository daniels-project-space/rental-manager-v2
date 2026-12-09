import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { RentalRow, type Rental } from "./ActiveDrawer";

vi.mock("convex/react", () => ({ useMutation: () => vi.fn() }));
vi.mock("../WebsiteVerificationPanel", () => ({ default: () => null }));
vi.mock("@/lib/dashboard/calendar-overlay-context", () => ({ useCalendarOverlay: () => ({ openCalendar: vi.fn() }) }));

const rental: Rental = {
  reservation_id: "equipment-fixture",
  renter_name: "Fixture renter",
  account_slug: "leo",
  start_date: "2026-12-12",
  end_date: "2026-12-16",
  items: [],
};

function renderEquipment(fields: Partial<Rental>) {
  const html = renderToStaticMarkup(<RentalRow r={{ ...rental, ...fields }} />);
  return { html, text: html.replace(/<[^>]*>/g, "") };
}

it("shows each website equipment name and quantity once without photos", () => {
  const { html, text } = renderEquipment({
    account_slug: "dbcinema_web",
    authoritative_website_kit: true,
    item_names_summary: "Sony FX3 ×2, Mount, compact ×3",
    item_tiles: [
      { name: "Sony FX3", qty: 2, image_url: null },
      { name: "Mount, compact", qty: 3, image_url: null },
    ],
    extra_text_items: ["Sony FX3 ×2", "Mount, compact ×3"],
  });
  expect(text.match(/Sony FX3 ×2/g)).toHaveLength(1);
  expect(text.match(/Mount, compact ×3/g)).toHaveLength(1);
  expect(html).toContain(">Mount, compact ×3</span>");
});

it("keeps photos, quantities and distinct legacy equipment with no photo", () => {
  const { html, text } = renderEquipment({
    item_names_summary: "Legacy Zoom ×2, Legacy Mic",
    item_image_tiles: [{ name: "Legacy Zoom", image_url: "/zoom.jpg", names_in_group: ["Legacy Zoom"], qty: 2 }],
    extra_text_items: ["Legacy Mic", "Legacy Adapter ×3"],
  });
  expect(html).toContain('alt="Legacy Zoom"');
  for (const label of [/Legacy Zoom ×2/g, /Legacy Mic/g, /Legacy Adapter ×3/g]) {
    expect(text.match(label)).toHaveLength(1);
  }
});

it("retains no-photo items when only legacy item tiles are present", () => {
  const { text } = renderEquipment({
    item_tiles: [{ name: "Named legacy kit", qty: 1, image_url: null }],
    extra_text_items: ["Named legacy kit", "Distinct legacy kit ×3"],
  });
  expect(text.match(/Named legacy kit/g)).toHaveLength(1);
  expect(text.match(/Distinct legacy kit ×3/g)).toHaveLength(1);
});
