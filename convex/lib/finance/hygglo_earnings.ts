import { invoiceRentalNetPence } from "./invoices";

type Invoice = Parameters<typeof invoiceRentalNetPence>[0];

/** Preserve unresolved values for review instead of guessing their units. */
export function resolveHyggloRentalEarnings(
  net: number | undefined,
  gross: number | undefined,
  previous: { net?: number; review?: boolean; reported?: number },
  invoice?: Invoice | null,
) {
  if (net === undefined || !Number.isFinite(net)) {
    return previous;
  }
  if (gross === undefined || !Number.isFinite(gross) || net <= gross) {
    return { net, review: undefined, reported: undefined };
  }
  const rentalPence = invoice ? invoiceRentalNetPence(invoice) : undefined;
  if (rentalPence !== undefined && invoice?.amounts?.payout === Math.round(net * 100)) {
    return { net: rentalPence / 100, review: undefined, reported: net };
  }
  return { net: previous.net, review: true as const, reported: net };
}
