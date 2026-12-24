import { describe, expect, it } from "vitest";
import { parseMarketingBatchRecovery } from "./marketingBatchRecovery";

const requestId = "78b1f7e0-6e74-4a2c-b463-6ec0110a76df";
const change = { productId: 10, marketingOnly: true, expectedUpdatedAt: 40 };

describe("marketing batch recovery", () => {
  it("round-trips an exact approved request", () => {
    expect(parseMarketingBatchRecovery(JSON.stringify({ requestId, changes: [change] }))).toEqual({ requestId, changes: [change] });
  });
  it("recovers an older automatic-mode request without inventing a version", () => {
    const automatic = { productId: 10, marketingOnly: null };
    expect(parseMarketingBatchRecovery(JSON.stringify({ requestId, changes: [automatic] }))).toEqual({ requestId, changes: [automatic] });
  });
  it.each([
    "not json", JSON.stringify({ requestId: "bad", changes: [change] }),
    JSON.stringify({ requestId, changes: [change, change] }),
    JSON.stringify({ requestId, changes: [{ ...change, expectedUpdatedAt: -1 }] }),
    JSON.stringify({ requestId, changes: [{ ...change, extra: true }] }),
    JSON.stringify({ requestId, changes: [] }),
    JSON.stringify({ requestId, changes: Array.from({ length: 501 }, (_, i) => ({ ...change, productId: i + 1 })) }),
  ])("rejects malformed or ambiguous persisted requests", raw => {
    expect(() => parseMarketingBatchRecovery(raw)).toThrow();
  });
});
