/** A retained compensation record can be excluded from every revenue calculation. */
export function claimRevenuePayout(claim: {
  credited_to_month?: string;
  payout_amount_gbp?: number;
  revenue_excluded_at?: number;
}): number {
  const amount = claim.payout_amount_gbp;
  return claim.revenue_excluded_at === undefined && !!claim.credited_to_month &&
    typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : 0;
}
