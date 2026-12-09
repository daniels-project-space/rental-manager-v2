import optionsNative from "./fixtures/renter-sales-options-native.json";
import {forbiddenFulfillmentClaims} from "../../convex/lib/fulfillment_claims";
import listNative from "./fixtures/renter-sales-list-native.json";
import breakdownNative from "./fixtures/renter-sales-breakdown-native.json";
import pairedNative from "./fixtures/renter-sales-paired-native.json";
import {hasVerifiedNewInquiryContext,unsupportedPriceClaims,type PriceEvidence} from "../../convex/lib/price_claims";
import {renterPriceEvidence} from "./renter-price-evidence";
import { describe, expect, it } from "vitest";
import { availabilityComponentReceipts, currentTurnLabOrderReplay, mergeListingDescriptionKitEvidence, pickupOnlyDeliveryEvidence, recommendationKitEvidence, renterToolReceipts, stockReceipts, successfulGrounding } from "./renter-tool-evidence";
import { normalizeClaimedFacts } from "../../convex/lib/renter_draft_evidence";
import { unsupportedKitClaims } from "../../convex/lib/kit_claims";
import { unsupportedStockClaims,type StockReceipt } from "../../convex/lib/stock_claims";
import currentInquiry from "./fixtures/renter-current-inquiry-basket-stock.json";
import mismatch from "./fixtures/renter-product-name-mismatch.json";

it("recovers only an exact same-turn referral restore from the current Lab order read", () => {
  const result = {
    account_slug: "dbcinema", days: 1, start_date: "2026-12-12", end_date: "2026-12-12", total_gbp: 50,
    lines: [{ product_id: 1103089, name: "BMPCC 6K Full Frame", qty: 1, daily_price_gbp: 50, effective_rate_gbp: 50, line_total_gbp: 50 }],
    same_turn_replay: { source: "native_lab_amendment", action: "restore_referral_basket", thread_id: "__probe__friend", account_slug: "dbcinema",
      request_message_id: "friend-inbound", start_date: "2026-12-12", end_date: "2026-12-12", items: [{ product_id: 1103089, qty: 1 }] },
  };
  const receipt = renterToolReceipts([{ toolName: "get_order_edit_state", toolCallId: "retry-state", result }]);
  expect(currentTurnLabOrderReplay(receipt, { threadId: "__probe__friend", accountSlug: "dbcinema", requestMessageId: "friend-inbound" })).toEqual(result);
  const savedOrderPrices = renterPriceEvidence([{ tool: "get_lab_order", call_id: "same-turn-replay:lab-order", result }]);
  expect(savedOrderPrices).toContainEqual(expect.objectContaining({ kind: "basket", total_gbp: 50, source: "lab_order_quote" }));
  expect(unsupportedPriceClaims("I added the BMPCC 6K Full Frame kit to your rental request. Total: £50.", savedOrderPrices,
    { start_date: "2026-12-12", end_date: "2026-12-12", items: [{ name: "BMPCC 6K Full Frame", quantity: 1 }] })).toEqual([]);
  for (const expected of [
    { threadId: "__probe__other", accountSlug: "dbcinema", requestMessageId: "friend-inbound" },
    { threadId: "__probe__friend", accountSlug: "leo", requestMessageId: "friend-inbound" },
    { threadId: "__probe__friend", accountSlug: "dbcinema", requestMessageId: "another-message" },
  ]) expect(currentTurnLabOrderReplay(receipt, expected)).toBeUndefined();
  expect(currentTurnLabOrderReplay(renterToolReceipts([{ toolName: "get_order_edit_state", result: {
    ...result, lines: [{ ...result.lines[0], product_id: 999 }],
  } }]), { threadId: "__probe__friend", accountSlug: "dbcinema", requestMessageId: "friend-inbound" })).toBeUndefined();
  expect(currentTurnLabOrderReplay(renterToolReceipts([{ toolName: "get_order_edit_state", result: {
    ...result, same_turn_replay: { ...result.same_turn_replay, action: "unrelated_change" },
  } }]), { threadId: "__probe__friend", accountSlug: "dbcinema", requestMessageId: "friend-inbound" })).toBeUndefined();
});

it("accepts pickup-only delivery evidence only for the latest exact account and thread check", () => {
  const matching = renterToolReceipts([{ toolName: "check_location", toolCallId: "delivery-1", result: {
    ok: false, delivery_status: "pickup_only", account_slug: "diogo", thread_id: "__probe__one",
  } }])[0];
  expect(pickupOnlyDeliveryEvidence([matching], "diogo", "__probe__one")).toEqual({
    status: "pickup_only", account_slug: "diogo", thread_id: "__probe__one",
  });
  expect(pickupOnlyDeliveryEvidence([matching], "dbcinema", "__probe__one")).toBeUndefined();
  expect(pickupOnlyDeliveryEvidence([matching], "diogo", "__probe__other")).toBeUndefined();
  expect(pickupOnlyDeliveryEvidence([
    matching,
    { tool: "check_location", call_id: "delivery-2", result: {
      ok: true, delivery_status: "checkout_verification_required", account_slug: "diogo", thread_id: "__probe__one",
    } },
  ], "diogo", "__probe__one")).toBeUndefined();
});

it("carries only verified per-listing kit contents from a successful Native swap quote",()=>{
 const result={ok:true,source:"native_lab_proposal",added_kit_evidence:[{name:"Sony A7 III",source:"physical_mapping_and_inventory",contents:["3x Sony NP-FZ100 batteries"]}]};
 const receipt=renterToolReceipts([{toolName:"quote_booking_replacement",toolCallId:"swap",result}]);
 expect(recommendationKitEvidence(receipt)).toEqual([expect.objectContaining({contents:["3x Sony NP-FZ100 batteries"]})]);
 expect(recommendationKitEvidence(renterToolReceipts([{toolName:"quote_booking_replacement",toolCallId:"swap",result:{...result,ok:false}}]))).toEqual([]);
 expect(recommendationKitEvidence(renterToolReceipts([{toolName:"quote_booking_replacement",toolCallId:"swap",result:{...result,added_kit_evidence:[{...result.added_kit_evidence[0],source:"listing_text"}]}}]))).toEqual([]);
 const ownerResult={...result,added_kit_evidence:[{name:"BMPCC 6K Full Frame Kit",source:"physical_mapping_and_owner_confirmed_listing",contents:["5× NP-F570 batteries","1× Lexar Professional 1TB CFexpress Type B card"]}]};
 expect(recommendationKitEvidence(renterToolReceipts([{toolName:"quote_booking_addition",toolCallId:"add",result:ownerResult}]))).toEqual([
  expect.objectContaining({contents:["5× NP-F570 batteries","1× Lexar Professional 1TB CFexpress Type B card"]}),
 ]);
});

it("attaches accessory claims only from the exact active listing's successful online description",()=>{
 const description="Included in this rental set\n• 1× 1TB Lexar Professional CFexpress Type B card\n• 1× Battery charger\nAbout us\n• Pickup in Central London\nPopular Combos\n• DJI RS3 Pro";
 const base=[{names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries"],account_slug:"dbcinema",product_id:1103089}];
 const result={items:[{product_id:1103089,account_slug:"dbcinema",listing_description:description,listing_description_source:"online_listings",listing_description_updated_at:123}]};
 const active=[{product_id:1103089,name:"BMPCC 6K Full Frame",listing_name:"BMPCC 6K FF listing",kind:"camera"}];
 const merged=mergeListingDescriptionKitEvidence(base,renterToolReceipts([{toolName:"get_listing_context",toolCallId:"listing",result}]),"dbcinema",active);
 expect(merged).toHaveLength(1);
 expect(merged[0]).toMatchObject({listing_source:"online_listings",listing_account_slug:"dbcinema",listing_product_id:1103089,listing_description_updated_at:123});
 expect(merged[0].listing_contents).toEqual(["1× 1TB Lexar Professional CFexpress Type B card","1× Battery charger"]);
 expect(merged[0].listing_contents?.join(" ")).not.toMatch(/Pickup|DJI RS3/);
 expect(mergeListingDescriptionKitEvidence(base,renterToolReceipts([{toolName:"get_listing_context",result}]),"leo",active)).toEqual(base);
 expect(mergeListingDescriptionKitEvidence(base,renterToolReceipts([{toolName:"get_listing_context",result:{...result,items:[{...result.items[0],product_id:999}]}}]),"dbcinema",active)).toEqual(base);
 expect(mergeListingDescriptionKitEvidence(base,renterToolReceipts([{toolName:"get_listing_context",result:{...result,items:[{...result.items[0],listing_description_source:"seller_text"}]}}]),"dbcinema",active)).toEqual(base);
});

it("joins an unscoped physical kit receipt to its unique exact listing before checking listing-attributed accessory claims",()=>{
 const description="Included in this rental set\n• 1× Battery charger\nAbout us\n• Pickup in Central London";
 const physical=[{names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries"],kind:"camera"}];
 const result={items:[{product_id:1103089,account_slug:"dbcinema",listing_description:description,listing_description_source:"online_listings",listing_description_updated_at:123}]};
 const active=[{product_id:1103089,name:"BMPCC 6K Full Frame",listing_name:"BMPCC 6K FF listing",kind:"camera"}];
 const merged=mergeListingDescriptionKitEvidence(physical,renterToolReceipts([{toolName:"get_listing_context",toolCallId:"listing",result}]),"dbcinema",active);
 expect(merged).toHaveLength(1);
 expect(merged[0]).toMatchObject({account_slug:"dbcinema",product_id:1103089,listing_source:"online_listings",listing_product_id:1103089});
 expect(unsupportedKitClaims("The listing also notes a battery charger as included.",merged,["BMPCC 6K Full Frame"])).toEqual([]);
});

it("grounds the Diogo FX3 cage and case reply in its exact online listing, not the physical manifest",()=>{
 const description="In this kit, you'll find everything you need to start shooting:\n• Sony FX3 camera body\n• 320GB Lexar CFexpress Type A card\n• Camera cage\n• 3 Sony NP-FZ100 batteries\n• Protective carrying case\n\nChargers are included. Only proprietary charging cables are supplied; standard USB-C/USB 2.0 leads are not included.";
 const physical=[{names:["Sony FX3"],contents:["3× Sony NP-FZ100 batteries","320GB Lexar CFexpress Type A card","Sony dual battery charger"],account_slug:"diogo",product_id:1173763}];
 const listing={items:[{product_id:1173763,account_slug:"diogo",listing_description:description,listing_description_source:"online_listings",listing_description_updated_at:456}]};
 const active=[{product_id:1173763,name:"Sony FX3",listing_name:"Sony FX3 Camera Kit",kind:"camera"}];
 const receipts=renterToolReceipts([{toolName:"get_listing_context",toolCallId:"fx3-listing",result:listing}]);
 const merged=mergeListingDescriptionKitEvidence(physical,receipts,"diogo",active);
 expect(merged[0].listing_contents).toEqual([
  "Sony FX3 camera body","320GB Lexar CFexpress Type A card","Camera cage",
  "3 Sony NP-FZ100 batteries","Protective carrying case",
 ]);
 const candidate="Yes, as noted in the listing, the kit includes a camera cage and a protective carrying case. The charger is a Sony dual battery charger. For cables, I only supply proprietary charging cables, so if you need a standard USB-C cable, please bring your own.";
 expect(unsupportedKitClaims(candidate,merged,["Sony FX3"])).toEqual([]);
 expect(unsupportedKitClaims(candidate,mergeListingDescriptionKitEvidence(physical,receipts,"leo",active),["Sony FX3"])).not.toEqual([]);
 const sellerText={items:[{...listing.items[0],listing_description_source:"seller_text"}]};
 expect(unsupportedKitClaims(candidate,mergeListingDescriptionKitEvidence(physical,renterToolReceipts([{toolName:"get_listing_context",result:sellerText}]),"diogo",active),["Sony FX3"])).not.toEqual([]);
});

it("does not join listing text when same-name physical kit evidence is ambiguous",()=>{
 const description="Included in this rental set\n• 1× Battery charger";
 const physical=[{names:["BMPCC 6K Full Frame"],contents:["5× NP-F570 batteries"]},{names:["BMPCC 6K Full Frame"],contents:["3× NP-F570 batteries"]}];
 const result={items:[{product_id:1103089,account_slug:"dbcinema",listing_description:description,listing_description_source:"online_listings"}]};
 const active=[{product_id:1103089,name:"BMPCC 6K Full Frame",kind:"camera"}];
 const merged=mergeListingDescriptionKitEvidence(physical,renterToolReceipts([{toolName:"get_listing_context",result}]),"dbcinema",active);
 expect(merged).toHaveLength(3);
 expect(unsupportedKitClaims("The listing also notes a battery charger as included.",merged,["BMPCC 6K Full Frame"])).not.toEqual([]);
});

describe("untrusted claimed-fact diagnostics", () => {
  it("accepts missing call attribution without manufacturing proof or crashing Lab persistence", () => {
    expect(normalizeClaimedFacts([{ kind: "item_included", value: "Battery charger, cables", sourceTool: "preloaded_facts" }]))
      .toEqual([{ kind: "item_included", value: "Battery charger, cables", sourceTool: "preloaded_facts", sourceCallId: "", verified: false }]);
  });
  it("rejects malformed rows and overrides model-supplied verification", () => {
    expect(normalizeClaimedFacts({ kind: "item_included" })).toEqual([]);
    expect(normalizeClaimedFacts([null, { kind: 1, value: "Bad" }, { kind: "spec", value: 42 }])).toEqual([]);
    expect(normalizeClaimedFacts([{ kind: "spec", value: "Claim", verified: true, sourceCallId: 7 }]))
      .toEqual([{ kind: "spec", value: "Claim", sourceTool: "unattributed", sourceCallId: "", verified: false }]);
  });
});

const stock = { available: true, owned: true, item_name: "Sony FX3", start_date: "2026-10-02", end_date: "2026-10-04", requested_units: 1, free_units: 1, checked_at: 12345 };
it("uses identical Native physical stock proof for server hydration and Mastra without qualifying the kit",()=>{
 const parent={tool:"check_basket_availability",call_id:"captured-current-inquiry",result:currentInquiry.native};
 const hydrated=[parent,...availabilityComponentReceipts(parent)];
 expect(hydrated).toEqual(renterToolReceipts([{toolName:parent.tool,toolCallId:parent.call_id,result:parent.result}]));
 expect(stockReceipts([parent])).toEqual([]);expect(parent.result.technical_qualification.verified).toBe(false);
 const proof=stockReceipts(hydrated).map(({result:r,call_id})=>({...r,item:r.item_name,quantity:r.requested_units,call_id})) as unknown as StockReceipt[];
 expect(proof).toHaveLength(4);
 const check=(receipts=proof)=>unsupportedStockClaims(currentInquiry.candidate,receipts,currentInquiry.request);
 expect(check()).toEqual([]);
 expect(check(proof.filter(r=>r.item!=="Canon EF 24-105mm f4"))).not.toEqual([]);
 expect(check(proof.map(r=>r.item==="NP-F570 batteries"?{...r,quantity:4}:r))).not.toEqual([]);
 expect(check(proof.map(r=>({...r,start_date:"2026-10-22",end_date:"2026-10-23"})))).not.toEqual([]);
 expect(check(proof.map(r=>r.item==="Canon EF 24-105mm f4"?{...r,available:false}:r))).not.toEqual([]);
 expect(availabilityComponentReceipts({...parent,result:{...parent.result,ok:false}})).toEqual([]);
 expect(availabilityComponentReceipts({...parent,tool:"search_knowledge"})).toEqual([]);
});
it("rejects the real Native product-ID/name mismatch instead of harvesting its aggregate echo",()=>{
 const harvested=stockReceipts(renterToolReceipts([{toolName:"check_availability",toolCallId:"captured-native-mismatch",result:mismatch}]));
 expect(harvested.map(r=>r.result.item_name)).not.toContain("Sony FX3");
 expect(harvested.map(r=>r.result.item_name)).toContain("BMPCC 6K Pro");
 const receipts=harvested.map(r=>({item:String(r.result.item_name),start_date:String(r.result.start_date),end_date:String(r.result.end_date),quantity:Number(r.result.requested_units),available:r.result.available as boolean|null,free_units:r.result.free_units as number|null,checked_at:Number(r.result.checked_at),call_id:r.call_id}));
 expect(unsupportedStockClaims("Sony FX3 is available for 20 to 21 October.",receipts,{start_date:"2026-10-20",end_date:"2026-10-21",items:[{name:"BMPCC 6K Full Frame",quantity:1}]})).not.toEqual([]);
});
it("does not turn a failed aggregate proposal into an independent negative camera receipt",()=>{
 const result={...stock,item_name:"BMPCC 6K Pro",available:false,stock_scope:"proposed_basket",components:[{...stock,item_name:"BMPCC 6K Pro"},{...stock,item_name:"NP-F570 batteries",available:false}]};
 expect(stockReceipts(renterToolReceipts([{toolName:"check_availability",result}])).map(r=>[r.result.item_name,r.result.available])).toEqual([["BMPCC 6K Pro",true],["NP-F570 batteries",false]]);
});
describe("successful tool receipts", () => {
  it("retains only an exact, independently checked non-rentable recommendation target", () => {
    const target = { item_id: "target-id", item_name: "Sony A7S III", source: "shared_inventory_confirmed_rentals",
      available: false, owned: false, start_date: "2026-11-26", end_date: "2026-11-26", requested_units: 1,
      free_units: 0, checked_at: 1 };
    const result = { target_identity_resolved: true, target_rentable: false, target_item_id: "target-id",
      target: "Sony A7S III", target_stock_receipt: target, alternatives: [] };
    const harvest = (value: unknown) => stockReceipts(renterToolReceipts([{ toolName: "find_owned_alternatives", toolCallId: "one", result: value }]));
    expect(harvest(result).map(r => r.result.item_name)).toEqual(["Sony A7S III"]);
    for (const changed of [
      { ...result, target_identity_resolved: false }, { ...result, target_rentable: true },
      { ...result, target_item_id: "different" }, { ...result, target: "Sony A7 III" },
      { ...result, target_stock_receipt: { ...target, owned: true } },
      { ...result, target_stock_receipt: { ...target, source: "model" } },
      { ...result, target_stock_receipt: { ...target, available: true } },
    ]) expect(harvest(changed)).toEqual([]);
  });
  it("carries authoritative alternative kits without accepting call arguments or marketing prose", () => {
    const a = { name: "BMPCC 6K Full Frame", listing_name: "Misleading SEO title", kit_source: "physical_mapping_and_inventory", kit_contents: ["NP-F570 batteries", "1TB CFexpress Type B"] };
    const argsOnly = renterToolReceipts([{ payload: { toolName: "find_owned_alternatives", args: { alternatives: [a] } } }]);
    expect(recommendationKitEvidence(argsOnly)).toEqual([]);
    const receipts = renterToolReceipts([{ payload: { toolName: "find_owned_alternatives", result: { alternatives: [a, { ...a, name: "Unknown kit", kit_source: "unknown", included: "SEO says charger" }] } } }]);
    expect(recommendationKitEvidence(receipts)).toEqual([{ names: ["BMPCC 6K Full Frame", "6K Full Frame", "Blackmagic 6K Full Frame", "Blackmagic Pocket Cinema Camera 6K Full Frame", "Blackmagic Cinema Camera 6K Full Frame", "BMPCC 6K FF", "Blackmagic 6K FF", "6K FF", a.listing_name], contents: a.kit_contents }]);
    expect(recommendationKitEvidence([{...receipts[0],result:{alternatives:[{...a,kind:"camera"}]}}])[0].kind).toBe("camera");
  });
  it("never grounds a call that has no successful result", () => {
    const receipts = renterToolReceipts([{ toolCalls: [{ payload: { toolName: "check_availability", args: stock } }] }]);
    expect(successfulGrounding(receipts).availability).toBe(false);
  });
  it("reads real Mastra nested and older result shapes", () => {
    for (const steps of [[{ type: "tool-result", payload: { toolName: "check_availability", toolCallId: "one", result: stock } }], [{ toolResults: [{ toolName: "check_availability", toolCallId: "one", output: stock }] }]]) {
      expect(renterToolReceipts(steps)[0].call_id).toBe("one");
      expect(successfulGrounding(renterToolReceipts(steps)).availability).toBe(true);
    }
  });
  it("does not authorize positive claims from errors, unknowns or unowned stock", () => {
    for (const result of [{ ...stock, error: "timeout" }, { ...stock, available: null }, { ...stock, owned: false }, { ...stock, found: false }])
      expect(successfulGrounding(renterToolReceipts([{ payload: { toolName: "check_availability", result } }])).availability).toBe(false);
  });
  it("retains only the typed duplicate-listing price choice from a failed tool result", () => {
    const choice = { ok: false, error: "Choose a listing", selection_required: true, reason: "multiple_verified_listings",
      source: "verified_listing_choices", account_slug: "leo", thread_id: "__probe__choice", matched_canonical: "BMPCC 6K Pro",
      listing_options: [{ product_id: 1, option_label: "Option 1", daily_rate_gbp: 35, source: "hygglo_tier" }, { product_id: 2, option_label: "Option 2", daily_rate_gbp: 47, source: "hygglo_listing" }] };
    expect(renterToolReceipts([{ payload: { toolName: "quote_booking_addition", toolCallId: "choice", result: choice } }])).toEqual([
      { tool: "quote_booking_addition", call_id: "choice", result: choice },
    ]);
    expect(renterToolReceipts([{ payload: { toolName: "quote_booking_addition", result: { ...choice, source: undefined } } }])).toEqual([]);
    expect(renterToolReceipts([{ payload: { toolName: "lookup_pricing", result: { ...choice } } }])).toEqual([]);
  });
  it("a negative verdict never authorizes a positive verdict", () => {
    const grounded = successfulGrounding(renterToolReceipts([{ payload: { toolName: "check_availability", result: { ...stock, available: false } } }]));
    expect(grounded).toMatchObject({ availability: false, unavailability: true });
  });
  it("knowledge and failed pricing searches are not stock or price evidence", () => {
    const receipts = renterToolReceipts([{ payload: { toolName: "search_knowledge", result: { price: 20 } } }, { payload: { toolName: "lookup_pricing", result: { found: false } } }]);
    expect(successfulGrounding(receipts)).toEqual({ availability: false, unavailability: false, price: false, specs: false });
  });
  it("keeps date-checked alternatives scoped to the checked option", () => {
    const receipts = renterToolReceipts([{ payload: { toolName: "find_owned_alternatives", toolCallId: "alternatives", result: { alternatives: [{ name: "Sony FX3", availability: { ...stock, quantity: 2 } }, { name: "Sony A7 III", availability: null }] } } }]);
    expect(successfulGrounding(receipts).availability).toBe(true);
    expect(receipts.filter((r) => r.tool === "check_availability")).toHaveLength(1);
    expect(receipts[1].result.requested_units).toBe(2);
  });
  it("keeps successful stock proof from a simulated order change", () => {
    const receipts = renterToolReceipts([{ payload: { toolName: "modify_booking", toolCallId: "change", result: { ok: true, stock_receipt: stock } } }]);
    expect(successfulGrounding(receipts).availability).toBe(true);
    expect(receipts[1].call_id).toBe("change:mutation-stock");
  });
  it("retains independently checked stock from a rejected amendment without claiming a successful edit", () => {
    const receipts = renterToolReceipts([{ payload: { toolName: "modify_booking", toolCallId: "amend", result: { ok: false, error: "No dates changed", stock_receipts: [{ ...stock, item_id: "camera", available: false, source: "shared_inventory_confirmed_rentals" }] } } }]);
    expect(receipts.some(r => r.tool === "modify_booking")).toBe(false);
    expect(successfulGrounding(receipts)).toMatchObject({ availability: false, unavailability: true });
    expect(stockReceipts(receipts)[0].call_id).toBe("amend:amendment-stock:camera");
    expect(renterToolReceipts([{ payload: { toolName: "modify_booking", args: { stock_receipts: [stock] } } }])).toEqual([]);
  });
  it("drops partial telemetry and duplicate receipt events before persistence", () => {
    const steps = [{ payload: { toolName: "check_availability", toolCallId: "one", result: stock } }, { payload: { toolName: "check_availability", toolCallId: "one", result: { ...stock } } }, { payload: { toolName: "check_availability", toolCallId: "one", result: { toolCallId: "one" } } }];
    expect(stockReceipts(renterToolReceipts(steps))).toHaveLength(1);
    expect(successfulGrounding(renterToolReceipts(steps)).availability).toBe(true);
  });
  it("retains independent stock receipts inside a whole-kit result", () => {
    const steps = [{ payload: { toolName: "check_availability", toolCallId: "kit", result: { ...stock, item_name: "Two camera kit", available: false, components: [{ ...stock, item_id: "camera", requested_units: 2, available: false }, { ...stock, item_name: "Sony GM 24-70", item_id: "lens", requested_units: 2 }] } } }];
    const receipts = stockReceipts(renterToolReceipts(steps));
    expect(receipts).toHaveLength(3);
    expect(receipts.map((r) => r.result.item_name)).toEqual(["Two camera kit", "Sony FX3", "Sony GM 24-70"]);
    expect(receipts[1].result.requested_units).toBe(2);
  });

});


it("carries the alternative's native item kind into stock evidence without borrowing the model's category",()=>{
 const receipts=renterToolReceipts([{payload:{toolName:"find_owned_alternatives",toolCallId:"lens",args:{kind:"camera"},result:{alternatives:[{name:"Canon EF 16-35mm f2.8",kind:"lens",availability:{...stock,quantity:1}}]}}}]);
 expect(stockReceipts(receipts)[0].result).toMatchObject({item_name:"Canon EF 16-35mm f2.8",kind:"lens",requested_units:1});
 const noKind=renterToolReceipts([{payload:{toolName:"find_owned_alternatives",toolCallId:"unknown",args:{kind:"lens"},result:{alternatives:[{name:"Unknown item",availability:{...stock,quantity:1}}]}}}]);
 expect(stockReceipts(noKind)[0].result.kind).toBeUndefined();
});

it("retains Native failed recommendation basket checks without a positive alternative",()=>{
  const stock={source:"shared_inventory_confirmed_rentals",item_id:"pro",item_name:"BMPCC 6K Pro",kind:"camera",available:false,owned:true,requested_units:2,free_units:1,start_date:"2026-10-20",end_date:"2026-10-21",checked_at:123};
  const result={count:0,alternatives:[],rejected_stock_options:[{name:"BMPCC 6K Pro",booking_use:"additional",stock_receipts:[stock]}]};
  const receipts=renterToolReceipts([{toolName:"find_owned_alternatives",toolCallId:"recommend",result}]);
  expect(stockReceipts(receipts).map(r=>r.result)).toEqual([stock]);
  expect(successfulGrounding(receipts)).toMatchObject({availability:false,unavailability:true});
  expect(renterToolReceipts([{toolName:"find_owned_alternatives",args:result}])).toEqual([]);
});

it("retains joint Native component proofs while ignoring proposed model arguments",()=>{
 const basket={available:false,items:[{name:"NP-F570 batteries",quantity:15}]};
 const component={...stock,item_name:"NP-F570 batteries",requested_units:15,available:false,free_units:12,basket,source:"shared_inventory_confirmed_rentals"};
 const steps=[{toolName:"check_basket_availability",toolCallId:"joint",args:{components:[{...component,available:true}]},result:{available:false,components:[component]}}];
 expect(stockReceipts(renterToolReceipts(steps))).toHaveLength(1);
 expect(stockReceipts(renterToolReceipts(steps))[0].result).toEqual(component);
 expect(stockReceipts(renterToolReceipts([{toolName:"check_basket_availability",args:{components:[component]}}]))).toEqual([]);
});

function unsupportedInquiryPriceClaims(
  text: string,
  evidence: PriceEvidence[],
  request: Parameters<typeof unsupportedPriceClaims>[2],
  latestRenterMessage?: string,
) {
  return unsupportedPriceClaims(text, evidence, request, latestRenterMessage, null, null,
    hasVerifiedNewInquiryContext({ prices: evidence }));
}

describe("captured paired lens sales reply",()=>{
 const receipts=(native=pairedNative.lens_result)=>renterToolReceipts([{toolName:"find_owned_alternatives",toolCallId:"native-reviewed",result:native}]);
 const stock=(native=pairedNative.lens_result)=>stockReceipts(receipts(native)).map(r=>({item:r.result.item_name as string,quantity:r.result.requested_units as number,start_date:r.result.start_date as string,end_date:r.result.end_date as string,available:r.result.available as boolean,free_units:r.result.free_units as number,call_id:r.call_id,checked_at:r.result.checked_at as number,kind:r.result.kind as string,identity_names:r.result.identity_names as string[]}));
 const check=(text=pairedNative.candidate,evidence=[...pairedNative.stock,...stock()])=>unsupportedStockClaims(text,evidence,pairedNative.request,["Canon R5"],pairedNative.renter_message);
 it("retains the reviewed lens family through actual tool receipt harvesting and joint stock checks",()=>{
  expect(stock()[0].identity_names).toContain("Sony FE 16-35mm F2.8 GM");
  expect(stock()[0].identity_names).not.toContain("SEL1635GM2");
  expect(check()).toEqual([]);
  expect(check("Sony FE 16-35mm f/2.8 GM wide-angle autofocus zoom is available for 20 to 21 October.")).toEqual([]);
  expect(unsupportedInquiryPriceClaims(pairedNative.candidate,pairedNative.prices as PriceEvidence[],pairedNative.request,pairedNative.renter_message)).toEqual([]);
  const reviewedPrice=renterPriceEvidence(receipts());
  expect(unsupportedInquiryPriceClaims("Sony FE 16-35mm f/2.8 GM costs £40 for 2 days.",reviewedPrice,pairedNative.request)).toEqual([]);
  expect(unsupportedInquiryPriceClaims("Sony FE 16-35mm f/2.8 GM II costs £40 for 2 days.",reviewedPrice,pairedNative.request)).not.toEqual([]);
 });
 it("does not invent the reviewed identity from advertising, missing or mismatched spec records",()=>{
  const alternative=pairedNative.lens_result.alternatives[0];
  for(const patch of [{spec_verification:null},{lens_capabilities:null},{spec_verification:{...alternative.spec_verification,model:"Other lens"}},{spec_verification:{...alternative.spec_verification,source_url:"https://other.example"}},{lens_capabilities:{...alternative.lens_capabilities,reviewed_models:[]}}]) {
   const native={...pairedNative.lens_result,alternatives:[{...alternative,...patch}]} as typeof pairedNative.lens_result;
   expect(stock(native)[0].identity_names).not.toContain("Sony FE 16-35mm F2.8 GM");
   expect(check(pairedNative.candidate,[...pairedNative.stock,...stock(native)])).not.toEqual([]);
  }
 });
 it("keeps wrong mount, model generation, aperture, focal range, quantity and joint verdict unverified",()=>{
  for(const label of ["Canon RF 16-35mm f/2.8 GM wide-angle autofocus zoom","Sony FE 16-35mm f/2.8 GM II wide-angle autofocus zoom","Sony FE 16-35mm f/4 GM wide-angle autofocus zoom","Sony FE 16mm f/2.8 GM wide-angle autofocus zoom","Sony FE 24-70mm f/2.8 GM wide-angle autofocus zoom","two Sony FE 16-35mm f/2.8 GM wide-angle autofocus zoom"])
   expect(check(pairedNative.candidate.replace("Sony FE 16-35mm f/2.8 GM wide-angle autofocus zoom",label)),label).not.toEqual([]);
  expect(check(pairedNative.candidate,[...pairedNative.stock.map(r=>({...r,basket:{...r.basket,available:false}})),...stock()])).not.toEqual([]);
 });
 it("does not confuse the camera's parenthesized contents with a combined lens price",()=>{
  for(const changed of [pairedNative.candidate.replace("£40","£41"),pairedNative.candidate.replace("16-35mm f/2.8 GM is","Canon RF 16-35mm f/2.8 GM is"),pairedNative.candidate.replace("£138","£139")])expect(unsupportedInquiryPriceClaims(changed,pairedNative.prices as PriceEvidence[],pairedNative.request,pairedNative.renter_message)).not.toEqual([]);
  const nested=pairedNative.candidate.replace("(includes 2x NP-FZ100 battery sets and a CFexpress Type A card)","(includes batteries (two sets) and a card)");
  expect(unsupportedInquiryPriceClaims(nested,pairedNative.prices as PriceEvidence[],pairedNative.request,pairedNative.renter_message)).toEqual([]);
 });
});


describe("captured total-before-breakdown sales reply",()=>{
 const prices=breakdownNative.prices as PriceEvidence[];
 const priceCheck=(text=breakdownNative.candidate,evidence=prices)=>unsupportedInquiryPriceClaims(text,evidence,breakdownNative.stock_request,breakdownNative.renter_message);
 const stockCheck=(text=breakdownNative.candidate)=>unsupportedStockClaims(text,breakdownNative.stock,breakdownNative.stock_request,["Canon R5"],breakdownNative.renter_message);
 it("binds both captured offers and their component prices to Native receipts",()=>{
  expect(priceCheck()).toEqual([]);
  expect(stockCheck()).toEqual([]);
 });
 it("rejects wrong totals, component amounts, quantities and identities",()=>{
  for(const text of [breakdownNative.candidate.replace("£138","£139"),breakdownNative.candidate.replace("£98","£97"),breakdownNative.candidate.replace("£98 for the FX3 body and £40","£40 for the FX3 body and £98"),breakdownNative.candidate.replace("FX3 body","two FX3 bodies"),breakdownNative.candidate.replace("FX3 body","Sony A7 V body"),breakdownNative.candidate.replace("16–35mm f/2.8 GM lens","Canon RF 16–35mm f/2.8 GM lens"),breakdownNative.candidate.replace("16–35mm f/2.8 GM lens","16–35mm f/2.8 GM II lens")])expect(priceCheck(text),text).not.toEqual([]);
 });
 it("requires same-call component receipts with matching dates and quantities",()=>{
  const firstBasket=prices.find(e=>e.kind==="basket"&&e.total_gbp===138)!;
  const child=prices.find(e=>e.call_id.startsWith(firstBasket.call_id+":line:")&&e.total_gbp===98)!;
  for(const evidence of [prices.filter(e=>e!==child),prices.map(e=>e===child?{...e,call_id:"unrelated-line"}:e),prices.map(e=>e===child?{...e,end_date:"2026-10-22"}:e),prices.map(e=>e===child?{...e,quantity:2}:e)])expect(priceCheck(breakdownNative.candidate,evidence)).not.toEqual([]);
 });
 it("rejects malformed or repeated breakdown members",()=>{
  for(const text of [breakdownNative.candidate.replace("£98 for the FX3 body","£98 fee"),breakdownNative.candidate.replace("£98 for the FX3 body","£40 for the 16–35mm f/2.8 GM lens"),breakdownNative.candidate.replace("£40 for the 16–35mm f/2.8 GM lens","£40 for an unknown item")])expect(priceCheck(text),text).not.toEqual([]);
 });
 it("keeps camera category captions separate from lens and model identity",()=>{
  for(const text of [breakdownNative.candidate.replace("our full-frame 4K Sony FX3","our full-frame 4K Sony FX3 autofocus lens"),breakdownNative.candidate.replace("our full-frame 4K Sony FX3","our full-frame 4K Sony FX30"),breakdownNative.candidate.replace("Sony FE 16–35mm f/2.8 GM autofocus wide-angle zoom lens","Sony FE 16–35mm f/2.8 GM II autofocus wide-angle zoom lens")])expect(stockCheck(text),text).not.toEqual([]);
 });
});


describe("captured priced-list sales reply",()=>{
 const prices=listNative.prices as PriceEvidence[];
 const priceCheck=(text=listNative.candidate,evidence=prices)=>unsupportedInquiryPriceClaims(text,evidence,listNative.stock_request,listNative.renter_message);
 const stockCheck=(text=listNative.candidate,evidence=listNative.stock)=>unsupportedStockClaims(text,evidence,listNative.stock_request,["Canon R5"],listNative.renter_message);
 it("keeps the explicit total and following plural stock claim attached to the immediate rows",()=>{
  expect(priceCheck()).toEqual([]);expect(stockCheck()).toEqual([]);
 });
 it("requires the Native complete basket instead of independent standalone availability",()=>{
  expect(priceCheck(listNative.candidate,prices.filter(e=>e.kind!=="basket"))).not.toEqual([]);
  expect(stockCheck(listNative.candidate,listNative.stock.map(e=>({...e,basket:undefined})) as unknown as typeof listNative.stock)).not.toEqual([]);
  expect(stockCheck(listNative.candidate,listNative.stock.map(e=>e.basket?{...e,basket:{...e.basket,available:false}}:e))).not.toEqual([]);
 });
 it("rejects wrong totals, row prices, rates, models, quantities and dates",()=>{
  for(const text of [listNative.candidate.replace("£138","£139"),listNative.candidate.replace("£98","£97"),listNative.candidate.replace("£49/day","£50/day"),listNative.candidate.replace("- Sony FX3:","- Sony FX30:"),listNative.candidate.replace("- Sony FX3:","- two Sony FX3:"),listNative.candidate.replace("- Sony GM 16-35mm f/2.8:","- Sony GM 16-35mm f/4:"),listNative.candidate.replaceAll("20–21 October","22–23 October")])expect(priceCheck(text),text).not.toEqual([]);
 });
 it("checks the list heading's date span and duration for both prices and plural stock",()=>{
  const changed=listNative.candidate.replace("For the 2 days (20–21 October):","For the 2 days (22–23 October):");
  expect(priceCheck(changed)).not.toEqual([]);expect(stockCheck(changed)).not.toEqual([]);
  expect(priceCheck(listNative.candidate.replace("For the 2 days (20–21 October):","For the 3 days (20–21 October):"))).not.toEqual([]);
  expect(priceCheck(listNative.candidate.replace("- Sony FX3: £98","- Sony FX3: £98 for 22–23 October"))).not.toEqual([]);
  expect(priceCheck(listNative.candidate.replace("- Sony FX3: £98","- Sony FX3: £98 for 20–21 October"))).toEqual([]);
 });
 it("does not carry a list through unrelated text or an unknown extra row",()=>{
  for(const text of [listNative.candidate.replace("Total:","Some unrelated note.\nTotal:"),listNative.candidate.replace("Total:","- Unknown microphone: £0\nTotal:"),listNative.candidate.replace("Total:","- Sony GM 16-35mm f/2.8: £40\nTotal:")]){expect(priceCheck(text),text).not.toEqual([]);expect(stockCheck(text),text).not.toEqual([]);}
 });
});


describe("captured requirement-filtered Sony setup options",()=>{
 const check=(text=optionsNative.candidate,evidence=optionsNative.prices as PriceEvidence[])=>unsupportedInquiryPriceClaims(text,evidence,optionsNative.stock_request,optionsNative.renter_message);
 it("keeps bulleted totals separate from equipment rows and checks both complete Native baskets",()=>{
  expect(check()).toEqual([]);
  expect(unsupportedStockClaims(optionsNative.candidate,optionsNative.stock,optionsNative.stock_request,["Canon R5"],optionsNative.renter_message)).toEqual([]);
  expect(forbiddenFulfillmentClaims(optionsNative.candidate,["Canon R5"],optionsNative.prices.flatMap(e=>e.names))).toEqual([]);
 });
 it("rejects wrong option totals, amounts, durations and cameras",()=>{
  for(const text of [optionsNative.candidate.replace("£138","£124"),optionsNative.candidate.replace("£124","£138"),optionsNative.candidate.replace("£49/day","£42/day"),optionsNative.candidate.replace("£98 for 2 days","£84 for 2 days"),optionsNative.candidate.replace("• Total: £138 for the 2 days","• Total: £138 for the 3 days"),optionsNative.candidate.replace("• FX3 body:","• FX30 body:")])expect(check(text),text).not.toEqual([]);
  expect(check(optionsNative.candidate.replace("1. Sony FX3 + Sony GM 16-35mm f2.8","1. Sony FX3 + Sony GM 16-35mm f2.8 for 22–23 October"))).not.toEqual([]);
  expect(check(optionsNative.candidate.replace("1. Sony FX3 + Sony GM 16-35mm f2.8","1. Sony FX3 + Sony GM 16-35mm f2.8 for 20–21 October"))).toEqual([]);
  expect(check(optionsNative.candidate,optionsNative.prices.filter(e=>e.kind!=="basket") as PriceEvidence[])).not.toEqual([]);
 });
});
