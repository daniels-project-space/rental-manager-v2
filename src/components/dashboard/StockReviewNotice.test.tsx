import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import StockReviewNotice, { StockReviewCountNotice } from "./StockReviewNotice";

describe("website stock-review notice", () => {
  it("shows unresolved paid bookings with a direct review link", () => {
    const html = renderToStaticMarkup(<StockReviewNotice rows={[{ bookingId: "booking-1", updatedAt: 1 }]} hasMore={false} />);
    expect(html).toContain("1 website rental needs stock review");
    expect(html).toContain("https://dbcinemarentals.com/admin?rental=booking-1");
    expect(html).toContain("before collection");
  });
  it("does not show an empty notice", () => {
    expect(renderToStaticMarkup(<StockReviewNotice rows={[]} hasMore={false} />)).toBe("");
  });
  it("shows a privacy-safe count on the direct dashboard without rental links", () => {
    const html = renderToStaticMarkup(<StockReviewCountNotice count={2} hasMore={false} />);
    expect(html).toContain("2 website rentals need stock review");
    expect(html).toContain("https://dbcinemarentals.com/admin");
    expect(html).not.toContain("rental=");
  });
});
