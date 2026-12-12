import { describe, expect, it } from "vitest";
import { resolvedMarketingOnly } from "./power_listing_identity";
import {
  GO_LIVE_CLEARED_LISTINGS,
  GO_LIVE_HELD_LISTINGS,
  goLiveClearsMarketing,
  protectsOwnDuplicateListing,
  renterOwnDuplicateListing,
} from "./go_live_listing_default";

const bound = { complete: true, owned: true, components: [{ item_id: "body" }] };

describe("go-live default #4 marketing clearance", () => {
  it("clears marketing on each verified stock-bound listing", () => {
    expect(GO_LIVE_CLEARED_LISTINGS).toHaveLength(13);
    for (const listing of GO_LIVE_CLEARED_LISTINGS) {
      const product = {
        accountSlug: listing.account,
        productId: listing.productId,
        isMarketingOnly: true,
        isMarketingOnlyOverride: true,
        name: listing.code,
      };
      expect(goLiveClearsMarketing(product), listing.code).toBe(true);
      expect(resolvedMarketingOnly(product, bound, [])).toBe(false);
    }
  });

  it("keeps LEO_E20 and DANIEL_C80 held", () => {
    for (const listing of GO_LIVE_HELD_LISTINGS) {
      const product = {
        accountSlug: listing.account,
        productId: listing.productId,
        isMarketingOnly: false,
        isMarketingOnlyOverride: true,
        name: listing.code,
      };
      expect(goLiveClearsMarketing(product), listing.code).toBe(false);
      expect(resolvedMarketingOnly(product, bound, [])).toBe(true);
    }
  });

  it("binds LEO_A6D to product 1172496", () => {
    expect(GO_LIVE_CLEARED_LISTINGS.find(row => row.code === "LEO_A6D")).toEqual({
      code: "LEO_A6D", account: "leo", productId: 1172496,
    });
    expect(goLiveClearsMarketing({ accountSlug: "leo", productId: 1172496 })).toBe(true);
    expect(goLiveClearsMarketing({ accountSlug: "leo", productId: 1107041 })).toBe(false);
    expect(resolvedMarketingOnly({
      accountSlug: "leo", productId: 1172496, isMarketingOnly: true, isMarketingOnlyOverride: true, name: "LEO_A6D",
    }, bound, [])).toBe(false);
  });

  it("leaves unbound marketing listings human", () => {
    const unbound = { accountSlug: "leo", productId: 1172796, isMarketingOnly: true, name: "unbound" };
    expect(goLiveClearsMarketing(unbound)).toBe(false);
    expect(resolvedMarketingOnly(unbound, { complete: false, owned: null, components: [] }, [])).toBe(true);
  });
});

describe("renter's own duplicate listing", () => {
  const pyxis = [
    { account: "diogo", productId: 1173843, code: "DIOGO_CA7" },
    { account: "dbcinema", productId: 1103094, code: "DANIEL_D74" },
  ];
  const gm2470 = [
    { account: "diogo", productId: 1173839, code: "DIOGO_651" },
    { account: "leo", productId: 1097511, code: "LEO_C4E" },
  ];

  it("keeps DIOGO_651 ahead of the Leo twin", () => {
    expect(renterOwnDuplicateListing("diogo", gm2470)?.productId).toBe(1173839);
    expect(renterOwnDuplicateListing("leo", gm2470)?.productId).toBe(1097511);
  });

  it("extends that rule to the duplicate Pyxis bodies", () => {
    expect(renterOwnDuplicateListing("diogo", pyxis)).toMatchObject({ code: "DIOGO_CA7", productId: 1173843 });
    expect(renterOwnDuplicateListing("dbcinema", pyxis)).toMatchObject({ code: "DANIEL_D74", productId: 1103094 });
    expect(protectsOwnDuplicateListing("diogo", 1173843)).toBe(true);
    expect(protectsOwnDuplicateListing("dbcinema", 1103094)).toBe(true);
    expect(protectsOwnDuplicateListing("leo", 1173843)).toBe(false);
  });

  it("does not invent a winner when only one copy is present", () => {
    expect(renterOwnDuplicateListing("diogo", [pyxis[0]])).toBeUndefined();
  });
});
