type Review = { bookingId: string; updatedAt: number };

export function StockReviewCountNotice({ count, hasMore }: { count: number; hasMore: boolean }) {
  if (!count) return null;
  return <section aria-label="Website stock reviews" className="mb-3 rounded-lg border border-amber-700/60 bg-amber-950/30 px-4 py-3 text-sm text-amber-100">
    <p className="font-semibold">{count}{hasMore ? "+" : ""} website {count === 1 && !hasMore ? "rental needs" : "rentals need"} stock review</p>
    <p className="mt-1 text-xs text-amber-200/90">Check equipment availability on the website before collection.</p>
    <a className="mt-2 inline-block text-xs underline" href="https://dbcinemarentals.com/admin" target="_blank" rel="noreferrer">Open website admin</a>
  </section>;
}

/** A review is an operational hold, not an instruction to release stock. */
export default function StockReviewNotice({ rows, hasMore }: { rows: Review[]; hasMore: boolean }) {
  if (!rows.length) return null;
  return <section aria-label="Website stock reviews" className="mb-3 rounded-lg border border-amber-700/60 bg-amber-950/30 px-4 py-3 text-sm text-amber-100">
    <p className="font-semibold">{rows.length}{hasMore ? "+" : ""} website {rows.length === 1 && !hasMore ? "rental needs" : "rentals need"} stock review</p>
    <p className="mt-1 text-xs text-amber-200/90">Check equipment availability on the website before collection.</p>
    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
      {rows.map((row, index) => <a key={row.bookingId} className="text-xs underline" target="_blank" rel="noreferrer"
        href={`https://dbcinemarentals.com/admin?rental=${encodeURIComponent(row.bookingId)}`}>
        Review {rows.length === 1 ? "rental" : `rental ${index + 1}`}
      </a>)}
    </div>
  </section>;
}
