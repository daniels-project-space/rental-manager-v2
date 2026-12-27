# Website rental truth fixes: owner-approved live data steps after deploy

Code in this branch needs no migration to run. These live rows still hold old facts and need a one-time, owner-approved change after deploy. Nothing here has been run.

## Calendar photos (website rentals)
- No migration needed. Existing website mirrors show each item's own catalogue photo straight away. The next sync adds item-keyed hints, including the website line photo for single-item listings, without changing saved revisions.
- Optional clean-up: some `items.image_url` values are kit shots shared by several items (for example the 24-70 GM, FX3, tripod, Forza 300, BMPCC set and Tilta rig). Those tiles now show a placeholder instead of another item's photo until each item gets its own photo.

## Paid pending-verification website rentals
- After the website and Rental Manager are both deployed, re-send the 5 stuck bookings (suffixes 8m8t0e, 8me40d, 8m7njd, 8jbp4k, 8hm950) from the website delivery queue. A newer revision now amends the existing paid hold instead of returning `request_conflict`, and a full mirror replaces the money-only placeholder for the same revision.
- Website side, still to do: send paid pending rentals as full reservations in `forRmv2SyncPage` (not only `stockReviewFinancial`), store the real RM status in `rmv2SyncError`, and find what bumps `rmv2Revision` (8jbp4k is at 423, 8hm950 at 671).

## Inventory truth (Daniel, 26 Dec 2026)
- **Sony FX3:** 3 rentable units, and the 4th is retired or in repair. The live `items` row "Sony FX3" has `qty: 4`. Set it to `qty: 3`, or keep 4 and record the 4th unit as in repair. No code hardcodes the FX3 count; tests use `qty: 4` only as fixtures.
- **DZOFilm Vespid:** Daniel owns a 5-lens set (16/25/50/75/125mm), and the 100mm single is retired. The live `items` row "DZOFilm Vespid 3-Lens Set" (included_with_rental: 25/50/75) should be renamed and its contents set to the 5 lenses. Hygglo listing 958208 "Vespid 100mm" (and the 6x set listing) should be unpublished or retired in the owner's Hygglo account.
  - `convex/lib/stocked_catalogue_review.ts` is the applied 16 Oct 2026 one-off review. It deliberately guards the old 3-lens record, so it will refuse to run after the item is updated. That is expected, and it was left unchanged.
  - The static Vespid lists in `lib/inventory_categories.ts` and `lib/listing_photo_reference.ts` (listing 3735587) belong to the `leo` account's 6-lens set, not DB Cinema's, so they were left unchanged.
- Not changed, per Daniel: exact 3-day/7-day pricing, open calendar queries, and Hygglo unpublish not retiring website listings.
