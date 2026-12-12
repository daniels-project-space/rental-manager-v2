/**
 * Daniel's approved go-live default #4 (verified 11 Dec 2026).
 *
 * Codes are the Hygglo public-listing slug prefix (`/i/<code>-…`) on
 * hearty-oyster-600, with account LEO / DIOGO / DANIEL (dbcinema).
 * LEO_A6D and DANIEL_D21 are the only stock-bound rows that carry that
 * code as a location slug; their canonical public slug is different.
 * LEO_EA6's canonical slug is shared by a second, already-rentable
 * V-mount listing; only the Sennheiser row is in the clear set.
 *
 * Clearing means the verified binding is rentable. Held rows keep the
 * current marketing flag. Every other listing, including the unbound
 * marketing catalogue, is unchanged.
 */

export type GoLiveAccount = "leo" | "diogo" | "dbcinema";

export type GoLiveListing = {
  code: string;
  account: GoLiveAccount;
  productId: number;
};

/** Thirteen stock-bound listings whose bindings were verified. */
export const GO_LIVE_CLEARED_LISTINGS: readonly GoLiveListing[] = [
  { code: "LEO_155", account: "leo", productId: 1172906 },
  { code: "LEO_534", account: "leo", productId: 1172912 },
  { code: "LEO_EA6", account: "leo", productId: 1172909 },
  { code: "LEO_A6D", account: "leo", productId: 1107041 },
  { code: "LEO_FD5", account: "leo", productId: 1172930 },
  { code: "LEO_EA9", account: "leo", productId: 1172916 },
  { code: "DIOGO_E46", account: "diogo", productId: 1173851 },
  { code: "DANIEL_BD4", account: "dbcinema", productId: 1103093 },
  { code: "DANIEL_376", account: "dbcinema", productId: 1103094 },
  { code: "DANIEL_9EE", account: "dbcinema", productId: 1103097 },
  { code: "DANIEL_0F3", account: "dbcinema", productId: 1103098 },
  { code: "DANIEL_D21", account: "dbcinema", productId: 943569 },
  { code: "DANIEL_010", account: "dbcinema", productId: 1103107 },
];

/** Leave these marketing decisions untouched. */
export const GO_LIVE_HELD_LISTINGS: readonly GoLiveListing[] = [
  { code: "LEO_E20", account: "leo", productId: 1172914 },
  { code: "DANIEL_C80", account: "dbcinema", productId: 1122874 },
  { code: "DANIEL_C80", account: "dbcinema", productId: 997628 },
];

const clearedKeys = new Set(GO_LIVE_CLEARED_LISTINGS.map(row => `${row.account}#${row.productId}`));
const heldKeys = new Set(GO_LIVE_HELD_LISTINGS.map(row => `${row.account}#${row.productId}`));

function listingKey(product: { accountSlug?: string; account?: string; productId?: number }) {
  const account = product.accountSlug ?? product.account;
  return typeof account === "string" && typeof product.productId === "number"
    ? `${account}#${product.productId}`
    : "";
}

/** True only for the thirteen verified stock-bound listings. */
export function goLiveClearsMarketing(product: { accountSlug?: string; account?: string; productId?: number }) {
  return clearedKeys.has(listingKey(product));
}

export function goLiveHoldsMarketing(product: { accountSlug?: string; account?: string; productId?: number }) {
  return heldKeys.has(listingKey(product));
}

type DuplicateCopy = { code: string; account: GoLiveAccount; productId: number };

/**
 * Same physical offer on more than one account. The copy on the renter's
 * account wins. DIOGO_651 is the existing 24-70mm GM precedent (diogo's
 * listing, not Leo's twin). The Pyxis bodies are the same rule.
 */
export const RENTER_OWN_DUPLICATE_GROUPS: readonly { name: string; copies: readonly DuplicateCopy[] }[] = [
  {
    name: "Sony 24-70mm f2.8 GM",
    copies: [
      { code: "DIOGO_651", account: "diogo", productId: 1173839 },
      { code: "LEO_C4E", account: "leo", productId: 1097511 },
    ],
  },
  {
    name: "Blackmagic Pyxis body",
    copies: [
      { code: "DIOGO_CA7", account: "diogo", productId: 1173843 },
      { code: "DANIEL_D74", account: "dbcinema", productId: 1103094 },
    ],
  },
];

const protectedDuplicateKeys = new Set(
  RENTER_OWN_DUPLICATE_GROUPS.flatMap(group => group.copies.map(copy => `${copy.account}#${copy.productId}`)),
);

/** Twin propagation must not replace one of these with another account's map. */
export function protectsOwnDuplicateListing(account: string, productId: number) {
  return protectedDuplicateKeys.has(`${account}#${productId}`);
}

/** When a duplicate group is in the candidate set, the renter account's copy wins. */
export function renterOwnDuplicateListing<T extends { account: string; productId: number }>(
  renterAccount: string,
  candidates: readonly T[],
): T | undefined {
  const present = new Set(candidates.map(row => `${row.account}#${row.productId}`));
  for (const group of RENTER_OWN_DUPLICATE_GROUPS) {
    const hits = group.copies.filter(copy => present.has(`${copy.account}#${copy.productId}`));
    if (hits.length < 2) continue;
    const own = hits.find(copy => copy.account === renterAccount);
    if (!own) continue;
    return candidates.find(row => row.account === own.account && row.productId === own.productId);
  }
  return undefined;
}
