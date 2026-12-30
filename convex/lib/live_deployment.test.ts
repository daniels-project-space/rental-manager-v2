import { describe, expect, it } from "vitest";
import { isLiveRentalDeployment, LIVE_RENTAL_CONVEX_URL } from "./live_deployment";

describe("isLiveRentalDeployment", () => {
  it("treats an unset URL as live so unit tests keep the production handlers", () => {
    expect(isLiveRentalDeployment(undefined)).toBe(true);
    expect(isLiveRentalDeployment("")).toBe(true);
  });

  it("accepts the canonical production deployment", () => {
    expect(isLiveRentalDeployment(LIVE_RENTAL_CONVEX_URL)).toBe(true);
    expect(isLiveRentalDeployment(`${LIVE_RENTAL_CONVEX_URL}/`)).toBe(true);
  });

  it("rejects the isolated Lab and any other Convex deployment", () => {
    expect(isLiveRentalDeployment("https://clean-bulldog-494.convex.cloud")).toBe(false);
    expect(isLiveRentalDeployment("https://exciting-lion-29.convex.cloud")).toBe(false);
  });
});
