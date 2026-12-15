import { invoiceRentalNetPence } from "./invoices";

type Invoice = Parameters<typeof invoiceRentalNetPence>[0];

/** Preserve unresolved values for review instead of guessing their units. */
export function resolveHyggloRentalEarnings(
  net: number | undefined,
  gross: number | undefined,
  previous: { net?: number; review?: boolean; reported?: number },
  invoice?: Invoice | null,
  providerRental?: number,
  providerReturned = false,
): { net?: number; review?: boolean; reported?: number; invoiceBacked?: boolean } {
  if (net === undefined || !Number.isFinite(net)) {
    return previous;
  }
  const rentalPence = invoice ? invoiceRentalNetPence(invoice) : undefined;
  const providerNetPence = Math.round(net * 100);
  const payoutMatches = invoice?.amounts?.payout === providerNetPence;
  const rentalMatches = providerReturned && typeof providerRental === "number" && Number.isFinite(providerRental) &&
    Math.round(providerRental * 100) === invoice?.amounts?.revenue &&
    typeof invoice?.amounts?.payout === "number" && providerNetPence >= invoice.amounts.payout;
  if (rentalPence !== undefined && (payoutMatches || rentalMatches)) {
    return { net: rentalPence / 100, review: payoutMatches ? undefined : true as const, reported: net, invoiceBacked: true as const };
  }
  if (invoice?.amounts?.payout !== undefined && invoice.amounts.payout !== providerNetPence)
    return { net: previous.net, review: true as const, reported: net };
  if (gross === undefined || !Number.isFinite(gross) || net <= gross) {
    return { net, review: undefined, reported: undefined };
  }
  return { net: previous.net, review: true as const, reported: net };
}
