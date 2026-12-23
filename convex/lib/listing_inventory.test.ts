import { describe, expect, it } from "vitest";
import type { Doc, Id } from "../_generated/dataModel";
import { resolveListingComponents, listingStock } from "./listing_inventory";
import type { loadStockSources } from "./renter_stock";
import { stockForRentalItem } from "./renter_stock";

const inventory = [
  { _id: "camera", name_canonical: "Sony FX3", kind: "camera", status: "active", qty: 4 },
  { _id: "lens", name_canonical: "Sony GM 24-70mm f2.8", kind: "lens", status: "active", qty: 2 },
  { _id: "card", name_canonical: "CF Express Type A card", kind: "storage_card", status: "active", qty: 1 },
  { _id: "marketing", name_canonical: "RED Komodo", kind: "camera", status: "active", qty: 1, is_marketing_only: true },
] as unknown as Doc<"items">[];
const kit = [{ item_id: "camera", qty: 2 }, { item_id: "lens", qty: 2 }];
const request = { item_name: "Two camera kit", start_date: "2026-10-02", end_date: "2026-10-04", quantity: 1 };
const resolution = (override: typeof kit | undefined = kit, quantity = 1) => ({ ...resolveListingComponents(inventory, override, "lens", quantity), product_id: 1172559, listing_name: "Two camera kit" });
const sources = (extra: Partial<Awaited<ReturnType<typeof loadStockSources>>> = {}) => ({
  items: inventory, reservations: [], productIndex: new Map(), overrides: new Map(), claims: [], blackouts: [], vacations: [], ...extra,
});

describe("declared independently tracked accessory pools", () => {
  const body = {...inventory[0],name_canonical:"BMPCC 6K Pro"};
  const battery = { _id: "battery", name_canonical: "NP-F570 batteries", aliases: ["NP-F570 battery"], kind: "power", unit_kind:"unit", status: "active", qty: 12, track_independent_stock: true };
  const native = [body, battery] as unknown as Doc<"items">[];
  const description = "Included in this rental: • 1x BMPCC 6K Pro • 5x NP-F570 batteries";
  it("cannot certify a kit whose override omitted its named battery pool", () => {
    const result = resolveListingComponents(native, [{item_id:"camera",qty:1}], "camera", 1, description);
    expect(result).toMatchObject({complete:false,owned:null,coverage:{missing:[{item_id:"battery",qty:5}]}});
  });
  it("preserves supplied units and checks other confirmed rentals against the same pool", () => {
    const result = {...resolveListingComponents(native, [{item_id:"camera",qty:1},{item_id:"battery",qty:5}], "camera", 1, description), product_id:10, listing_name:"Camera kit"};
    expect(result).toMatchObject({complete:true,owned:true});
    const hire = {status:"confirmed",start_date:request.start_date,end_date:request.end_date,expanded_items:[{item_id:"battery",qty:8}]} as unknown as Doc<"reservations">;
    const stock = listingStock({...sources(),items:native,reservations:[hire]}, result, request);
    expect(stock.available).toBe(false);
    expect(stock.components.find(c=>c.item_name===battery.name_canonical)).toMatchObject({requested_units:5,free_units:4,available:false});
  });
  it("does not infer a model or turn generic camera batteries into five battery-pack rentals", () => {
    const result = resolveListingComponents(native, [{item_id:"camera",qty:1}], "camera", 1, "Included in this rental: • 1x BMPCC 6K Pro • 5x Camera batteries • 1x NP-FZ100 battery");
    expect(result).toMatchObject({complete:true,owned:true,coverage:{missing:[]}});
  });
  it("honours the same metadata for named media pools without requiring a battery-specific rule", () => {
    const card = {...inventory[2], name_canonical:"CFexpress Type A card", track_independent_stock:true};
    const result = resolveListingComponents([body,card], [{item_id:"camera",qty:1}], "camera", 1, "Included in this rental: • 1x BMPCC 6K Pro • 2x CFexpress Type A cards");
    expect(result).toMatchObject({complete:false,coverage:{missing:[{item_id:"card",qty:2}]}});
    const untracked = resolveListingComponents([body,{...card,track_independent_stock:false}], [{item_id:"camera",qty:1}], "camera", 1, "Included in this rental: • 1x BMPCC 6K Pro • 2x CFexpress Type A cards");
    expect(untracked).toMatchObject({complete:true,coverage:{missing:[]}});
  });
  it("retains a known marketing battery declaration as a whole-kit blocker", () => {
    const result = resolveListingComponents([body,{...battery,is_marketing_only:true}] as unknown as Doc<"items">[], [{item_id:"camera",qty:1}], "camera", 1, description);
    expect(result).toMatchObject({complete:false,owned:false,ownership_blockers:[{item_id:"battery",reason:"marketing_only"}]});
  });
  it("does not let a five-battery body default certify a listing declaring six", () => {
    const withDefaults = {...body,supplied_stock:[{item_id:"battery",qty:5,source:"recorded kit"}]};
    const result = resolveListingComponents([withDefaults,battery] as unknown as Doc<"items">[], [{item_id:"camera",qty:1}], "camera", 1, description.replace("5x", "6x"));
    expect(result.components.find(c=>c.item_id==="battery")).toMatchObject({units_per_listing:5});
    expect(result).toMatchObject({complete:false,coverage:{missing:[{item_id:"battery",qty:6}]}});
  });
  it("keeps a named accessory unresolved when two tracked pools share its alias", () => {
    const duplicate = {...battery,_id:"other",name_canonical:"Other battery pool",aliases:["NP-F570 batteries"]};
    const result = resolveListingComponents([...native,duplicate] as unknown as Doc<"items">[], [{item_id:"camera",qty:1}], "camera", 1, description);
    expect(result).toMatchObject({complete:false,owned:null,coverage:{unresolved:["5x NP-F570 batteries"]}});
  });
});

describe("whole listing inventory and stock", () => {
  it("never copies the requested camera name when the selected Native listing lacks an identity",()=>{
    const result=listingStock(sources(),{...resolution(),listing_name:null},{...request,item_name:"RED Komodo"});
    expect(result).toMatchObject({available:null,owned:null,found:false,item_name:"Unverified listing identity",reason:"listing_identity_unverified"});
    expect(result.components.map(c=>c.item_name)).toEqual(["Sony FX3","Sony GM 24-70mm f2.8"]);
  });
  it("checks the supplied camera adapter against other confirmed camera hires",()=>{
    const native=[{_id:"ff",name_canonical:"BMPCC 6K Full Frame",kind:"camera",status:"active",qty:2,compatibility:{included_with_rental:["EF to L mount adapter"]}},{_id:"adapter",name_canonical:"EF to L mount",aliases:["EF to L mount adapter"],kind:"adapter",status:"active",qty:1}] as unknown as Doc<"items">[];
    const listing={...resolveListingComponents(native,[{item_id:"ff",qty:1}],"ff"),product_id:10,listing_name:"Full Frame kit"};
    expect(listing.components.find(c=>c.item_id==="adapter")).toMatchObject({requested_units:1,stock_required:true});
    const hire={status:"confirmed",start_date:request.start_date,end_date:request.end_date,expanded_items:[{item_id:"ff",qty:1}]} as unknown as Doc<"reservations">;
    const result=listingStock({...sources(),items:native,reservations:[hire]},listing,request);
    expect(result.available).toBe(false);
    expect(result.components.find(c=>c.item_name==="EF to L mount")).toMatchObject({free_units:0,available:false});
    expect(result.components.find(c=>c.item_name==="BMPCC 6K Full Frame")).toMatchObject({free_units:1,available:true});
    const offered=stockForRentalItem({...sources(),items:native,reservations:[hire]},native[0],{item_name:native[0].name_canonical,start_date:request.start_date,end_date:request.end_date});
    expect(offered).toMatchObject({available:false,free_units:0,total_units:1});
    expect(offered.per_day.every(d=>d.free===0)).toBe(true);
  });
  it("keeps unknown recorded adapters unverified rather than silently dropping them",()=>{
    const native=[{...inventory[0],compatibility:{included_with_rental:["Unknown EF to L mount adapter"]}}] as Doc<"items">[];
    expect(resolveListingComponents(native,[{item_id:"camera",qty:1}],"camera")).toMatchObject({complete:false,owned:null});
  });
  it("cannot prove a multi-item listing from its primary lens", () => {
    const listing = { ...resolveListingComponents(inventory, undefined, "lens"), product_id: 1172559, listing_name: "Two camera kit" };
    expect(listing.owned).toBeNull();
    expect(listingStock(sources(), listing, request).available).toBeNull();
  });
  it("requires both cameras even when both lenses are free", () => {
    const cameraHire = { start_date: request.start_date, end_date: request.end_date, status: "confirmed", renter_name: "A", expanded_items: [{ item_id: "camera", qty: 3 }] } as unknown as Doc<"reservations">;
    const result = listingStock(sources({ reservations: [cameraHire] }), resolution(), request);
    expect(result.available).toBe(false);
    expect(result.free_units).toBe(0);
    expect(result.components).toEqual(expect.arrayContaining([
      expect.objectContaining({ item_name: "Sony FX3", requested_units: 2, available: false, free_units: 1 }),
      expect.objectContaining({ item_name: "Sony GM 24-70mm f2.8", requested_units: 2, available: true }),
    ]));
  });
  it("requires every independent lens as well as the camera", () => {
    const result = listingStock(sources({ blackouts: [{ item_id: "lens" as Id<"items">, start_date: request.start_date, end_date: request.end_date }] as Awaited<ReturnType<typeof loadStockSources>>["blackouts"] }), resolution(), request);
    expect(result.available).toBe(false);
    expect(result.components.find((c) => c.item_name === "Sony FX3")?.available).toBe(true);
  });
  it("multiplies components by requested kit count and sums repeated components", () => {
    const listing = resolution([{ item_id: "camera", qty: 1 }, { item_id: "camera", qty: 1 }, { item_id: "lens", qty: 1 }], 2);
    expect(listing.components.find((c) => c.item_id === "camera")?.requested_units).toBe(4);
    expect(listingStock(sources(), listing, { ...request, quantity: 2 }).available).toBe(true);
  });
  it("does not create an independent stock limit for standard bundled cards", () => {
    const listing = resolution([...kit, { item_id: "card", qty: 4 }]);
    expect(listingStock(sources(), listing, request).available).toBe(true);
    expect(listingStock(sources(), listing, request).components).toHaveLength(2);
  });
  it("never offers a kit with a marketing component", () => {
    expect(listingStock(sources(), resolution([...kit, { item_id: "marketing", qty: 1 }]), request).available).toBe(false);
  });
  it("an explicit empty marketing override wins over an owned primary item", () => {
    expect(resolution([]).owned).toBe(false);
    expect(listingStock(sources(), resolution([]), request).available).toBe(false);
  });
  it("an unmapped component leaves the full kit unverified", () => {
    expect(listingStock(sources(), resolution([...kit, { item_id: "missing", qty: 1 }]), request).available).toBeNull();
  });
  it.each([0, 1.5, 21])("rejects invalid kit quantity %s", (quantity) => {
    expect(listingStock(sources(), resolution(kit, quantity), { ...request, quantity }).available).toBeNull();
  });
  it("keeps independent dated quantity receipts for operator review", () => {
    const result = listingStock(sources(), resolution(), request);
    expect(result.available).toBe(true);
    expect(result.components).toHaveLength(2);
    for (const c of result.components) expect(c).toMatchObject({ owned: true, start_date: request.start_date, end_date: request.end_date, requested_units: 2, checked_at: expect.any(Number) });
  });
});


describe("declared kit coverage", () => {
  const desc="Included in this rental: • 1x Sony FX3 • 1x Sony GM 24-70mm f2.8";
  it("does not let a lens-only override hide an explicitly marketing-only body", () => {
    const description="Included in this rental: • 1x RED Komodo • 1x Sony GM 24-70mm f2.8";
    const listing={...resolveListingComponents(inventory,[{item_id:"lens",qty:1}],"lens",1,description),product_id:1,listing_name:"RED Komodo kit"};
    expect(listing).toMatchObject({complete:false,owned:false,primary_camera:{item_id:"marketing",name:"RED Komodo"}});
    expect(listing.ownership_blockers).toEqual([{item_id:"marketing",name:"RED Komodo",kind:"camera",reason:"marketing_only"}]);
    expect(listing.components.map(c=>c.item_id)).toEqual(["lens"]);
    expect(listingStock(sources(),listing,request)).toMatchObject({available:false,owned:false,reason:"not_rentable"});
  });
  it("recognizes camera_body identity without assigning it unverified physical stock", () => {
    const r5={_id:"r5",name_canonical:"Canon R5",kind:"camera_body",status:"active",qty:1,is_marketing_only:true} as unknown as Doc<"items">;
    const listing=resolveListingComponents([...inventory,r5],[{item_id:"lens",qty:1}],"lens",1,"Included in this rental: • 1x Canon R5 • 1x Sony GM 24-70mm f2.8");
    expect(listing.primary_camera).toMatchObject({item_id:"r5",kind:"camera_body"});
    expect(listing.owned).toBe(false);
  });
  it("keeps owned missing gear unknown and exposes known zero/inactive blockers", () => {
    expect(resolveListingComponents(inventory,[{item_id:"camera",qty:1}],undefined,1,desc).owned).toBeNull();
    for(const changed of [{...inventory[1],qty:0},{...inventory[1],status:"inactive"}]){
      const listing=resolveListingComponents([inventory[0],changed],[{item_id:"camera",qty:1}],undefined,1,desc);
      expect(listing.owned).toBe(false);expect(listing.complete).toBe(false);
    }
  });
  it("does not invent a body for ambiguous or unresolved camera declarations", () => {
    for(const text of ["Included in this rental: • 1x Mystery camera", "Included in this rental: • 1x Sony FX3 • 1x RED Komodo"])
      expect(resolveListingComponents(inventory,[{item_id:"lens",qty:1}],undefined,1,text).primary_camera).toBeNull();
  });
  it("does not prove a whole kit from a valid body-only override", () => {
    const listing={...resolveListingComponents(inventory,[{item_id:"camera",qty:1}],undefined,1,desc),product_id:1,listing_name:"FX3 kit"};
    expect(listing.complete).toBe(false);expect(listing.owned).toBeNull();
    expect(listing.coverage?.missing).toEqual([{item_id:"lens",name:"Sony GM 24-70mm f2.8",qty:1}]);
    expect(listingStock(sources(),listing,request).available).toBeNull();
  });
  it("accepts the full identity mapping and still checks the lens stock", () => {
    const listing={...resolveListingComponents(inventory,[{item_id:"camera",qty:1},{item_id:"lens",qty:1}],undefined,1,desc),product_id:1,listing_name:"FX3 kit"};
    expect(listing.complete).toBe(true);expect(listingStock(sources(),listing,request).available).toBe(true);
  });
  it("keeps unfamiliar required equipment unresolved rather than ignoring it", () => {
    const listing=resolveListingComponents(inventory,[{item_id:"camera",qty:1}],undefined,1,"Included in this kit: • 1x Sony FX3 • 1x Mystery cinema lens");
    expect(listing.complete).toBe(false);expect(listing.coverage?.unresolved).toHaveLength(1);
  });
});


describe("counted supplied battery pool", () => {
  const pool = {_id:"battery",name_canonical:"NP-F570 batteries",kind:"power",unit_kind:"unit",qty:12,status:"active",track_independent_stock:true};
  const camera = (id:string) => ({_id:id,name_canonical:id,kind:"camera",unit_kind:"unit",qty:1,status:"active",supplied_stock:[{item_id:"battery",qty:5,source:"recorded kit"}]});
  const native=[camera("Pro"),camera("Full Frame"),pool] as unknown as Doc<"items">[];
  const listing=(components:Array<{item_id:string;qty:number}>)=>({...resolveListingComponents(native,components),product_id:10,listing_name:"Blackmagic kits"});
  it("allocates ten from one twelve-battery pool for both cameras",()=>{
    const kit=listing([{item_id:"Pro",qty:1},{item_id:"Full Frame",qty:1}]);
    expect(kit.components.find(c=>c.item_id==="battery")).toMatchObject({requested_units:10,stock_required:true});
    expect(listingStock({...sources(),items:native},kit,request)).toMatchObject({available:true});
  });
  it("rejects a kit when another hire plus extra batteries leave fewer than five",()=>{
    const hire={status:"confirmed",start_date:request.start_date,end_date:request.end_date,expanded_items:[{item_id:"Pro",qty:1},{item_id:"battery",qty:8}]} as unknown as Doc<"reservations">;
    const result=listingStock({...sources(),items:native,reservations:[hire]},listing([{item_id:"Full Frame",qty:1}]),request);
    expect(result.available).toBe(false);
    expect(result.components.find(c=>c.item_name===pool.name_canonical)).toMatchObject({free_units:4,requested_units:5,available:false});
  });
  it("does not count the requesting booking against itself",()=>{
    const hire={account_slug:"fixture",hygglo_order_id:"same",status:"confirmed",start_date:request.start_date,end_date:request.end_date,expanded_items:[{item_id:"Pro",qty:1}]} as unknown as Doc<"reservations">;
    expect(listingStock({...sources(),items:native,reservations:[hire]},listing([{item_id:"Pro",qty:1}]),{...request,thread_id:"same",account_slug:"fixture"}).available).toBe(true);
    expect(listingStock({...sources(),items:native,reservations:[hire]},listing([{item_id:"Pro",qty:1}]),{...request,thread_id:"same"}).available).toBe(false);
  });
  it("cannot prove a missing, uncounted, pack-sized or fractional supplied pool",()=>{
    for (const bad of [undefined,{...pool,track_independent_stock:false},{...pool,unit_kind:"kit"}]) {
      const items=[camera("Pro"),...(bad?[bad]:[])] as unknown as Doc<"items">[];
      expect(resolveListingComponents(items,[{item_id:"Pro",qty:1}]).complete).toBe(false);
    }
    const badCamera={...camera("Pro"),supplied_stock:[{item_id:"battery",qty:0.5,source:"recorded kit"}]};
    expect(resolveListingComponents([badCamera,pool] as unknown as Doc<"items">[],[{item_id:"Pro",qty:1}]).complete).toBe(false);
  });
});

describe("owner-confirmed Chantal Pro rig and shared battery pools",()=>{
 const kitItems=[{_id:"pro",name_canonical:"BMPCC 6K Pro",kind:"camera",status:"active",qty:1,is_marketing_only:false,listing_stock_rules:[{title_pattern:"v[ -]?mount",components:[{item_id:"small",qty:2}],excludes:["large"],source:"Owner confirmed Chantal kit"}]},{_id:"small",name_canonical:"V-mount 95Wh",kind:"power",status:"active",qty:2,is_marketing_only:false,track_independent_stock:true},{_id:"large",name_canonical:"V-mount 150Wh",kind:"power",status:"active",qty:4,is_marketing_only:false,track_independent_stock:true}] as unknown as Doc<"items">[];
 it.each(["Blackmagic Pocket Cinema Camera 6K Pro | V-Mount / Rig / BMPCC 6K Pro","Blackmagic 6k pro V mount rig"])("resolves %s with two 95Wh, without double counting the erroneous 150Wh",name=>{
  const result=resolveListingComponents(kitItems,[{item_id:"pro",qty:1},{item_id:"large",qty:2}],"pro",1,"Included in this rental: • 1x BMPCC 6K Pro • 2x V-mount 150Wh",undefined,name);
  expect(result.complete).toBe(true);expect(result.components.find(c=>c.item_id==="small")).toMatchObject({units_per_listing:2,stock_required:true});expect(result.components.some(c=>c.item_id==="large")).toBe(false);
  const rental={_id:"rental",status:"confirmed",start_date:request.start_date,end_date:request.end_date,expanded_items:[{item_id:"pro",qty:1},{item_id:"small",qty:2}]} as unknown as Doc<"reservations">;
  const stock=sources({items:kitItems,reservations:[rental]});expect(stockForRentalItem(stock,kitItems[1],{...request,item_name:"V-mount 95Wh",quantity:1}).available).toBe(false);expect(stockForRentalItem(stock,kitItems[2],{...request,item_name:"V-mount 150Wh",quantity:2}).available).toBe(true);
 });
 it("finds owned 150Wh packs when their master identity was absent",()=>{
  const result=resolveListingComponents(kitItems,undefined,undefined,1,undefined,undefined,"Flexion Mini V-Mount Batteries 4x 150Wh | Dual Charger");
  expect(result).toMatchObject({complete:true,owned:true,components:[{item_id:"large",units_per_listing:4}]});
 });
});
