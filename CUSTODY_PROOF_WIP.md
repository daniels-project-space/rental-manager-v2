# Continuous custody investigation — do not release

This branch contains deliberately failing synthetic regressions and is not a deployable fix.

Current shared availability and the website stock snapshot merge separate orders when account, renter and kit match, without proof of one physical custody chain. Dashboard conflict detection merges by name alone. The tests show undercounting at all three boundaries. A separate claim-admission fixture confirms that path currently counts two independent rows and rejects an over-capacity claim, so the snapshot and claim authority disagree.

A blanket switch to independent orders would remove that undercount but can block genuine extensions. An older worktree proposes an owner-confirmed link; it cannot be copied unchanged. Any implementation must preserve the newer shared stock cache and its invalidation/version fingerprint, website snapshots and claims, interactive and automated inquiry paths, dashboard conflicts, owner authorization and audit, precise physical basket and account/renter provenance, stale source changes, unlinking and replay/concurrency. A linked chain must stop merging if the source proof or a connecting relationship is removed or changes; row-local group labels alone do not prove an intact chain.

The production aggregate sampled 55 confirmed/ongoing/pending-review reservations, with no status window capped at 150. It found one overlapping same-account/renter/recorded-kit candidate pair among 13 rows with directly stored allocations. It did not establish whether the pair is a true extension; other records may resolve through the product index. No identifying details were returned and no live reservation or provider was modified.
