import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("./auth",()=>({authComponent:{safeGetAuthUser:vi.fn(async()=>({_id:'owner'}))}}));
import { getFunctionName } from "convex/server";
import { binding, context, deliveryDetails, refresh, stockReviews } from "./websiteVerification";
import { adminPatchRichFieldsByHyggloId, adminSetStatus, adminMarkUnreturned, getByHygglo, listPendingWithoutDecision } from "./reservations";
const invoke=(f:any,ctx:any,args:any)=>f._handler(ctx,args);
const args={reservationId:'reservation-1'};
function fixture(){
 const row:any={_id:'reservation-1',account_slug:'dbcinema_web',hygglo_order_id:'website-booking',booking_status:'confirmed',site_revision:2};
 const q:any={withIndex:()=>q,collect:async()=>[row],first:async()=>({auth_user_id:'owner'})};
 const ctx:any={db:{get:vi.fn(async()=>row),query:()=>q,patch:vi.fn()},auth:{getUserIdentity:vi.fn(async()=>({subject:'owner',issuer:'https://owner.convex.site'}))},runMutation:vi.fn(async()=>({receipts:[{outcome:'applied'}]}))};
 ctx.runQuery=vi.fn(async(ref:any,params:any)=>getFunctionName(ref)==='owner_access:get'?{auth_user_id:'owner'}:invoke(binding,ctx,params));return {ctx,row};
}
beforeEach(()=>{vi.stubEnv('CONVEX_SITE_URL','https://owner.convex.site');vi.stubEnv('OWNER_AUTH_REQUIRED','false');vi.stubEnv('DBCINEMA_CONVEX_URL','https://website.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','private-server-token')});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();vi.clearAllMocks()});
it('keeps legacy paid bookings unapproved and permits only linked website rentals',async()=>{
 const {ctx,row}=fixture();expect(await invoke(context,ctx,args)).toMatchObject({bookingId:'website-booking',verification:null,sourceRevision:2});
 row.account_slug='leo';await expect(invoke(context,ctx,args)).rejects.toThrow('Select a DB Cinema');
});
it('lists a bounded owner-only stock-review queue without exposing other records',async()=>{
 const {ctx}=fixture();const records=Array.from({length:21},(_,i)=>({bookingId:`booking-${i}`,updatedAt:i,privateValue:'not-exposed'}));
 const originalQuery=ctx.db.query;ctx.db.query=vi.fn((table:string)=>{if(table!=='website_stock_review_alerts')return originalQuery(table);return {withIndex:(index:string)=>{expect(index).toBe('by_updated');return {order:(direction:string)=>{expect(direction).toBe('desc');return {take:async(limit:number)=>{expect(limit).toBe(21);return records}}}}}}});
 const result=await invoke(stockReviews,ctx,{});expect(result.rows).toHaveLength(20);expect(result.hasMore).toBe(true);
 expect(result.rows[0]).toEqual({bookingId:'booking-0',updatedAt:0});expect(JSON.stringify(result)).not.toContain('not-exposed');
});
it('provides an exact handover link separately from the chat link for the owner', async () => {
  const { ctx, row } = fixture();
  row.pickup_method = 'delivery';
  row.return_method = 'collection';
  row.deliveryAddress = 'private fixture address';
  const handover = await invoke(context, ctx, args);
  expect(handover).toMatchObject({
    websiteUrl: 'https://dbcinemarentals.com/admin?rental=website-booking#messages',
    handoverUrl: 'https://dbcinemarentals.com/admin?rental=website-booking&action=handover',
    handoverLabel: 'Open delivery handover',
  });
  expect(JSON.stringify(handover)).not.toContain('private fixture address');
  row.pickup_method = 'collection';
  expect(await invoke(context, ctx, args)).toMatchObject({ handoverLabel: 'Open collection handover' });
});
it('rejects unauthenticated reads and refresh before contacting website',async()=>{
 const {ctx}=fixture();ctx.auth.getUserIdentity=vi.fn(async()=>null);const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
 await expect(invoke(context,ctx,args)).rejects.toThrow();await expect(invoke(refresh,ctx,args)).rejects.toThrow();expect(fetcher).not.toHaveBeenCalled();
});
it('refreshes exactly one bound booking through authenticated source, never a financial endpoint',async()=>{
 const {ctx}=fixture();vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{const request=JSON.parse(options.body);expect(request).toMatchObject({path:'rmv2_sync:forRmv2SyncBooking',args:{token:'private-server-token',bookingId:'website-booking'}});return {ok:true,json:async()=>({status:'success',value:{id:'website-booking',revision:3}})}}));
 expect(await invoke(refresh,ctx,args)).toEqual({ok:true});expect(ctx.runMutation).toHaveBeenCalledTimes(1);expect(ctx.runMutation.mock.calls[0][1]).toEqual({bookings:[{id:'website-booking',revision:3}],reconcile:false});
});
it('rejects cross-booking source data and sanitizes provider errors',async()=>{
 const {ctx}=fixture();vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({status:'success',value:{id:'other'}})})));
 await expect(invoke(refresh,ctx,args)).rejects.toThrow('could not be refreshed');expect(ctx.runMutation).not.toHaveBeenCalled();
 vi.stubGlobal('fetch',vi.fn(async()=>({ok:false,json:async()=>({status:'error',errorMessage:'private-server-token'})})));await expect(invoke(refresh,ctx,args)).rejects.not.toThrow('private-server-token');
});
it('blocks website approval and handover overrides without writing any row',async()=>{
 const {ctx}=fixture();for(const fields of [{order_step:'DELIVERED'},{order_step:'VERIFIED'},{booking_status:'active'}])await expect(invoke(adminPatchRichFieldsByHyggloId,ctx,{hygglo_order_id:'website-booking',...fields})).rejects.toThrow('must be managed in DB Cinema');expect(ctx.db.patch).not.toHaveBeenCalled();
});

it('blocks manual website status and return restoration overrides',async()=>{
 const {ctx,row}=fixture();await expect(invoke(adminSetStatus,ctx,{reservation_id:row._id,new_status:'active',reason:'local override'})).rejects.toThrow('must be managed in DB Cinema');
 row.status='completed';await expect(invoke(adminMarkUnreturned,ctx,{reservationId:row._id})).rejects.toThrow('must be managed in DB Cinema');expect(ctx.db.patch).not.toHaveBeenCalled();
});

it('legacy raw getters retain rental data but omit private verification and credit details even with the global owner gate off',async()=>{
 const {ctx,row}=fixture();row.site_verification={accountId:'private-account',sessionId:'private-provider-session',approved:true};row.items=[{item_id:'camera',qty:2}];row.site_rental_revenue={version:1,currency:'GBP',complete:true,cashPence:3000,creditPence:500};row.net_to_owner_gbp=30;
 const q:any={withIndex:()=>q,collect:async()=>[row],first:async()=>null,order:()=>q,take:async()=>[row]};ctx.db.query=(table:string)=>table==='owner_access'?{first:async()=>({auth_user_id:'owner'})}:q;
 const rental=await invoke(getByHygglo,ctx,{hygglo_order_id:row.hygglo_order_id});expect(rental).toMatchObject({_id:row._id,items:row.items,net_to_owner_gbp:30});expect(rental).not.toHaveProperty('site_verification');expect(rental).not.toHaveProperty('site_rental_revenue');
 const pending=await invoke(listPendingWithoutDecision,ctx,{});expect(pending).toHaveLength(1);expect(pending[0]).not.toHaveProperty('site_verification');expect(pending[0]).not.toHaveProperty('site_rental_revenue');expect(row.site_verification.sessionId).toBe('private-provider-session');
 expect((await invoke(context,ctx,args)).verification).toEqual(row.site_verification);
});

function sourceBooking(value: Record<string, unknown>, ok = true) {
  const fetcher = vi.fn(async (_url: string, options: { body: string }) => {
    expect(JSON.parse(options.body)).toEqual({ path: "rmv2_sync:forRmv2SyncBooking", args: { token: "private-server-token", bookingId: "website-booking" }, format: "json" });
    return { ok, json: async () => ({ status: ok ? "success" : "error", value }) };
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

it("reads private delivery details for the exact linked Website booking without persisting or exposing other source data", async () => {
  const { ctx } = fixture();
  const fetcher = sourceBooking({ id: "website-booking", status: "active", fulfilment: "delivery", deliveryLegs: "round_trip",
    deliveryAddress: " 21 Test Street, London, SW1A 1AA ", deliveryPostcode: "SW1A 1AA", customerEmail: "private@example.invalid", verification: { sessionId: "private-session" } });
  await expect(invoke(deliveryDetails, ctx, args)).resolves.toEqual({ kind: "delivery", legs: "round_trip", address: "21 Test Street, London, SW1A 1AA", postcode: "SW1A 1AA" });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(ctx.runMutation).not.toHaveBeenCalled();
  expect(ctx.db.patch).not.toHaveBeenCalled();
});

it("requires the real owner and a Website reservation before reading delivery details", async () => {
  const { ctx, row } = fixture();
  vi.stubEnv("RENTAL_MANAGER_ACCESS", "open");
  const fetcher = sourceBooking({});
  ctx.auth.getUserIdentity.mockResolvedValueOnce(null);
  await expect(invoke(deliveryDetails, ctx, args)).rejects.toThrow("OWNER_AUTH_REQUIRED");
  row.account_slug = "dbcinema";
  await expect(invoke(deliveryDetails, ctx, args)).rejects.toThrow("Select a DB Cinema");
  expect(fetcher).not.toHaveBeenCalled();
});

it("does not reveal a different or cancelled rental, or guess legacy courier legs", async () => {
  const { ctx } = fixture();
  sourceBooking({ id: "not-the-booking", status: "active", fulfilment: "delivery", deliveryAddress: "private" });
  await expect(invoke(deliveryDetails, ctx, args)).rejects.toThrow("Could not load website delivery details");
  sourceBooking({ id: "website-booking", status: "cancelled", fulfilment: "delivery", deliveryAddress: "private" });
  await expect(invoke(deliveryDetails, ctx, args)).resolves.toEqual({ kind: "unavailable" });
  sourceBooking({ id: "website-booking", status: "confirmed", fulfilment: "pickup", deliveryAddress: "private" });
  await expect(invoke(deliveryDetails, ctx, args)).resolves.toEqual({ kind: "pickup" });
  sourceBooking({ id: "website-booking", status: "pending_verification", fulfilment: "delivery", deliveryAddress: "Test Place" });
  await expect(invoke(deliveryDetails, ctx, args)).resolves.toEqual({ kind: "delivery", legs: null, address: "Test Place", postcode: null });
});
