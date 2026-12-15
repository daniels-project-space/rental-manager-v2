import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import StockReviewNotice from "./StockReviewNotice";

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
});
