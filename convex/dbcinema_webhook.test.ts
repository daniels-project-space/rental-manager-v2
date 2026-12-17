import { describe, expect, it, vi, afterEach } from 'vitest';
import {getFunctionName} from 'convex/server';
vi.mock('./auth',()=>({authComponent:{registerRoutes:vi.fn()},createAuth:vi.fn()}));
vi.mock('./hygglo',()=>({computePollHash:(s:string)=>s}));
vi.mock('./notifications',()=>({queueNotificationEvents:vi.fn(async()=>1)}));
import pipeline from './fixtures/dbcinema_paid_stock.json';
import {loadStockSources,stockForItem} from './lib/renter_stock';
import http from './http';
import { upsertSiteBookingsBatch, upsertStockReviewFinancialBatch } from './sync_dbcinema_web';
const route=http.lookup('/dbcinema/booking-sync','POST')![0] as any;
function fixture(){
 const rows=new Map<string,any>();let serial=0;
 let docs=0;const selected=(table:string,filters:Array<(row:any)=>boolean>)=>[...rows.values()].filter(r=>r.table===table&&filters.every(filter=>filter(r)));
 const db={normalizeId:(table:string,id:string)=>id.startsWith(table+':')||rows.get(id)?.table===table?id:null,get:async(id:string)=>{const row=rows.get(id)??null;if(row)docs++;return row},delete:async(id:string)=>{rows.delete(id)},insert:async(table:string,value:any)=>{const id=`${table}:${++serial}`;rows.set(id,{...value,_id:id,_creationTime:serial,table});return id},patch:async(id:string,value:any)=>rows.set(id,{...rows.get(id),...value}),query:(table:string)=>{
  const filters:Array<(row:any)=>boolean>=[];const q:any={withIndex:(_:string,select:any)=>{const selector:any={
    eq:(k:string,v:any)=>{filters.push(r=>r[k]===v);return selector},
    gte:(k:string,v:any)=>{filters.push(r=>r[k]>=v);return selector},
    lte:(k:string,v:any)=>{filters.push(r=>r[k]<=v);return selector},
  };select?.(selector);return q},collect:async()=>{const found=selected(table,filters);docs+=found.length;return found},take:async(n:number)=>{const found=selected(table,filters).slice(0,n);docs+=found.length;return found},first:async()=>{const row=selected(table,filters)[0]??null;if(row)docs++;return row},unique:async()=>{const found=selected(table,filters);if(found.length>1)throw Error('Duplicate unique key');if(found[0])docs++;return found[0]??null}};return q;
 }};
 const ctx:any={db,scheduler:{runAfter:vi.fn()}};ctx.runMutation=vi.fn(async(ref,args)=>{
  if(getFunctionName(ref).endsWith('upsertStockReviewFinancialBatch')) return(upsertStockReviewFinancialBatch as any)._handler(ctx,args);
  expect(args.reconcile).toBe(false);return(upsertSiteBookingsBatch as any)._handler(ctx,args)});return{ctx,rows,docs:()=>docs,resetDocs(){docs=0}};
}
const booking=(extra:any={})=>({id:'web-receipt',revision:4,status:'confirmed',start:Date.UTC(2035,0,1),end:Date.UTC(2035,0,2),subtotal:100,total:100,currency:'GBP',lineItems:[],...extra});
const request=(b:any,token='receipt-fixture')=>new Request('https://manager.example.invalid/dbcinema/booking-sync',{method:'POST',headers:{'content-type':'application/json','x-dbcinema-sync-token':token},body:JSON.stringify({booking:b})});
const invoke=(ctx:any,req:Request)=>route._handler(ctx,req) as Promise<Response>;
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks()});
describe('actual booking-sync HTTP receipts',()=>{
 it('attests exact application, repeat, newer return and stale delivery',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx,rows}=fixture(),b=booking();
  expect(await(await invoke(ctx,request(b))).json()).toEqual({ok:true,version:1,bookingId:b.id,receivedRevision:4,appliedRevision:4,outcome:'applied'});
  expect(await(await invoke(ctx,request(b))).json()).toMatchObject({outcome:'unchanged',appliedRevision:4});
  expect(await(await invoke(ctx,request(booking({revision:5,status:'returned'})))).json()).toMatchObject({outcome:'applied',receivedRevision:5,appliedRevision:5});
  expect([...rows.values()].find(r=>r.table==='reservations')).toMatchObject({site_revision:5,status:'completed',order_step:'REVIEWED'});
  expect(await(await invoke(ctx,request(b))).json()).toMatchObject({outcome:'stale',receivedRevision:4,appliedRevision:5});
  expect([...rows.values()].find(r=>r.table==='reservations')).toMatchObject({site_revision:5,status:'completed'});
 });
 it('carries timing on the authenticated webhook without changing the existing stock receipt', async () => {
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET', 'receipt-fixture');
  const { ctx, rows } = fixture();
  const b = booking({ checkoutPaidAt: Date.UTC(2026, 8, 30, 23, 45),
    rentalRevenue: { version: 1, complete: true, currency: 'GBP', cashPence: 9500, creditPence: 1000 } });
  const call = (payload: any) => invoke(ctx, request(payload));
  await call(b);
  const row = () => [...rows.values()].find(record => record.table === 'reservations');
  const before = structuredClone(row());
  const timing = { version: 1, currency: 'GBP',
    dated: [{ date: '2026-10-01', receivedPence: 10000, refundedPence: 0, count: 1 }],
    undated: { receivedPence: 0, refundedPence: 500, count: 1 } };
  expect(await (await call({ ...b, rentalCashTiming: timing })).json()).toEqual({
    ok: true, version: 1, bookingId: b.id, receivedRevision: 4, appliedRevision: 4, outcome: 'unchanged',
  });
  expect(row()).toEqual(before);
  expect([...rows.values()].filter(record => record.table === 'website_cash_months')).toHaveLength(2);
  expect(await (await call({ ...b, revision: 3, rentalCashTiming: timing })).json()).toMatchObject({ outcome: 'stale' });
  expect([...rows.values()].filter(record => record.table === 'website_cash_receipts')).toHaveLength(1);
 });
 it('attests only the explicit unpaid skip and refuses unknown records',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx,rows}=fixture();
  expect(await(await invoke(ctx,request(booking({status:'pending_payment'})))).json()).toEqual({ok:true,version:1,bookingId:'web-receipt',receivedRevision:4,appliedRevision:null,outcome:'ignored',reason:'unpaid'});
  expect([...rows.values()].some(r=>r.table==='reservations')).toBe(false);expect((await invoke(ctx,request(booking({status:'unknown'})))).status).toBe(422);
 });
 it('returns an exact reconciliation receipt for legacy pending verification without payment proof', async () => {
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET', 'receipt-fixture');
  const { ctx, rows } = fixture();
  const source = booking({ status: 'pending_verification', checkoutPaidAt: null });
  const response = await invoke(ctx, request(source));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, version: 1, bookingId: source.id, receivedRevision: 4, appliedRevision: null, outcome: 'ignored', reason: 'stock_reconciliation_needs_review' });
  expect([...rows.values()].some(row => row.table === 'reservations')).toBe(false);
  expect((await invoke(ctx, request({ ...source, paidPendingTimestampInvalid: true }))).status).toBe(500);
 });
 it('accepts an authenticated money-only stock review without changing the saved allocation',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const {ctx,rows}=fixture();const source=booking();
  await invoke(ctx,request(source));const row=()=>[...rows.values()].find(record=>record.table==='reservations');const before=structuredClone(row());
  const financialReview={id:source.id,revision:5,status:'pending_verification',rentalRevenue:{version:1,complete:true,currency:'GBP',cashPence:7500,creditPence:0},
   rentalCashTiming:{version:1,currency:'GBP',dated:[{date:'2026-11-05',receivedPence:7500,refundedPence:0,count:1}],undated:{receivedPence:0,refundedPence:0,count:0}}};
  const make=(token='receipt-fixture',body:any={financialReview})=>new Request('https://manager.example.invalid/dbcinema/booking-sync',{method:'POST',headers:{'content-type':'application/json','x-dbcinema-sync-token':token},body:JSON.stringify(body)});
  expect((await invoke(ctx,make('wrong'))).status).toBe(401);
  const response=await invoke(ctx,make());expect(await response.json()).toEqual({ok:true,version:1,kind:'stock_review_financial',bookingId:source.id,revision:5});
  expect(row()).toMatchObject({status:before.status,booking_status:'pending_verification',site_stock_review:true,net_to_owner_gbp:75});
  expect(row().site_item_windows).toEqual(before.site_item_windows);
  expect((await invoke(ctx,make('receipt-fixture',{financialReview,booking:source}))).status).toBe(400);
 });
 it('mirrors one-way delivery without a courier return or a stored address', async () => {
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET', 'receipt-fixture');
  const { ctx, rows } = fixture();
  const b = booking({ fulfilment: 'delivery', deliveryLegs: 'one_way', deliveryAddress: 'private fixture address' });
  const response = await invoke(ctx, request(b));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ outcome: 'applied', appliedRevision: 4 });
  const reservation = [...rows.values()].find(row => row.table === 'reservations');
  expect(reservation).toMatchObject({ pickup_method: 'delivery', return_method: 'collection' });
  expect(JSON.stringify(reservation)).not.toContain('private fixture address');
 });
 it('rejects auth, config and malformed requests before mutation',async()=>{
  const{ctx}=fixture();vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');expect((await invoke(ctx,request(booking(),'foreign'))).status).toBe(401);
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','');expect((await invoke(ctx,request(booking()))).status).toBe(503);
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');expect((await invoke(ctx,request(null))).status).toBe(400);expect(ctx.runMutation).not.toHaveBeenCalled();
 });
 it.each(["precise", "legacy", "unbuffered"])("rejects a top-level date transfer and processes exact nested %s windows", async mode => {
  vi.stubEnv("DBCINEMA_WEBHOOK_SECRET", "receipt-fixture");
  vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "true");
  vi.stubEnv("DBCINEMA_SHARED_STOCK_ENABLED", "true");
  vi.stubEnv("SHARED_STOCK_AUTHORITY_EXPERIMENTAL", "true");
  const { ctx, rows } = fixture();
  const itemId = await ctx.db.insert("items", { name_canonical: "Camera", qty: 1, status: "active", is_marketing_only: false });
  const old = { itemId, start: Date.UTC(2035, 0, 1, 10), end: Date.UTC(2035, 0, 2, 18), quantity: 1 };
  const next = { itemId, start: Date.UTC(2035, 0, 2, 10), end: Date.UTC(2035, 0, 3, 18), quantity: 1 };
  const day = 86_400_000, hour = 3_600_000;
  const physical = (w: typeof old) => mode === "legacy" ? [{
    rmv2ItemId: itemId, start: Math.floor(w.start / day) * day, end: Math.floor(w.end / day) * day,
    qty: w.quantity, pickupTime: "10:00", returnTime: "17:00",
  }] : [{
    rmv2ItemId: itemId, start: w.start, end: w.end - (mode === "unbuffered" ? hour : 0), qty: w.quantity,
    endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: mode === "unbuffered" ? 0 : 60,
  }];
  const verification = { ...pipeline.paid.verification, status: "verified", approved: true, documentsApproved: true, archiveReady: true, securityReady: true };
  const original = booking({ verification, physicalReservations: physical(old) });
  const target = booking({ verification, start: Date.UTC(2035, 0, 2), end: Date.UTC(2035, 0, 3), revision: 5, physicalReservations: physical(next) });
  const phase = (name: string) => ({ version: 1, phase: name, operationId: "http-date-proof", sourceRevision: 4, oldWindows: [old], newWindows: [next] });
  const initial = await invoke(ctx, request(original));
  expect(initial.status, await initial.text()).toBe(200);
  ctx.runMutation.mockClear();
  const malformed = new Request("https://manager.example.invalid/dbcinema/booking-sync", {
    method: "POST", headers: { "content-type": "application/json", "x-dbcinema-sync-token": "receipt-fixture" },
    body: JSON.stringify({ booking: target, dateStockTransfer: phase("prepare") }),
  });
  const rejected = await invoke(ctx, malformed);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toEqual({ ok: false, error: "invalid_date_stock_transfer_envelope" });
  expect(ctx.runMutation).not.toHaveBeenCalled();
  const siteRow = () => [...rows.values()].find(r => r.table === "reservations");
  expect(siteRow()).toMatchObject({ site_revision: 4, start_date: "2035-01-01" });

  const prepared = await invoke(ctx, request({ ...target, dateStockTransfer: phase("prepare") }));
  expect(prepared.status, await prepared.clone().text()).toBe(200);
  const receipt = await prepared.json();
  expect(receipt).toMatchObject({ ok: true, version: 1, bookingId: original.id, outcome: "date_transfer_prepared", receivedRevision: 5, appliedRevision: 4,
    dateStockTransferAcknowledgement: { version: 1, state: "prepared", operationId: "http-date-proof", sourceRevision: 4, bookingRevision: 5 } });
  expect(siteRow()).toMatchObject({ site_revision: 4, start_date: "2035-01-01" });
  const committed = await invoke(ctx, request({ ...target, dateStockTransfer: phase("commit") }));
  expect(committed.status, await committed.clone().text()).toBe(200);
  expect(await committed.json()).toMatchObject({ ok: true, version: 1, bookingId: original.id, outcome: "applied", receivedRevision: 5, appliedRevision: 5,
    dateStockTransferAcknowledgement: { ...receipt.dateStockTransferAcknowledgement, state: "committed" } });
  expect(siteRow()).toMatchObject({ site_revision: 5, start_date: "2035-01-02" });
 });
 it('never issues success when real upsert rejects physical evidence',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx}=fixture();const response=await invoke(ctx,request(booking({physicalReservations:[{rmv2ItemId:'missing-master',qty:1,start:1,end:86400001}]})));
  expect(response.status).toBe(500);expect(await response.json()).toMatchObject({ok:false});
 });
});

it('accepts verification only through the secret bridge and applies a new revision without a booking-status transition',async()=>{
 vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx,rows}=fixture();
 const verification={version:1,provider:'didit',status:'processing',checks:{identity:'approved',selfie:'approved',address:'review'},accountId:'account-bound',sessionId:'source-session',updatedAt:1000,securityReady:true,archiveReady:false,requiresDroneLicence:false,droneLicenceStatus:'not_required',approved:false};
 const pending=booking({verification});expect((await invoke(ctx,request(pending,'foreign'))).status).toBe(401);expect(ctx.runMutation).not.toHaveBeenCalled();
 expect(await(await invoke(ctx,request(pending))).json()).toMatchObject({outcome:'applied',appliedRevision:4});
 const approved=booking({revision:5,verification:{...verification,status:'verified',archiveReady:true,approved:true}});
 expect(await(await invoke(ctx,request(approved))).json()).toMatchObject({outcome:'applied',appliedRevision:5});
 expect([...rows.values()].find(r=>r.table==='reservations')).toMatchObject({status:'confirmed',site_verification:{approved:true,sessionId:'source-session'}});
 expect((await invoke(ctx,request(booking({revision:5,verification})))).status).toBe(500);
 expect([...rows.values()].find(r=>r.table==='reservations').site_verification.approved).toBe(true);
});

describe('actual website producer -> authenticated receiver -> native stock inquiry',()=>{
 it('records a paid Didit hold as pending, keeps its exact stock reserved, and never treats it as confirmed',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx,rows}=fixture();
  const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3',qty:1,status:'active',is_marketing_only:false});
  const lookup=async()=>stockForItem(await loadStockSources(ctx),rows.get(itemId),{item_name:'Sony FX3',start_date:'2035-01-01',end_date:'2035-01-01',pickup_time:'10:00',return_time:'11:00'} as any);
  const pending={...pipeline.paid,status:'pending_verification',checkoutPaidAt:1000,verification:{...pipeline.paid.verification,provider:'didit'},rentalRevenue:{version:1,currency:'GBP',complete:true,cashPence:1700,creditPence:300}};
  for(const bad of [{...pending,checkoutPaidAt:null,paymentEvidence:{status:'succeeded',paymentIntentId:'pi_fixture',paidAt:1000}},{...pending,physicalReservations:undefined},{...pending,physicalReservations:[]},{...pending,verification:{...pending.verification,provider:'stripe'}}]){
   expect((await invoke(ctx,request(bad))).status).toBe(500);expect((await lookup()).free_units).toBe(1);
  }
  expect(await(await invoke(ctx,request(pending))).json()).toMatchObject({outcome:'applied',appliedRevision:1});
  const row=()=>[...rows.values()].find(r=>r.table==='reservations');
  expect(row()).toMatchObject({status:'pending_review',booking_status:'pending_verification',order_step:'VERIFIED',net_to_owner_gbp:17,site_rental_revenue:pending.rentalRevenue});
  expect((await lookup()).free_units).toBe(0);
  expect(await(await invoke(ctx,request(pending))).json()).toMatchObject({outcome:'unchanged'});
  const rejected={...pending,revision:2,verification:{...pending.verification,status:'rejected'},physicalReservations:[]};
  expect(await(await invoke(ctx,request(rejected))).json()).toMatchObject({outcome:'applied'});
  expect(row().status).toBe('pending_review');expect((await lookup()).free_units).toBe(1);
  expect(await(await invoke(ctx,request(pending))).json()).toMatchObject({outcome:'stale'});expect((await lookup()).free_units).toBe(1);
 });
 it('maps an override, an index row and an unmapped product without collecting the catalogue', async () => {
  const { ctx, rows, docs, resetDocs } = fixture();
  const overrideItem = await ctx.db.insert('items', { name_canonical: 'Override cam', qty: 2, status: 'active', is_marketing_only: false });
  const indexItem = await ctx.db.insert('items', { name_canonical: 'Index cam', qty: 1, status: 'active', is_marketing_only: false });
  const decoy = await ctx.db.insert('items', { name_canonical: 'Decoy', qty: 1, status: 'active', is_marketing_only: false });
  await ctx.db.insert('listing_resolution_override', { account_slug: 'dbcinema', product_id: 1, components: [{ item_id: overrideItem, qty: 2 }] });
  await ctx.db.insert('hygglo_product_index', { account_slug: 'dbcinema', product_id: 1, item_id: decoy, source: 'manual', evidence_count: 1, created_at: 1, last_seen_at: 1 });
  await ctx.db.insert('hygglo_product_index', { account_slug: 'dbcinema', product_id: 2, item_id: indexItem, source: 'manual', evidence_count: 1, created_at: 1, last_seen_at: 1 });
  await ctx.db.insert('listing_resolution_override', { account_slug: 'dbcinema', product_id: 4, components: [] });
  await ctx.db.insert('hygglo_product_index', { account_slug: 'dbcinema', product_id: 4, item_id: indexItem, source: 'manual', evidence_count: 1, created_at: 1, last_seen_at: 1 });
  for (let n = 0; n < 40; n++) {
    await ctx.db.insert('items', { name_canonical: `Spare ${n}`, qty: 1, status: 'active', is_marketing_only: false });
    await ctx.db.insert('hygglo_product_index', { account_slug: 'dbcinema', product_id: 1000 + n, item_id: decoy, source: 'manual', evidence_count: 1, created_at: 1, last_seen_at: 1 });
    await ctx.db.insert('listing_resolution_override', { account_slug: 'dbcinema', product_id: 2000 + n, components: [{ item_id: decoy, qty: 1 }] });
  }
  const booking = { id: 'mapped-web', revision: 3, status: 'confirmed', start: Date.UTC(2035, 0, 1), end: Date.UTC(2035, 0, 2), subtotal: 80, total: 80, currency: 'GBP', lineItems: [{ title: 'Kit', qty: 1, units: [
    { hyggloProductId: 1, qty: 1 }, { hyggloProductId: 2, qty: 1 }, { hyggloProductId: 3, qty: 1 }, { hyggloProductId: 4, qty: 1 },
  ] }] };
  resetDocs();
  const result = await (upsertSiteBookingsBatch as any)._handler(ctx, { bookings: [booking], reconcile: false });
  expect(result.receipts).toEqual([expect.objectContaining({ bookingId: 'mapped-web', outcome: 'applied', appliedRevision: 3 })]);
  expect(result).toMatchObject({ mapped_units: 2, unmapped_units: 1, marketing_units: 1 });
  const reservation = [...rows.values()].find((row) => row.table === 'reservations');
  expect(reservation.expanded_items.map((item: { item_name_canonical: string }) => item.item_name_canonical).sort()).toEqual(['Index cam', 'Override cam']);
  expect(docs()).toBeLessThanOrEqual(40);
 });
 it('reserves paid stock before verification even without income evidence, ignores stale events and releases returned gear',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const{ctx,rows}=fixture();
  const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3',qty:1,status:'active',is_marketing_only:false});expect(itemId).toBe('items:1');
  const lookup=async()=>stockForItem(await loadStockSources(ctx),rows.get(itemId),{item_name:'Sony FX3',start_date:'2035-01-01',end_date:'2035-01-01',pickup_time:'10:00',return_time:'11:00'} as any);
  expect((await lookup()).free_units).toBe(1);
  expect(await(await invoke(ctx,request(pipeline.unpaid))).json()).toMatchObject({outcome:'ignored',reason:'unpaid'});expect((await lookup()).free_units).toBe(1);
  expect((await invoke(ctx,request(pipeline.paid,'wrong-token'))).status).toBe(401);expect((await lookup()).free_units).toBe(1);
  expect(await(await invoke(ctx,request(pipeline.paid))).json()).toMatchObject({outcome:'applied',appliedRevision:1});
  const row=()=>[...rows.values()].find(r=>r.table==='reservations');expect(row()).toMatchObject({status:'pending_review',site_rental_revenue:{complete:false},net_to_owner_gbp:undefined,gross_paid_gbp:undefined});expect(row().site_item_windows[0]).toMatchObject({item_id:itemId,start:Date.UTC(2035,0,1,10),end:Date.UTC(2035,0,2,18),qty:1});expect((await lookup()).free_units).toBe(0);expect(ctx.scheduler.runAfter.mock.calls.some((call:any[])=>getFunctionName(call[1])==='mv/reply_queue:requestRefresh')).toBe(true);
  expect(await(await invoke(ctx,request(pipeline.paid))).json()).toMatchObject({outcome:'unchanged'});expect((await lookup()).free_units).toBe(0);
  expect(await(await invoke(ctx,request(pipeline.returned))).json()).toMatchObject({outcome:'applied',appliedRevision:2});expect((await lookup()).free_units).toBe(1);
  expect(await(await invoke(ctx,request(pipeline.paid))).json()).toMatchObject({outcome:'stale',appliedRevision:2});expect((await lookup()).free_units).toBe(1);
 });
});

describe('website notification HTTP boundary',()=>{
 const endpoint=http.lookup('/dbcinema/notifications','POST')![0] as any;
 const req=(body:string,token='receipt-fixture')=>new Request('https://manager.example.invalid/dbcinema/notifications',{method:'POST',headers:{'content-type':'application/json','x-dbcinema-sync-token':token},body});
 it('rejects wrong credentials, malformed JSON and oversize events before writes',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const ctx={runMutation:vi.fn()};
  expect((await endpoint._handler(ctx,req('{}','foreign'))).status).toBe(401);
  expect((await endpoint._handler(ctx,req('{'))).status).toBe(400);
  expect((await endpoint._handler(ctx,req('x'.repeat(65537)))).status).toBe(413);
  expect(ctx.runMutation).not.toHaveBeenCalled();
 });
 it('returns the deduplicated receipt from the notification mutation',async()=>{
  vi.stubEnv('DBCINEMA_WEBHOOK_SECRET','receipt-fixture');const event={version:1,eventKey:'fixture-key'};
  const ctx={runMutation:vi.fn(async(ref,args)=>{expect(getFunctionName(ref)).toBe('dbcinema_notifications:receive');expect(args).toEqual({event});return {ok:true,version:1,eventKey:event.eventKey,inserted:false};})};
  expect(await (await endpoint._handler(ctx,req(JSON.stringify(event)))).json()).toEqual({ok:true,version:1,eventKey:'fixture-key',inserted:false});
 });
});
