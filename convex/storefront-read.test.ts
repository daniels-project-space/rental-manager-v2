import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({authComponent:{registerRoutes:vi.fn(),safeGetAuthUser:vi.fn()},createAuth:vi.fn()}));
import http, { storefrontRead } from "./http";
import { __service_listForStorefront as itemsService, listForReconcile as itemsPublic } from "./items";
import { upsertProductsBatch, __pushMarketingOverrides, __pushOwnerMarketingChunk, __service_listForStorefront as productsService, storefrontCacheFingerprint } from "./hygglo_products";
import { CATALOGUE_KEY, catalogueDigest, catalogueProduct, packCatalogue, packedCatalogueDigest } from "./lib/catalogue_read_cache";
import { __service_listActiveForStorefront as activeService, __service_listDemandForStorefront as demandService } from "./reservations";
import { getFunctionName } from "convex/server";
const secret="fixture-read-service";
const request=(body:unknown={path:"items:listForReconcile",args:{}},token:string|null=secret)=>new Request("https://fixture-manager.convex.site/dbcinema/storefront-read",{method:"POST",headers:token?{"x-dbcinema-sync-token":token}:{},body:typeof body==="string"?body:JSON.stringify(body)});
const invoke=(ctx:any,req:Request)=>(storefrontRead as any)._handler(ctx,req);
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.clearAllMocks()});
describe("registered private storefront read transport",()=>{
 it("is routed as POST and rejects missing service setup or wrong credentials before reads",async()=>{
  expect(http.lookup("/dbcinema/storefront-read","POST")?.[0]).toBe(storefrontRead);
  expect(http.lookup("/dbcinema/storefront-read","GET")).toBeNull();
  const runQuery=vi.fn();vi.stubEnv("DBCINEMA_WEBHOOK_SECRET","");expect((await invoke({runQuery},request())).status).toBe(503);
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);for(const token of [null,"bad"]){expect((await invoke({runQuery},request(undefined,token))).status).toBe(401)}expect(runQuery).not.toHaveBeenCalled();
 });
 it.each([
  "not json",{path:"items:listForReconcile",args:[]},{path:"items:listForReconcile",args:{token:"injected"}},
  {path:"items:listForReconcile",args:{},write:true},{path:"bookings:delete",args:{}},{path:"constructor",args:{}},
  {path:"hygglo_products:list",args:{}},{path:"hygglo_products:list",args:{accountSlug:"other"}},
  {path:"reservations:listForReconcile",args:{account_slug:"all"}},{path:"reservations:listActiveForStorefront",args:{account_slug:"dbcinema",limit:100}},
 ])("rejects unsupported account/functions/arguments without dispatch: %j",async body=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);const runQuery=vi.fn();const response=await invoke({runQuery},request(body));expect(response.status).toBe(400);expect(runQuery).not.toHaveBeenCalled();
 });
 it("bounds the authenticated request and hides source exceptions",async()=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);const runQuery=vi.fn();expect((await invoke({runQuery},request("x".repeat(4097)))).status).toBe(413);expect(runQuery).not.toHaveBeenCalled();
  const response=await invoke({runQuery:async()=>{throw Error("PRIVATE SOURCE DETAIL")}},request());expect(response.status).toBe(503);expect(await response.text()).not.toContain("PRIVATE");
 });
 it("uses actual internal counterparts while public inventory remains owner-protected",async()=>{
  vi.stubEnv("OWNER_AUTH_REQUIRED","true");vi.stubEnv("RENTAL_MANAGER_ACCESS","owner");vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);
  const rows:any={items:[{_id:"body",name_canonical:"Fixture camera",qty:2,status:"active",is_marketing_only:false}],hygglo_products:[{accountSlug:"dbcinema",productId:10,name:"Fixture kit",masterItemId:"body",private_note:"SECRET"},{accountSlug:"other",productId:11,name:"Other account"}],reservations:[{_id:"r1",account_slug:"dbcinema",start_date:"2090-01-01",end_date:"2090-01-02",status:"confirmed",order_step:"DELIVERED",renter_name:"PRIVATE",items:[{product_id:10,qty:1,item_name:"Fixture camera",private_note:"SECRET"}],resolved_items:[{item_id:"body",qty:1,item_name_canonical:"Fixture camera",private_note:"SECRET"}]}]};
 const db={query:(table:string)=>{let values=rows[table]??[];const q:any={withIndex:(_:string,fn:any)=>{const selector:any={eq:(k:string,v:any)=>{values=values.filter((r:any)=>r[k]===v);return selector},gte:(k:string,v:any)=>{values=values.filter((r:any)=>r[k]>=v);return selector}};fn(selector);return q},take:async(limit:number)=>values.slice(0,limit),collect:async()=>values};return q}};
  await expect((itemsPublic as any)._handler({db,auth:{getUserIdentity:async()=>null}},{})).rejects.toThrow("OWNER_AUTH_REQUIRED");
  const counterparts:any={"items:__service_listForStorefront":itemsService,"hygglo_products:__service_listForStorefront":productsService,"reservations:__service_listActiveForStorefront":activeService,"reservations:__service_listDemandForStorefront":demandService};
  const reads:string[]=[];const ctx={runQuery:async(ref:any,args:any)=>{const name=getFunctionName(ref);reads.push(name);return counterparts[name]._handler({db},args)}};
  for(const [path,args] of [["items:listForReconcile",{}],["hygglo_products:list",{accountSlug:"dbcinema"}],["reservations:listActiveForStorefront",{account_slug:"dbcinema"}],["reservations:listForReconcile",{account_slug:"dbcinema"}]] as const){
   const response=await invoke(ctx,request({path,args}));expect(response.status).toBe(200);expect(response.headers.get("Cache-Control")).toBe("no-store");const receipt=await response.json();expect(receipt).toMatchObject({protocolVersion:1,status:"success",path});expect(receipt.value).toHaveLength(1);expect(JSON.stringify(receipt)).not.toMatch(/PRIVATE|SECRET|Other account/);
  }
 expect(reads).toHaveLength(4);
 });
 it("passes effective marketing-tag state through the private catalogue bridge",async()=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);
  const row={productId:31,name:"Fixture light",isPublished:true,isMarketingOnly:true,marketingOnlyMode:"manual",marketingOnlyUpdatedAt:123,copySourceFingerprint:"v1:"+"a".repeat(64),description:"PRIVATE SELLER DESCRIPTION",privateNote:"MUST NOT LEAK"};
  const runQuery=vi.fn(async()=>[row]);
  const response=await invoke({runQuery},request({path:"hygglo_products:catalogueForStorefront",args:{accountSlug:"dbcinema"}}));
  expect(response.status).toBe(200);
  expect(runQuery).toHaveBeenCalledTimes(1);
  const receipt=await response.json();
  expect(receipt.value).toEqual([{productId:31,name:"Fixture light",isPublished:true,isMarketingOnly:true,marketingOnlyMode:"manual",marketingOnlyUpdatedAt:123,copySourceFingerprint:"v1:"+"a".repeat(64)}]);
 expect(JSON.stringify(receipt)).not.toContain("MUST NOT LEAK");expect(JSON.stringify(receipt)).not.toContain("PRIVATE SELLER DESCRIPTION");
 });
 it("pushes saved tags only to the configured DB Cinema Convex route and verifies the receipt",async()=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);vi.stubEnv("DBCINEMA_MARKETING_SYNC_URL","https://zany-wolf-18.convex.site/dbcinema/manager-marketing-tags");
  const changes=[{productId:31,marketingOnly:true,mode:"manual" as const,updatedAt:123}];
  const fetchMock=vi.fn(async(input:any,init:any)=>{expect(String(input)).toBe("https://zany-wolf-18.convex.site/dbcinema/manager-marketing-tags");expect(init.headers["x-dbcinema-sync-token"]).toBe(secret);expect(JSON.parse(init.body)).toEqual({protocolVersion:1,changes});return new Response(JSON.stringify({protocolVersion:1,acknowledged:1,missing:0,stale:0}),{status:200});});
  vi.stubGlobal("fetch",fetchMock);
  await expect((__pushMarketingOverrides as any)._handler({}, {changes})).resolves.toEqual({updated:1,missing:0});
  expect(fetchMock).toHaveBeenCalledTimes(1);
 });
 it("refuses an unconfigured or unverified storefront target",async()=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);vi.stubEnv("DBCINEMA_MARKETING_SYNC_URL","https://example.com/dbcinema/manager-marketing-tags");
  const fetchMock=vi.fn();vi.stubGlobal("fetch",fetchMock);
  await expect((__pushMarketingOverrides as any)._handler({}, {changes:[{productId:31,marketingOnly:true,mode:"manual",updatedAt:123}]})).rejects.toThrow("URL is invalid");
  expect(fetchMock).not.toHaveBeenCalled();
 });
 it("classifies uncertain, rejected and partial chunk receipts without exposing provider errors",async()=>{
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET",secret);vi.stubEnv("DBCINEMA_MARKETING_SYNC_URL","https://fixture.convex.site/dbcinema/manager-marketing-tags");
  const changes=[{productId:31,marketingOnly:true,mode:"manual" as const,updatedAt:123}];
  const invokeChunk=()=> (__pushOwnerMarketingChunk as any)._handler({}, {changes});
  const syntheticSecret="synthetic-provider-error-secret";
  vi.stubGlobal("fetch",vi.fn(async()=>{throw Error(syntheticSecret)}));
  const network=await invokeChunk();expect(network).toMatchObject({ok:false,retryable:true});expect(JSON.stringify(network)).not.toContain(syntheticSecret);
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("unavailable",{status:503})));
  expect(await invokeChunk()).toMatchObject({ok:false,retryable:true});
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("forbidden",{status:403})));
  expect(await invokeChunk()).toMatchObject({ok:false,retryable:false});
  vi.stubGlobal("fetch",vi.fn(async()=>new Response("not json",{status:200})));
  expect(await invokeChunk()).toMatchObject({ok:false,retryable:true});
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json({protocolVersion:1,acknowledged:0,missing:1,stale:0})));
  expect(await invokeChunk()).toMatchObject({ok:false,retryable:false});
  vi.stubGlobal("fetch",vi.fn(async()=>Response.json(null)));
  expect(await invokeChunk()).toMatchObject({ok:false,retryable:false});
 });
 it("rejects an oversized chunk before contacting the customer site",async()=>{
  const fetchMock=vi.fn();vi.stubGlobal("fetch",fetchMock);
  const changes=Array.from({length:51},(_,index)=>({productId:index+1,marketingOnly:true,mode:"manual" as const,updatedAt:123}));
  expect(await (__pushOwnerMarketingChunk as any)._handler({}, {changes})).toMatchObject({ok:false,retryable:false});
  expect(fetchMock).not.toHaveBeenCalled();
 });
});


describe("conditional catalogue reads", () => {
  it("returns unchanged for the same fingerprint and full rows when the catalogue changes", async () => {
    vi.stubEnv("DBCINEMA_WEBHOOK_SECRET", secret);
    const product = { _id: "p1", _creationTime: 1, accountSlug: "dbcinema", productId: 10, name: "Fixture kit", isPublished: true, isMarketingOnly: false, prices: [{ days: 1, price: 12.5 }], images: [], unavailableDates: [], listings: [], private_note: "SECRET" };
    const tables: Record<string, any[]> = { hygglo_products: [product, { _id: "p2", _creationTime: 2, accountSlug: "other", productId: 11, name: "Other account" }], catalogue_cache_state: [], catalogue_cache_blobs: [], product_read_gate: [] };
    const reads: string[] = [];
    const db = { query(table: string) { const filters: Array<[string, unknown]> = []; const q: any = { withIndex(_n: string, fn: any) { const selector: any = { eq(k: string, v: any) { filters.push([k, v]); return selector; } }; fn(selector); return q; }, async collect() { reads.push(table); return structuredClone((tables[table] ?? []).filter((row) => filters.every(([k, v]) => row[k] === v))); }, async take(n: number) { return (await q.collect()).slice(0, n); }, async first() { return (await q.take(1))[0] ?? null; }, async unique() { const rows = await q.take(2); if (rows.length > 1) throw Error("Duplicate"); return rows[0] ?? null; } }; return q; } };
    const rows = [catalogueProduct(product as never)];
    const data = packCatalogue(rows);
    tables.catalogue_cache_state.push({ _id: "state", key: CATALOGUE_KEY, revision: 4, ready_revision: 4, enabled: true, queued: false, job_token: 0, attempts: 0, updated_at: 1 });
    tables.catalogue_cache_blobs.push({ _id: "blob", key: CATALOGUE_KEY, version: 1, revision: 4, data, count: 1, sha256: await catalogueDigest(rows), packed_sha256: await packedCatalogueDigest(data) });
    const ctx = { runQuery: async (ref: any, args: any) => { const name = getFunctionName(ref); if (name.endsWith(":storefrontCacheFingerprint")) return (storefrontCacheFingerprint as any)._handler({ db }, args); if (name.endsWith(":__service_listForStorefront")) return (productsService as any)._handler({ db }, args); throw Error(name); } };
    const send = (body: unknown) => invoke(ctx, request(body));
    const plain = await send({ path: "hygglo_products:list", args: { accountSlug: "dbcinema" } });
    expect(plain.status).toBe(200);
    const plainBody = await plain.json();
    expect(plainBody).toEqual({ protocolVersion: 1, status: "success", path: "hygglo_products:list", value: [{ productId: 10, name: "Fixture kit", isPublished: true, isMarketingOnly: false, prices: [{ days: 1, price: 12.5 }], images: [], unavailableDates: [], listings: [] }] });
    expect(JSON.stringify(plainBody)).not.toContain("SECRET");
    reads.length = 0;
    const same = await send({ path: "hygglo_products:list", args: { accountSlug: "dbcinema" }, fingerprint: "catalogue:4" });
    expect(await same.json()).toEqual({ protocolVersion: 1, status: "success", path: "hygglo_products:list", unchanged: true });
    expect(reads).toEqual(["catalogue_cache_state"]);
    tables.catalogue_cache_state[0].revision = 5;
    tables.hygglo_products[0].name = "Fresh kit";
    const changed = await send({ path: "hygglo_products:list", args: { accountSlug: "dbcinema" }, fingerprint: "catalogue:4" });
    const changedBody = await changed.json();
    expect(changedBody.unchanged).toBeUndefined();
    expect(changedBody.value[0].name).toBe("Fresh kit");
    expect(changedBody.value).toHaveLength(1);
  });
});

describe('owner-confirmed physical identities during later catalogue imports',()=>{
 it('preserves a reviewed link in both full and compact rows, and clears it when the offer title changes',async()=>{
  const title='Hollyland Pyro S Kit';
  const rows:any={hygglo_products:[{_id:'product',accountSlug:'diogo',productId:1173775,name:title,masterItemId:'pyro',stockIdentityOverride:{itemId:'pyro',title,source:'Owner confirmation'}}],hygglo_product_context:[]};
  const db:any={query:(table:string)=>{let values=rows[table]??[];const q:any={withIndex:(_:string,fn:any)=>{const selector:any={eq:(k:string,v:any)=>{values=values.filter((r:any)=>r[k]===v);return selector}};fn(selector);return q},take:async(limit:number)=>values.slice(0,limit),first:async()=>values[0]??null,unique:async()=>{if(values.length>1)throw Error("Non-unique fixture index");return values[0]??null}};return q},patch:async(id:string,patch:any)=>{const row=Object.values(rows).flat().find((r:any)=>r._id===id) as any;Object.assign(row,patch)},insert:async(table:string,value:any)=>{const row={_id:table+'-new',...value};(rows[table]??=[]).push(row);return row._id}};
  const incoming={accountSlug:'diogo',productId:1173775,name:title,masterItemId:'mars',isMarketingOnly:true,isPublished:true,prices:[],images:[],listings:[],unavailableDates:[]};
  await (upsertProductsBatch as any)._handler({db},{products:[incoming]});
  expect(rows.hygglo_products[0].masterItemId).toBe('pyro');expect(rows.hygglo_product_context[0].master_item_id).toBe('pyro');
  await (upsertProductsBatch as any)._handler({db},{products:[{...incoming,name:'Different replacement offer'}]});
  expect(rows.hygglo_products[0].masterItemId).toBe('mars');expect(rows.hygglo_products[0].stockIdentityOverride).toBeUndefined();expect(rows.hygglo_product_context[0].master_item_id).toBe('mars');
 });
});
