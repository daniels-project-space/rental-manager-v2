# Rental revenue invariants

- Use the shared monthly revenue eligibility and deduplication contract for the Month Confirmed widget and historical rental totals. Preserve separately credited claims and website cash semantics.
- Hygglo's lender earnings can include compensation as well as rental proceeds. Do not infer currency units from earnings exceeding booking value. Use a reconciled invoice to separate the rental amount, retain uncertainty for review when evidence is incomplete, and prevent compensation being counted twice.
- A manually credited claim can also duplicate rental proceeds. Link invoice-backed claims to their rental and retain the original claim and audit history when correcting a confirmed duplicate. Matching amounts alone do not prove two payments are the same; require evidence or owner confirmation.
- Hygglo's obsolete list can contain completed rentals, and stored cancellation states can become stale. Require fresh provider return evidence before restoring a rental. Count retained cancellation payouts only with a reconciled paid-out invoice and current provider cancellation evidence, using its estimated payout date.
- When a displayed total changes, preserve enough per-rental and per-claim history to explain the change. Test current-month and historical transitions, replay and stale invoice handling, and refresh paths.
