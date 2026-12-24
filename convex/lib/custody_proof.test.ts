import { describe, expect, it } from "vitest";
import { verifiedCustodyGroups, type CustodyEdge, type CustodyEndpoint } from "./custody_proof";

const endpoint = (id: string, start: number): CustodyEndpoint => ({
  reservationId: id, orderId: `order-${id}`, account: "account-a", renterId: "renter-a",
  status: "confirmed", orderStep: "DELIVERED", obsolete: false, sourceEpoch: 0,
  start, end: start + 20, items: [{ itemId: "camera", quantity: 2 }, { itemId: "lens", quantity: 1 }],
});
const a = endpoint("a", 10), b = endpoint("b", 20), c = endpoint("c", 30);
const ab: CustodyEdge = { from: a, to: b }, bc: CustodyEdge = { from: b, to: c };

describe("owner-attested custody proof", () => {
  it("joins a chain only with current evidence for every connecting endpoint", () => {
    const groups = verifiedCustodyGroups([a, b, c], [ab, bc]);
    expect(groups.get("a")).toBe(groups.get("c"));
    expect(groups.has("b")).toBe(true);
    expect(verifiedCustodyGroups([a, c], [ab, bc]).size).toBe(0);
    expect(verifiedCustodyGroups([a, b, c], [ab]).has("c")).toBe(false);
    const sameStart = { ...b, start: a.start, items: [...b.items].reverse() };
    const paired = verifiedCustodyGroups([a, sameStart], [{ from: a, to: sameStart }]);
    expect(paired.get("a")).toBe(paired.get("b"));
    expect(paired.has("a")).toBe(true);
  });

  it("invalidates incident edges when identity, allocation or schedule changes", () => {
    for (const changed of [
      { ...b, account: "account-b" },
      { ...b, renterId: "renter-b" },
      { ...b, status: "cancelled" },
      { ...b, orderStep: "REVIEWED" },
      { ...b, obsolete: true },
      { ...b, sourceEpoch: 1 },
      { ...b, end: b.end + 1 },
      { ...b, items: [{ itemId: "camera", quantity: 3 }, { itemId: "lens", quantity: 1 }] },
    ]) expect(verifiedCustodyGroups([a, changed, c], [ab, bc]).size).toBe(0);
    const changedA = { ...a, end: a.end + 1 };
    const remaining = verifiedCustodyGroups([changedA, b, c], [ab, bc]);
    expect(remaining.has("a")).toBe(false);
    expect(remaining.get("b")).toBe(remaining.get("c"));
  });

  it("preserves an unchanged active transition but never revives a revoked epoch", () => {
    const ongoing = { ...b, status: "ongoing" };
    const groups = verifiedCustodyGroups([a, ongoing], [ab]);
    expect(groups.has("a")).toBe(true);
    expect(groups.get("a")).toBe(groups.get("b"));
    const reactivated = { ...b, sourceEpoch: 1 };
    expect(verifiedCustodyGroups([a, reactivated], [ab]).size).toBe(0);
  });

  it("never infers a link from matching names or equipment, and rejects ambiguous branches", () => {
    expect(verifiedCustodyGroups([a, b, c], []).size).toBe(0);
    expect(verifiedCustodyGroups([a, b, c], [ab, { from: a, to: c }]).size).toBe(0);
    expect(verifiedCustodyGroups([a, b], [ab, ab]).size).toBe(0);
    const duplicateOrder = { ...c, orderId: a.orderId };
    expect(verifiedCustodyGroups([a, b, duplicateOrder], [ab, { from: b, to: duplicateOrder }]).size).toBe(0);
  });

  it("rejects malformed or oversized source sets and mismatched source snapshots", () => {
    expect(() => verifiedCustodyGroups([a, a], [])).toThrow(/duplicate/);
    expect(() => verifiedCustodyGroups(Array.from({ length: 65 }, (_, i) => endpoint(String(i), i + 1)), [])).toThrow(/bounded/);
    expect(verifiedCustodyGroups([a, b], [{ from: { ...a, items: [{ itemId: "camera", quantity: 2 }] }, to: b }]).size).toBe(0);
    expect(verifiedCustodyGroups([a, { ...b, account: "other" }], [{ from: a, to: { ...b, account: "other" } }]).size).toBe(0);
    const pending = { ...b, status: "pending_review", orderStep: "APPROVED" };
    expect(verifiedCustodyGroups([a, pending], [{ from: a, to: pending }]).size).toBe(0);
  });
});
