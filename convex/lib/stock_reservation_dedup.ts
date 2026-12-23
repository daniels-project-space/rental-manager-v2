import { type ReservationRow } from "./reservations/predicates";

/** Use a provider order, legacy order, or the database row itself as identity. */
export function stockReservationIdentity(row: ReservationRow): string | undefined {
  if (row.account_slug && row.hygglo_order_id) return JSON.stringify(["provider", row.account_slug, row.hygglo_order_id]);
  if (row.account_slug && row.v1_rental_id) return JSON.stringify(["legacy", row.account_slug, row.v1_rental_id]);
  return row._id ? `D:${row._id}` : undefined;
}

/** Deduplicate only repeated reads of the same database row for stock. */
export function dedupStockReservations<T extends ReservationRow>(rows: T[]): T[] {
  const seen = new Map<string, T>();
  rows.forEach((row, index) => {
    // Keep distinct copies until their per-item occupancy can be compared.
    const key = row._id ? `D:${row._id}` : `unidentified:${index}`;
    if (!seen.has(key)) seen.set(key, row);
  });
  return [...seen.values()];
}
