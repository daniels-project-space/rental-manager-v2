# Rental revenue invariants

- Use the shared monthly revenue eligibility and deduplication contract for the Month Confirmed widget and historical rental totals. Preserve separately credited claims and website cash semantics.
- Hygglo's lender earnings can include compensation as well as rental proceeds. Do not infer currency units from earnings exceeding booking value. Use a reconciled invoice to separate the rental amount, retain uncertainty for review when evidence is incomplete, and prevent compensation being counted twice.
- When a displayed total changes, preserve enough per-rental and per-claim history to explain the change. Test current-month and historical transitions, replay and stale invoice handling, and refresh paths.
