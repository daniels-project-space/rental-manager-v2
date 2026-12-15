import { describe, expect, it } from "vitest";
import { allocate, balances, pence } from "./payouts";
import { invoiceAmounts, invoiceRentalNetPence } from "./invoices";
import { resolveHyggloRentalEarnings } from "./hygglo_earnings";
describe("partner allocations", () => {
  it("does not create debt from unequal withdrawals within allowances", () => {
    const b = balances(allocate(200000, 5000), [
      { kind: "withdrawal", person: "Leo", amount: 80000 },
    ]);
    expect(b.Daniel).toEqual({ business: 100000, owed: 0, excess: 0 });
    expect(b.Leo.business).toBe(20000);
  });
  it("separates business allowance and £800 debt after Leo exceeds his share", () => {
    const b = balances(allocate(200000, 5000), [
      { kind: "withdrawal", person: "Leo", amount: 180000 },
    ]);
    expect(b.Daniel).toEqual({ business: 20000, owed: 80000, excess: 0 });
    expect(b.Leo.excess).toBe(80000);
    expect(b.cash).toBe(20000);
  });
  it("clears debt on direct repayment without changing business cash", () => {
    const b = balances(allocate(200000, 5000), [
      { kind: "withdrawal", person: "Leo", amount: 180000 },
      { kind: "settlement", person: "Leo", amount: 80000 },
    ]);
    expect(b.Daniel).toEqual({ business: 20000, owed: 0, excess: 0 });
    expect(b.Leo.excess).toBe(0);
    expect(b.cash).toBe(20000);
  });
  it("carries negative shares and conserves odd pennies", () => {
    for (const value of [1, 101, -101, 200001]) {
      const a = allocate(value, 3333);
      expect(a.Daniel + a.Leo).toBe(value);
    }
    const b = balances(allocate(-10000, 5000), []);
    expect(b.Daniel.owed).toBe(0);
    expect(b.Leo.owed).toBe(0);
    expect(b.cash).toBe(-10000);
  });
  it("business return reverses a withdrawal", () => {
    expect(
      balances(allocate(200000, 5000), [
        { kind: "withdrawal", person: "Leo", amount: 180000 },
        { kind: "withdrawal", person: "Leo", amount: -80000 },
      ]).Leo.excess,
    ).toBe(0);
  });
  it("rejects invalid inputs", () => {
    expect(() => allocate(100, 10001)).toThrow();
    expect(() => pence(NaN)).toThrow();
  });
});
describe("invoice amounts", () => {
  it("reads the verified Hygglo invoice layout and keeps undisclosed renter fees unknown", () => {
    expect(
      invoiceAmounts(
        "Hygglo Ltd\nOrder value incl. VAT 60.00\nCommission incl. VAT -12.00\nNet payout 48.00",
      ),
    ).toEqual({
      amounts: {
        revenue: 6000,
        lender_fee: 1200,
        payout: 4800,
        currency: "GBP",
      },
      verified: true,
    });
  });
  it("flags inconsistent totals and conflicting repeated amounts", () => {
    expect(
      invoiceAmounts(
        "GBP\nOrder value incl. VAT 60.00\nCommission incl. VAT -12.00\nNet payout 49.00",
      ).verified,
    ).toBe(false);
    expect(
      invoiceAmounts(
        "GBP\nOrder value incl. VAT 60.00\nOrder value incl. VAT 70.00",
      ).amounts.revenue,
    ).toBeUndefined();
  });
  it("separates compensation from the rental and checks the whole payout", () => {
    const text = "Hygglo Ltd\nCompensation from Hygglo 3,300.00\nOrder value incl. VAT 50.00\nCommission incl. VAT -10.00\nCompensation from Hygglo 3,300.00\nNet payout 3,340.00";
    const parsed = invoiceAmounts(text);
    expect(parsed).toEqual({ amounts: { revenue: 5000, lender_fee: 1000, compensation: 330000, payout: 334000, currency: "GBP" }, verified: true });
    const invoice = { status: "ready", amounts: parsed.amounts };
    expect(invoiceRentalNetPence(invoice)).toBe(4000);
    expect(resolveHyggloRentalEarnings(3340, 62.5, { net: 33.4 }, invoice)).toEqual({ net: 40, review: undefined, reported: 3340, invoiceBacked: true });
    expect(invoiceAmounts(text.replace("Net payout 3,340.00", "Net payout 3,341.00")).verified).toBe(false);
    expect(invoiceAmounts(text.replace("Compensation from Hygglo 3,300.00\nNet", "Compensation from Hygglo 3,301.00\nNet")).verified).toBe(false);
  });
  it("does not guess pence when an invoice is missing, unverified, or describes another payout", () => {
    const previous = { net: 33.4 };
    const amounts = { revenue: 5000, lender_fee: 1000, compensation: 330000, payout: 334000, currency: "GBP" };
    const expected = { net: 33.4, review: true, reported: 3340 };
    expect(resolveHyggloRentalEarnings(3340, 62.5, previous)).toEqual(expected);
    expect(resolveHyggloRentalEarnings(3340, 62.5, previous, { status: "review", amounts })).toEqual(expected);
    expect(resolveHyggloRentalEarnings(3341, 62.5, previous, { status: "ready", amounts })).toEqual({ ...expected, reported: 3341 });
    expect(resolveHyggloRentalEarnings(40, 62.5, previous)).toEqual({ net: 40, review: undefined, reported: undefined });
    expect(resolveHyggloRentalEarnings(undefined, 62.5, expected)).toEqual(expected);
  });
  it("notices a changed payout even when it stays below the booking total", () => {
    const invoice = { status: "ready", amounts: { currency: "GBP", revenue: 8000, lender_fee: 1600, payout: 6400 } };
    expect(resolveHyggloRentalEarnings(90, 100, { net: 64 }, invoice, 80, true))
      .toEqual({ net: 64, review: true, reported: 90, invoiceBacked: true });
  });
  it("separates a matching rental invoice while flagging unexplained provider earnings", () => {
    const invoice = { status: "ready", amounts: { currency: "GBP", revenue: 14700, lender_fee: 2940, payout: 11760 } };
    expect(resolveHyggloRentalEarnings(734.37, 183.75, { net: 734.37 }, invoice, 147, true))
      .toEqual({ net: 117.6, review: true, reported: 734.37, invoiceBacked: true });
    expect(resolveHyggloRentalEarnings(734.37, 183.75, { net: 734.37 }, invoice, 140, true))
      .toEqual({ net: 734.37, review: true, reported: 734.37 });
  });
});
