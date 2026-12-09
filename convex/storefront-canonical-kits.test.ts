import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth",()=>({authComponent:{registerRoutes:vi.fn(),safeGetAuthUser:vi.fn()},createAuth:vi.fn()}));
import { __service_catalogueForStorefront, revokeStorefrontSubstitutionRule, saveStorefrontSubstitutionReview, storefrontSubstitutionReview, storefrontSubstitutionStock, upsertProductsBatch } from "./hygglo_products";
import { loadListingInventory } from "./lib/listing_inventory";
import { loadStockSources, stockForItem } from "./lib/renter_stock";
import { __service_listActiveForStorefront } from "./reservations";
import { storefrontRead } from "./http";
import { getFunctionName } from "convex/server";
function fixture(){
 const items:any[]=[{_id:"body",name_canonical:"Sony FX3",kind:"camera_body",status:"active",is_marketing_only:false,qty:4,replacement_cost_gbp:4000},{_id:"lens",name_canonical:"Sony GM 24-70mm f2.8",kind:"lens",status:"active",is_marketing_only:false,qty:3,replacement_cost_gbp:2000},{_id:"battery",name_canonical:"NP-FZ100 batteries",kind:"power",track_independent_stock:true,status:"active",is_marketing_only:false,qty:12,replacement_cost_gbp:70}];
 const tables:any={items,hygglo_products:[{productId:10,accountSlug:"dbcinema",name:"Two body camera and lens kit",masterItemId:"body",private_note:"PRIVATE"}],hygglo_product_context:[],online_listings:[{account_slug:"dbcinema",product_id:10,description:"Included in this rental: • 2x Sony FX3 • 2x Sony GM 24-70mm f2.8 • 5x NP-FZ100 batteries"}],listing_resolution_override:[{account_slug:"dbcinema",product_id:10,components:[{item_id:"body",qty:2},{item_id:"lens",qty:2},{item_id:"battery",qty:5}]}],hygglo_product_index:[],reservations:[]};
 tables.catalogue_cache_state=[];tables.catalogue_cache_blobs=[];
 const reads:string[]=[];const operations:string[]=[];const db:any={query:(table:string)=>{reads.push(table);let values=tables[table]??[];const q:any={withIndex:(_:string,fn:any)=>{const s:any={eq:(k:string,v:any)=>{values=values.filter((r:any)=>r[k]===v);return s},gte:(k:string,v:any)=>{values=values.filter((r:any)=>r[k]>=v);return s}};fn(s);return q},take:async(limit:number)=>{operations.push(table+":take");return values.slice(0,limit)},collect:async()=>{operations.push(table+":collect");return values},first:async()=>{operations.push(table+":first");return values[0]??null},unique:async()=>{if(values.length>1)throw Error("Duplicate fixture key");return values[0]??null}};return q},get:async(id:string)=>Object.values(tables).flat().find((r:any)=>r._id===id)??null,insert:async(table:string,row:any)=>{const id=`${table}:${tables[table].length}`;tables[table].push({...row,_id:id});operations.push(table+":insert");return id}};return {tables,db,reads,operations,scheduler:{runAfter:vi.fn(async()=>"scheduled")}};
}
afterEach(()=>{vi.unstubAllEnvs();vi.useRealTimers()});
it("does not publish partial or unowned fallbacks as confirmed packing",async()=>{
 const f=fixture();f.tables.listing_resolution_override=[];
 f.tables.online_listings=[];f.tables.hygglo_products[0].name="Unresolved kit";
 let [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
 expect(row.stockMapping.inventoryFacts).toMatchObject({contents:[],optionalContents:[],reviewRequired:true});
 f.tables.listing_resolution_override=[{account_slug:"dbcinema",product_id:10,components:[]}];
 [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
 expect(row.stockMapping.inventoryFacts).toMatchObject({contents:[],optionalContents:[],reviewRequired:true,owned:false});
});
describe("actual canonical website kit snapshot and stock feed",()=>{
 function tripodKit() {
  const f = fixture();
  const tripod = { _id: "tripod", name_canonical: "Small rig tripod", kind: "support", qty: 3,
    status: "active", is_marketing_only: false, replacement_cost_gbp: 300 };
  const components = [{ item_id: "body", qty: 2 }, { item_id: "lens", qty: 2 }, { item_id: "tripod", qty: 2 }];
  const product = f.tables.hygglo_products[0];
  Object.assign(product, {
    productId: 1048266, name: "2x Sony FX3 Cameras, 24–70mm GM Lenses and Tripods",
    description: "Included in this kit:\n- 2x Sony FX3\n- 2x Sony GM 24-70mm f2.8\n- 2x tripod",
  });
  f.tables.online_listings[0].product_id = 1048266;
  f.tables.items.push(tripod);
  f.tables.listing_resolution_override = [{ account_slug: "dbcinema", product_id: 1048266, components }];
  const catalogue = () => (__service_catalogueForStorefront as any)._handler({ db: f.db }, { accountSlug: "dbcinema" });
  return { f, product, tripod, components, catalogue };
 }

 it("exports the reviewed two-tripod pool and checks its actual occupied capacity", async () => {
  const { f, components, catalogue } = tripodKit();
  // An unrelated active pool must never replace the one already allocated to this listing.
  f.tables.items.push({ ...f.tables.items.at(-1), _id: "other", name_canonical: "Sirui tripod", qty: 3 });
  const [row] = await catalogue();
  expect(row.stockMapping).toMatchObject({
    complete: true, owned: true, inventoryFacts: { reviewRequired: false },
    components: [
     { masterItemId: "body", qty: 2 }, { masterItemId: "lens", qty: 2 }, { masterItemId: "tripod", qty: 2, quantityOwned: 3 },
    ],
  });
  const manager = await loadListingInventory({ db: f.db } as any, "dbcinema", 1048266);
  expect(manager.coverage).toEqual({ structured: true, missing: [], unresolved: [] });
  f.tables.reservations = [{ _id: "booked", account_slug: "dbcinema", status: "confirmed",
    start_date: "2035-01-01", end_date: "2035-01-02", hygglo_items: [{ product_id: 1048266, qty: 1 }] }];
  const [occupied] = await (__service_listActiveForStorefront as any)._handler({ db: f.db }, { account_slug: "dbcinema" });
  expect(occupied.physical_items).toEqual(components);
  const sources = await loadStockSources({ db: f.db } as any);
  expect(stockForItem(sources, f.tables.items.find((item: any) => item._id === "tripod"), {
    item_name: "Small rig tripod", start_date: "2035-01-01", end_date: "2035-01-02", quantity: 2,
  })).toMatchObject({ available: false, free_units: 1 });
 });

 it.each(["no override", "short allocation", "short pool", "inactive", "marketing", "second pool",
   "named different model", "already declared", "tripod accessory"])("keeps the tripod declaration unresolved for %s", async mode => {
  const { f, product, tripod, components, catalogue } = tripodKit();
  if (mode === "no override") f.tables.listing_resolution_override = [];
  if (mode === "short allocation") components[2].qty = 1;
  if (mode === "short pool") tripod.qty = 1;
  if (mode === "inactive") tripod.status = "inactive";
  if (mode === "marketing") tripod.is_marketing_only = true;
  if (mode === "second pool") {
   f.tables.items.push({ ...tripod, _id: "other", name_canonical: "Sirui tripod" });
   components.push({ item_id: "other", qty: 2 });
  }
  if (mode === "named different model") product.description = product.description.replace("2x tripod", "2x Sirui tripod");
  if (mode === "already declared") product.description += "\n- 1x Small rig tripod";
  if (mode === "tripod accessory") tripod.name_canonical = "Plate for tripod";
  const [row] = await catalogue();
  expect(row.stockMapping).toMatchObject({ complete: false, inventoryFacts: { reviewRequired: true } });
  expect(row.stockMapping.owned).not.toBe(true);
 });

 it("uses current provider contents in both manager and website coverage checks",async()=>{
  const f=fixture();f.tables.hygglo_products[0].description="Included in this rental: • 3x Sony FX3 • 2x Sony GM 24-70mm f2.8 • 5x NP-FZ100 batteries";
  let [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
  expect(row.stockMapping).toMatchObject({complete:true,owned:true});
  expect(row.stockMapping.components.find((c:any)=>c.masterItemId==="body").qty).toBe(3);
  const manager=await loadListingInventory({db:{...f.db,query:(table:string)=>{const q=f.db.query(table);q.first=async()=>(await q.collect())[0]??null;return q}}} as any,"dbcinema",10);
  expect(manager.coverage?.missing).toEqual([]);
  expect(manager.components.find(c=>c.item_id==="body")?.units_per_listing).toBe(3);
  expect(f.tables.items[0].qty).toBe(4);
  f.tables.hygglo_products[0].description="";
  [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
  expect(row.stockMapping).toMatchObject({complete:true,owned:true});
 });
 it("preserves verified contents on failed detail reads and stamps explicit changes",async()=>{
  vi.stubEnv("OWNER_AUTH_REQUIRED","false");vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-09T01:00:00Z"));
  const f=fixture(),stored=f.tables.hygglo_products[0];stored._id="product";stored.description="Recorded contents";stored.descriptionSyncedAt=100;
  const db={...f.db,query:(table:string)=>{const q=f.db.query(table);q.first=async()=>(await q.collect())[0]??null;return q},patch:async(id:string,patch:any)=>{const target=Object.values(f.tables).flat().find((row:any)=>row._id===id) as any;if(!target)throw Error(`Unknown fixture row ${id}`);for(const [k,v]of Object.entries(patch))if(v===undefined)delete target[k];else target[k]=v;}};
  const product={productId:10,accountSlug:"dbcinema",name:stored.name,isMarketingOnly:false};
  await (upsertProductsBatch as any)._handler({db,scheduler:f.scheduler},{products:[product]});
  expect(stored.description).toBe("Recorded contents");expect(stored.descriptionSyncedAt).toBe(100);
  await (upsertProductsBatch as any)._handler({db,scheduler:f.scheduler},{products:[{...product,description:"New verified contents"}]});
  expect(stored.description).toBe("New verified contents");expect(stored.descriptionSyncedAt).toBe(Date.now());
  await (upsertProductsBatch as any)._handler({db,scheduler:f.scheduler},{products:[{...product,description:""}]});
  expect(stored.description).toBe("");
 });
 it("projects only storefront fields before serializing private source descriptions",async()=>{
  const f=fixture();Object.assign(f.tables.hygglo_products[0],{description:"Included in this rental: • 2x Sony FX3",descriptionSyncedAt:123,privateNote:"internal"});
  const [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
  expect(row).not.toHaveProperty("description");expect(row).not.toHaveProperty("descriptionSyncedAt");expect(row).not.toHaveProperty("privateNote");
  expect(row.productId).toBe(10);expect(row).toHaveProperty("stockMapping");
 });
 it("uses one indexed snapshot with exact physical quantities and audited per-kit contents",async()=>{
  const f=fixture();const [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
  expect(row.stockMapping).toMatchObject({version:1,complete:true,owned:true});expect(row.stockMapping.components.map((c:any)=>[c.masterItemId,c.qty,c.quantityOwned,c.replacementCost])).toEqual([["body",2,4,4000],["lens",2,3,2000],["battery",5,12,70]]);expect(f.reads).toEqual(["catalogue_cache_state","items","listing_resolution_override","storefront_substitution_reviews","hygglo_products","online_listings"]);expect(f.operations).toContain("storefront_substitution_reviews:take");
 });
 it("certifies exact complete contents but never a primary match with missing or uncertain contents",async()=>{
  const f=fixture();f.tables.listing_resolution_override=[];
  let [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
  expect(row.stockMapping).toMatchObject({complete:true,owned:true});
  expect(row.stockMapping.components.map((c:any)=>[c.masterItemId,c.qty])).toEqual([["body",2],["lens",2],["battery",5]]);
  for(const description of ["","Included in this rental: • 2x Sony FX3 • 1x Unknown monitor"]){
   f.tables.online_listings[0].description=description;
   [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
   expect(row.stockMapping).toMatchObject({complete:false,owned:null});
  }
 });
 it("counts newly resolved kit parts in shared occupancy and the exported rental feed",async()=>{
  const f=fixture();f.tables.listing_resolution_override[0].components=[{item_id:"body",qty:2}];
  f.tables.reservations=[{_id:"kit",account_slug:"dbcinema",status:"confirmed",start_date:"2027-01-01",end_date:"2027-01-02",hygglo_items:[{product_id:10,qty:1}],expanded_items:[{item_id:"body",qty:1}]}];
  const sources=await loadStockSources({db:f.db} as any);
  expect(stockForItem(sources,f.tables.items[1],{item_name:f.tables.items[1].name_canonical,start_date:"2027-01-01",end_date:"2027-01-01",quantity:2})).toMatchObject({available:false,free_units:1});
  const [row]=await (__service_listActiveForStorefront as any)._handler({db:f.db},{account_slug:"dbcinema"});
  expect(row.physical_items).toEqual([{item_id:"body",qty:2},{item_id:"lens",qty:2},{item_id:"battery",qty:5}]);
  expect(f.tables.listing_resolution_override[0].components).toEqual([{item_id:"body",qty:2}]);
  expect(f.operations.filter(op=>op==="hygglo_products:first")).toHaveLength(2);
  expect(f.operations).not.toContain("hygglo_products:collect");
  expect(f.operations).not.toContain("online_listings:collect");
  expect(sources.reservationUnits?.get("kit")).toEqual(new Map([["body",2],["lens",2],["battery",5]]));
 });
 it("keeps frozen website allocations and first-row owner exclusions authoritative",async()=>{
  const f=fixture();f.tables.listing_resolution_override.unshift({account_slug:"dbcinema",product_id:10,components:[]});
  f.tables.reservations=[{_id:"excluded",account_slug:"dbcinema",status:"confirmed",start_date:"2027-01-01",end_date:"2027-01-02",hygglo_items:[{product_id:10,qty:1}],expanded_items:[{item_id:"body",qty:2}]},
   {_id:"website",account_slug:"dbcinema_web",status:"confirmed",start_date:"2027-01-01",end_date:"2027-01-02",hygglo_items:[{product_id:10,qty:1}],site_item_windows:[{item_id:"lens",qty:1,start:Date.parse("2027-01-01"),end:Date.parse("2027-01-02")}]}];
  const sources=await loadStockSources({db:f.db} as any);
  expect(sources.overrides.get("dbcinema#10")).toEqual([]);
  const request={item_name:"Lens",start_date:"2027-01-01",end_date:"2027-01-01"};
  expect(stockForItem(sources,f.tables.items[1],request).free_units).toBe(2);
  expect(stockForItem(sources,f.tables.items[0],{...request,item_name:"Body"}).free_units).toBe(4);
  const [row]=await (__service_listActiveForStorefront as any)._handler({db:f.db},{account_slug:"dbcinema"});
  expect(row.physical_items).toEqual([]);
 });
 it.each(["inactive","marketing","zero","missing"])("blocks the entire kit for %s physical inventory",async mode=>{
  const f=fixture();const lens=f.tables.items[1];if(mode==="inactive")lens.status="inactive";if(mode==="marketing")lens.is_marketing_only=true;if(mode==="zero")lens.qty=0;if(mode==="missing")f.tables.items.splice(1,1);const [row]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});expect(row.stockMapping.owned).not.toBe(true);if(mode!=="missing")expect(row.stockMapping.components.find((c:any)=>c.masterItemId==="lens").quantityOwned).toBe(0);
 });
 it("exposes canonical mapping only through the authenticated fixed-account route",async()=>{
  vi.stubEnv("OWNER_AUTH_REQUIRED","true");vi.stubEnv("DBCINEMA_WEBHOOK_SECRET","fixture-canonical-read");const f=fixture();const ctx={runQuery:async(ref:any,args:any)=>{expect(getFunctionName(ref)).toBe("hygglo_products:__service_catalogueForStorefront");return (__service_catalogueForStorefront as any)._handler({db:f.db},args)}};const response=await (storefrontRead as any)._handler(ctx,new Request("https://fixture.convex.site/dbcinema/storefront-read",{method:"POST",headers:{"x-dbcinema-sync-token":"fixture-canonical-read"},body:JSON.stringify({path:"hygglo_products:catalogueForStorefront",args:{accountSlug:"dbcinema"}})}));expect(response.status).toBe(200);const text=await response.text();expect(text).not.toContain("PRIVATE");expect(JSON.parse(text).value[0].stockMapping.complete).toBe(true);
 });
 it("exports the same authoritative kit units used by manager stock, including an explicit owned-nothing override",async()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-08"));const f=fixture();f.tables.reservations=[{_id:"booked",account_slug:"dbcinema",status:"confirmed",start_date:"2027-01-01",end_date:"2027-01-02",hygglo_items:[{product_id:10,qty:2}],resolved_items:[{item_id:"body",qty:1}],expanded_items:[{item_id:"body",qty:1}]}];let [row]=await (__service_listActiveForStorefront as any)._handler({db:f.db},{account_slug:"dbcinema"});expect(row.physical_items).toEqual([{item_id:"body",qty:4},{item_id:"lens",qty:4},{item_id:"battery",qty:10}]);f.tables.listing_resolution_override[0].components=[];[row]=await (__service_listActiveForStorefront as any)._handler({db:f.db},{account_slug:"dbcinema"});expect(row.physical_items).toEqual([]);
 });
});

describe("owner-reviewed substitution evidence through the actual storefront bridge", () => {
  const creator = { issuer: "urn:rental-manager:deployment-service", subject: "rental-manager-service" };
  const sellerExcerpt = "2x Canon EF 16-35mm f4 lens";
  const publicUrl = "https://www.hygglo.com/uk/i/fixture-camera-kit";
  const invoke = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

  function reviewFixture(missing = false) {
    const f = fixture();
    const product = f.tables.hygglo_products[0];
    Object.assign(product, {
      _id: "product", isPublished: true, isMarketingOnly: false, listings: [{ publicUrl }],
      description: `PRIVATE SELLER DESCRIPTION\nContents: • 2x Sony FX3 • ${missing ? sellerExcerpt : "2x Sony GM 24-70mm f2.8"} • 5x NP-FZ100 batteries`,
    });
    if (missing) f.tables.listing_resolution_override[0].components = [{ item_id: "body", qty: 2 }, { item_id: "battery", qty: 5 }];
    f.tables.items.push({
      _id: "replacement", name_canonical: "Canon EF 16-35mm f2.8 lens", kind: "lens", status: "active",
      is_marketing_only: false, qty: 3, replacement_cost_gbp: 1400,
    });
    f.tables.storefront_substitution_reviews = [];
    f.tables.audit_log = [];
    const db = { ...f.db, patch: async (id: string, value: any) => {
      const current = await f.db.get(id) as any;
      if (!current) throw Error(`Fixture row missing: ${id}`);
      Object.assign(current, value);
    } };
    const ctx = { db, auth: { getUserIdentity: async () => creator } };
    const weights = [
      { masterItemId: "body", weightGrams: 650 },
      ...(!missing ? [{ masterItemId: "lens", weightGrams: 900 }] : []),
      { masterItemId: "battery", weightGrams: 80 },
      { masterItemId: "replacement", weightGrams: 790 },
    ];
    const rules = [{
      original: missing ? { sellerExcerpt } : { masterItemId: "lens" },
      replacementMasterItemId: "replacement", quantityPerKit: 2, priceAdjustmentPence: 500,
      extensionAdjustmentPence: Array.from({ length: 30 }, (_, index) => 500 * (index + 1)),
      replacementSizeScore: 2, weights,
    }];
    const read = () => invoke(storefrontSubstitutionReview, ctx, { productId: 10 });
    const save = async (patch: Record<string, unknown> = {}) => {
      const current = await read();
      return invoke(saveStorefrontSubstitutionReview, ctx, { productId: 10, expectedRevision: current.revision,
        expectedSnapshotFingerprint: current.snapshotFingerprint, rules, ...patch });
    };
    const rows = () => invoke(__service_catalogueForStorefront, ctx, { accountSlug: "dbcinema" });
    return { ...f, product, ctx, rules, read, save, rows };
  }

  it("uses the owner-approved mapped pair and live physical counts without altering the ordinary kit", async () => {
    const f = reviewFixture();
    const [before] = await f.rows();
    expect(before.componentReplacementEvidence).toBeUndefined();
    const review = await f.read();
    expect(await f.save()).toEqual({ revision: 1, active: true });
    expect(await f.save({ expectedRevision: 0, expectedSnapshotFingerprint: review.snapshotFingerprint })).toEqual({ revision: 1, active: true });
    expect(f.tables.audit_log).toHaveLength(1);
    const [after] = await f.rows();
    expect(after.stockMapping).toEqual(before.stockMapping);
    expect(after.componentReplacementEvidence).toMatchObject({ version: 1, checkoutAvailable: false, reviewedSubstitutions: [{
      originalMasterItemId: "lens", replacementMasterItemId: "replacement", quantityPerKit: 2,
      priceAdjustmentPence: 500, extensionAdjustmentPence: f.rules[0].extensionAdjustmentPence,
      replacementInventory: { masterItemId: "replacement", name: "Canon EF 16-35mm f2.8 lens", active: true, quantityOwned: 3, replacementCost: 1400 },
      weights: f.rules[0].weights,
    }] });
    expect(after.componentReplacementEvidence.reviewedSubstitutions[0]).not.toHaveProperty("declaredMissingOriginal");
    const stored = f.tables.storefront_substitution_reviews[0];
    const reviewedAt = stored.reviewedAt;
    stored.reviewedAt = Date.now() + 60_000;
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
    stored.reviewedAt = reviewedAt;
    const replacement = f.tables.items.find((item: any) => item._id === "replacement");
    replacement.qty = 4;
    expect((await f.rows())[0].componentReplacementEvidence.reviewedSubstitutions[0].replacementInventory.quantityOwned).toBe(4);
    replacement.qty = 1;
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
  });

  it("publishes an exact declared gap through only the authenticated catalogue route", async () => {
    const f = reviewFixture(true);
    expect((await f.read()).coverage).toMatchObject({ unresolved: [sellerExcerpt], missing: [], structured: true });
    await f.save();
    const [row] = await f.rows();
    expect(row.stockMapping.complete).toBe(false);
    expect(row.stockMapping.components.map((component: any) => component.masterItemId)).toEqual(["body", "battery"]);
    vi.stubEnv("DBCINEMA_WEBHOOK_SECRET", "fixture-substitution-token");
    const runQuery = vi.fn(async (_reference, args) => invoke(__service_catalogueForStorefront, f.ctx, args));
    const route = (path: string, token?: string) => invoke(storefrontRead, { runQuery }, new Request("https://fixture.convex.site/dbcinema/storefront-read", {
      method: "POST",
      headers: token ? { "x-dbcinema-sync-token": token } : undefined,
      body: JSON.stringify({ path, args: { accountSlug: "dbcinema" } }),
    }));
    expect((await route("hygglo_products:catalogueForStorefront")).status).toBe(401);
    expect((await route("hygglo_products:storefrontSubstitutionReview", "fixture-substitution-token")).status).toBe(400);
    expect(runQuery).not.toHaveBeenCalled();
    const response = await route("hygglo_products:catalogueForStorefront", "fixture-substitution-token");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toMatch(/PRIVATE SELLER DESCRIPTION|snapshotFingerprint|inventoryFingerprint|reviewedRules/);
    expect(JSON.parse(body).value[0].componentReplacementEvidence.reviewedSubstitutions[0]).toMatchObject({
      originalMasterItemId: "declared:product-10", declaredMissingOriginal: {
        descriptorId: "declared:product-10", label: "Canon EF 16-35mm f4 lens", quantityPerKit: 2, sourceUrl: publicUrl, sourceExcerpt: sellerExcerpt,
      },
    });
    const legacy = await route("hygglo_products:list", "fixture-substitution-token");
    expect(JSON.parse(await legacy.text()).value[0]).not.toHaveProperty("componentReplacementEvidence");
  });

  it("invalidates changed seller copy, stale edits, and revoked evidence", async () => {
    const f = reviewFixture(true);
    const snapshot = await f.read();
    await f.save();
    await expect(f.save({ expectedRevision: 0, rules: [{ ...f.rules[0], priceAdjustmentPence: 700 }] })).rejects.toThrow("Another review changed");
    f.product.description += "\nAbout this rental: Full listing copy changed.";
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
    await expect(f.save({ expectedSnapshotFingerprint: snapshot.snapshotFingerprint })).rejects.toThrow("source listing changed");
    expect(await f.save({ rules: [], expectedSnapshotFingerprint: undefined })).toEqual({ revision: 2, active: false });
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
    expect(f.tables.audit_log.map((record: any) => record.op)).toEqual(["approve", "revoke"]);
  });

  it("recognizes a known retired lens as the sole declared gap without adding its stock pool", async () => {
    const f = reviewFixture(true);
    const retired = {
      _id: "retired", name_canonical: "Canon EF 16-35mm f4 lens", kind: "lens", status: "archived",
      is_marketing_only: false, qty: 0, replacement_cost_gbp: 800,
    };
    f.tables.items.push(retired);
    expect((await f.read()).coverage).toMatchObject({ missing: [{ item_id: "retired", qty: 2 }], unresolved: [] });
    await f.save();
    const [row] = await f.rows();
    expect(row.stockMapping).toMatchObject({ complete: false, owned: false });
    expect(row.stockMapping.components.map((component: any) => component.masterItemId)).toEqual(["body", "battery"]);
    expect(row.componentReplacementEvidence.reviewedSubstitutions[0]).toMatchObject({
      originalMasterItemId: "declared:product-10", declaredMissingOriginal: { sourceExcerpt: sellerExcerpt },
    });
    retired.status = "active";
    retired.qty = 2;
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
  });

  it("fails closed for missing evidence, unrelated gaps, unowned retained stock and owner rejection", async () => {
    vi.stubEnv("RENTAL_MANAGER_ACCESS", "open");
    const f = reviewFixture(true);
    const unauthenticated = { db: f.ctx.db, auth: { getUserIdentity: async () => null } };
    await expect(invoke(storefrontSubstitutionReview, unauthenticated, { productId: 10 })).rejects.toThrow("OWNER_AUTH_REQUIRED");
    await expect(invoke(saveStorefrontSubstitutionReview, unauthenticated, { productId: 10, expectedRevision: 0, rules: [] })).rejects.toThrow("OWNER_AUTH_REQUIRED");
    await expect(invoke(storefrontSubstitutionStock, unauthenticated, { masterItemId: "replacement" })).rejects.toThrow("OWNER_AUTH_REQUIRED");
    await expect(invoke(revokeStorefrontSubstitutionRule, unauthenticated, { productId: 10, expectedRevision: 0, ruleIndex: 0 })).rejects.toThrow("OWNER_AUTH_REQUIRED");
    await expect(f.save({ rules: [{ ...f.rules[0], original: { sellerExcerpt: "1x Canon EF 16-35mm f4 lens" } }] })).rejects.toThrow("stock or delivery facts");
    const originalDescription = f.product.description;
    f.product.description += " • 1x Unmapped broadcast monitor";
    await expect(f.save()).rejects.toThrow("stock or delivery facts");
    f.product.description = originalDescription;
    const body = f.tables.items.find((item: any) => item._id === "body");
    body.qty = 1;
    await expect(f.save()).rejects.toThrow("stock or delivery facts");
    expect(f.tables.audit_log).toHaveLength(0);
    expect(f.tables.storefront_substitution_reviews).toHaveLength(0);
  });

  it("revokes just the selected stale rule without refreshing another rule or changing stock", async () => {
    const f = reviewFixture();
    const item = f.tables.items.find((candidate: any) => candidate._id === "replacement");
    f.tables.items.push({ ...item, _id: "other-lens", name_canonical: "Other lens", weight_kg: 0.79 });
    const alternative = {
      ...f.rules[0], replacementMasterItemId: "other-lens",
      weights: f.rules[0].weights.map(weight => weight.masterItemId === "replacement" ? { ...weight, masterItemId: "other-lens" } : weight),
    };
    const facts = await invoke(storefrontSubstitutionStock, f.ctx, { masterItemId: "other-lens" });
    expect(facts).toEqual({ matches: [], selected: {
      masterItemId: "other-lens", name: "Other lens", kind: "lens", mount: null, active: true,
      quantityOwned: 3, replacementCost: 1400, weightGrams: 790, sizeScore: null,
    } });
    const inventory = JSON.stringify(f.tables.items);
    await f.save({ rules: [...f.rules, alternative] });
    const previousApproval = structuredClone(f.tables.storefront_substitution_reviews[0]);
    f.product.description += "\nAbout this rental: Seller changed the kit.";
    await expect(invoke(revokeStorefrontSubstitutionRule, f.ctx, { productId: 10, expectedRevision: 0, ruleIndex: 0 })).rejects.toThrow("Another review changed");
    expect(await invoke(revokeStorefrontSubstitutionRule, f.ctx, { productId: 10, expectedRevision: 1, ruleIndex: 0 })).toEqual({ revision: 2, active: true });
    expect(f.tables.storefront_substitution_reviews[0]).toMatchObject({
      reviewedAt: previousApproval.reviewedAt, snapshotFingerprint: previousApproval.snapshotFingerprint, rules: [previousApproval.rules[1]],
    });
    expect((await f.rows())[0].componentReplacementEvidence).toBeUndefined();
    expect(JSON.stringify(f.tables.items)).toBe(inventory);
    expect(f.tables.reservations).toEqual([]);
  });
});

it("uses recorded counted units for offered kits, occupied stock and the actual rental feed",async()=>{
 const f=fixture(),tube={_id:"tubes",name_canonical:"Ambitful RGB light tubes 2x set",kind:"lighting",unit_kind:"set",status:"active",is_marketing_only:false,qty:2,replacement_cost_gbp:200,compatibility:{included_with_rental:["2x Ambitful RGB LED tube light"]}};
 f.tables.items=[tube];f.tables.hygglo_products=[{productId:10,accountSlug:"dbcinema",name:"Two tubes",masterItemId:"tubes",description:"Included in this rental: • 2x Ambitful RGB light tube"}];f.tables.online_listings=[];f.tables.listing_resolution_override=[];
 f.tables.reservations=[{_id:"r",account_slug:"dbcinema",status:"confirmed",start_date:"2027-01-01",end_date:"2027-01-02",hygglo_items:[{product_id:10,qty:1}],expanded_items:[{item_id:"tubes",qty:2}]}];
 const before=JSON.stringify(f.tables.items);
 const [product]=await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"});
 expect(product.stockMapping).toMatchObject({complete:true,owned:true});expect(product.stockMapping.components[0]).toMatchObject({qty:1,quantityOwned:2});
 const sources=await loadStockSources({db:f.db} as any);
 expect(stockForItem(sources,tube as any,{item_name:tube.name_canonical,start_date:"2027-01-01",end_date:"2027-01-01",quantity:2})).toMatchObject({available:false,free_units:1});
 const [rental]=await (__service_listActiveForStorefront as any)._handler({db:f.db},{account_slug:"dbcinema"});expect(rental.physical_items).toEqual([{item_id:"tubes",qty:1}]);
 expect(JSON.stringify(f.tables.items)).toBe(before);expect(f.tables.reservations[0].expanded_items).toEqual([{item_id:"tubes",qty:2}]);
});


it("binds reviewed-copy identity to seller wording without leaking it or coupling to stock repairs",async()=>{
 const f=fixture();const read=async()=> (await (__service_catalogueForStorefront as any)._handler({db:f.db},{accountSlug:"dbcinema"}))[0];
 const first=await read();expect(first.copySourceFingerprint).toMatch(/^v1:[a-f0-9]{64}$/);expect(first).not.toHaveProperty("description");
 f.tables.items[0].qty=3;f.tables.listing_resolution_override[0].components[0].qty=1;
 expect((await read()).copySourceFingerprint).toBe(first.copySourceFingerprint);
 f.tables.online_listings[0].description+=" • 1x Unknown lens";
 const changed=await read();expect(changed.copySourceFingerprint).not.toBe(first.copySourceFingerprint);
 f.tables.hygglo_products[0].description="Current provider contents";
 const current=await read();f.tables.online_listings[0].description+="fallback text changed";
 expect((await read()).copySourceFingerprint).toBe(current.copySourceFingerprint);
 f.tables.hygglo_products[0].name+=" different configuration";
 expect((await read()).copySourceFingerprint).not.toBe(current.copySourceFingerprint);
});
