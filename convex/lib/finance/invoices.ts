/** Conservative extraction: absent or conflicting amounts remain unknown. All values are pence. */
export function invoiceAmounts(text: string) {
  const amount = (label: string) => {
    const matches = [
      ...text.matchAll(
        new RegExp(
          label +
            "[ \\t]*(?:£|GBP)?[ \\t]*(-?[\\d,]+\\.\\d{2})(?=[ \\t\\r\\n]|$)",
          "gi",
        ),
      ),
    ];
    const values = [
      ...new Set(
        matches.map((m) => Math.round(Number(m[1].replaceAll(",", "")) * 100)),
      ),
    ];
    return values.length === 1 ? values[0] : undefined;
  };
  const revenue = amount("Order value incl\\.? VAT");
  const commission = amount("Commission incl\\.? VAT");
  const payout = amount("Net payout");
  const compensationLabel = "Compensation from Hygglo";
  const compensation = amount(compensationLabel);
  const lender_fee =
    commission === undefined ? undefined : Math.abs(commission);
  const renter_fee = amount(
    "(?:Borrower|Renter) (?:service )?fee(?: incl\\.? VAT)?",
  );
  const currency = /£|GBP|GB\d{9}|Hygglo Ltd/i.test(text) ? "GBP" : "UNKNOWN";
  const reconciles =
    revenue !== undefined &&
    lender_fee !== undefined &&
    payout !== undefined &&
    (!new RegExp(compensationLabel, "i").test(text) || compensation !== undefined) &&
    revenue - lender_fee + (compensation ?? 0) === payout;
  return {
    amounts: {
      ...(revenue === undefined ? {} : { revenue }),
      ...(lender_fee === undefined ? {} : { lender_fee }),
      ...(renter_fee === undefined ? {} : { renter_fee }),
      ...(compensation === undefined ? {} : { compensation }),
      ...(payout === undefined ? {} : { payout }),
      currency,
    },
    verified: reconciles && currency === "GBP",
  };
}

/** The rental portion of a fully reconciled invoice, excluding compensation. */
export function invoiceRentalNetPence(invoice: {
  status: string;
  amounts?: { revenue?: number; lender_fee?: number; compensation?: number; payout?: number; currency: string };
}): number | undefined {
  const a = invoice.amounts;
  if (invoice.status !== "ready" || !a || a.currency !== "GBP") return undefined;
  const { revenue, lender_fee, payout } = a;
  const compensation = a.compensation ?? 0;
  if (![revenue, lender_fee, payout, compensation].every(n => Number.isSafeInteger(n) && (n as number) >= 0)) return undefined;
  if (revenue! - lender_fee! + compensation !== payout || lender_fee! > revenue!) return undefined;
  return revenue! - lender_fee!;
}
