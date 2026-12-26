import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { safeGetAuthUser: vi.fn(async () => null) } }));
import { computeStripLive, computeWeeklyLive, getGanttWeek, getCalendarStrip, getWeeklyCalendar, getItemAvailabilityForChat, searchCalendarInventory } from "./calendar";
import { getNextRentals } from "./dashboard";
import { getDueReturns } from "./reservations";
import { computeViews } from "./mv/calendar";
import { websiteCalendarPeriods } from "./lib/reservations/itemUnits";
const ms = (day: string) => Date.parse(`${day}T00:00:00Z`);
const window = (id: string, start: string, end: string, clock: string | null, qty = 1) => ({ item_id: id, start: ms(start), end: ms(end), qty, pickupTime: "09:00", returnTime: clock });
const booking = { _id: "web-rental", _creationTime: 1, account_slug: "dbcinema_web", hygglo_order_id: "paid-web-rental", status: "confirmed", order_step: "DELIVERED", start_date: "2026-10-05", end_date: "2026-10-11", pickup_time: "08:00", return_time: "22:00", renter_name: "Client", gross_paid_gbp: 99,
  items: [{item_name: "Entire kit",qty: 1}], hygglo_items:[{name:"Entire kit",product_id:42}],
  site_item_windows: [window("camera", "2026-10-05", "2026-10-06", "12:00", 2), window("lens", "2026-10-05", "2026-10-06", "12:00"), window("camera", "2026-10-09", "2026-10-11", null), window("lens", "2026-10-09", "2026-10-11", "19:00")] };
const inventory = [{_id:"camera",name_canonical:"Sony FX3",kind:"camera",status:"active",qty:1,image_url:"https://images.example/camera.png"},{_id:"lens",name_canonical:"Canon 50mm",kind:"lens",status:"active",qty:1,image_url:"https://images.example/lens.png"}];
function context(rows: any[] = [booking], cache?: any, queryCounts?: Record<string, number>, queryOps?: Record<string, number>, dueReturnCache?: any[]) {
 const tables: Record<string, any[]> = {reservations: rows, items: inventory,
  listing_images:[{account_slug:"dbcinema_web",product_id:42,image_url:"https://images.example/listing-42.png"},{account_slug:"leo",product_id:99,image_url:"https://images.example/unrelated.png"}],
  mv_calendar: cache ? [{key:Array.isArray(cache)?"strip:all":"weekly:all",anchor:"2026-10-05",days:7,payload:cache}] : []};
 if(dueReturnCache)tables.mv_due_returns=[...new Set(["all",...rows.map(row=>row.account_slug)])].map(account=>({account,generatedAt:ms("2026-10-05"),payload:dueReturnCache}));
 return {db:{get: async (id:string) => dueReturnCache ? rows.find(row=>row._id===id)??null : null,query:(table:string)=>{
  if (queryCounts) queryCounts[table] = (queryCounts[table] ?? 0) + 1;
  let result=[...(tables[table]??[])]; let indexed=false; const index:any={}; for(const op of ["eq","gte","lte","lt","gt"]){index[op]=(field:string,value:any)=>{result=result.filter(r=>op==="eq"?r[field]===value:op==="gte"?r[field]>=value:op==="lte"?r[field]<=value:op==="lt"?r[field]<value:r[field]>value);return index;};}
  const q:any={withIndex:(name:string,fn:any)=>{indexed=true;if(queryOps)queryOps[`${table}.index.${name}`]=(queryOps[`${table}.index.${name}`]??0)+1;fn(index);return q;},collect:async()=>{if(!indexed&&queryOps)queryOps[`${table}.unindexedCollect`]=(queryOps[`${table}.unindexedCollect`]??0)+1;return result;},first:async()=>result[0]??null,unique:async()=>result[0]??null,take:async(count:number)=>result.slice(0,count)}; return q;
 }}} as any;
}
beforeEach(()=>{vi.stubEnv("OWNER_AUTH_REQUIRED","false");vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-07T12:00:00Z"));});
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();});
describe("saved website calendar windows",()=>{
 it("groups only identical periods and clocks and keeps explicit nulls",()=>{
  const periods=websiteCalendarPeriods(booking); expect(periods).toHaveLength(3);expect(periods[0].site_item_windows).toHaveLength(2); expect(periods[1].return_time).toBeUndefined();expect(periods.every(p=>p._id===booking._id)).toBe(true);
  expect(websiteCalendarPeriods({...booking,site_item_windows:[]})).toEqual([]); expect(websiteCalendarPeriods({...booking,account_slug:"leo"})).toEqual([{...booking,account_slug:"leo"}]);
 });
 it("shows strip events for the correct equipment, dates and times with no gap occupancy",async()=>{
  const days=await computeStripLive(context(),{accountSlug:"dbcinema_web",startDate:"2026-10-05",days:7});
  expect(days[0].pickups).toHaveLength(1);expect(days[0].pickups[0].items.map(i=>[i.itemId,i.qty])).toEqual([["camera",2],["lens",1]]);
  expect(days[1].returns[0].returnTime).toBe("12:00");expect(days[2].away).toEqual([]);expect(days[3].away).toEqual([]);
  expect(days[4].pickups).toHaveLength(2); expect(days[6].returns.map(r=>r.returnTime)).toEqual([null,"19:00"]);
  expect(days[5].away).toHaveLength(2);expect(days.flatMap(d=>[...d.pickups,...d.returns,...d.away]).every(r=>r.reservationId===booking._id)).toBe(true);
 });
 it("shows weekly equipment quantities by period and omits booking-span gaps",async()=>{
  const result=await computeWeeklyLive(context(),{accountSlug:"dbcinema_web",weekStartDate:"2026-10-05"});
  expect(result.days[0].reservations).toHaveLength(1);expect(result.days[0].reservations[0].items.map(i=>i.qty)).toEqual([2,1]);
  expect(result.days[2].reservations).toEqual([]);expect(result.days[3].reservations).toEqual([]);
  expect(result.days[6].reservations.map(r=>r.returnTime)).toEqual([null,"19:00"]);expect(result.days[6].reservations.flatMap(r=>r.items).map(i=>i.qty)).toEqual([1,1]);
 });
 it("shows a website interim handover in Next Rentals with the calendar's times and partial quantities", async () => {
  vi.setSystemTime(new Date("2026-10-05T07:00:00Z"));
  const row = {
   ...booking, pickup_date: booking.start_date, return_date: booking.end_date,
   pickup_method: "delivery", return_method: "collection",
   expanded_items: [
    { item_id: "camera", item_name_canonical: "Sony FX3", qty: 2 },
    { item_id: "lens", item_name_canonical: "Canon 50mm", qty: 1 },
   ],
  };
  const pending = { ...row, _id: "pending-web-rental", status: "pending_review", booking_status: "pending_verification" };
  const read = (day: "today" | "tomorrow") => (getNextRentals as any)._handler(context([row, pending]), { accountSlug: "dbcinema_web", day });
  const [today, tomorrow, strip] = await Promise.all([
   read("today"), read("tomorrow"), computeStripLive(context([row]), { accountSlug: "dbcinema_web", startDate: "2026-10-05", days: 2 }),
  ]);
  const [pickup] = today.pickups;
  const [returned] = tomorrow.unpairedReturns;
  expect(today.pickups).toHaveLength(1);
  expect(tomorrow.unpairedReturns).toHaveLength(1);
  expect(pickup).toMatchObject({ pickup_date: "2026-10-05", pickup_time: strip[0].pickups[0].pickupTime, pickup_method: "delivery" });
  expect(returned).toMatchObject({ return_date: "2026-10-06", return_time: strip[1].returns[0].returnTime, return_method: "collection" });
  for (const event of [pickup, returned]) {
   expect(event.reservation_id).toBe(row.hygglo_order_id);
   expect(event.item_tiles).toMatchObject([{ name: "Sony FX3", qty: 2 }, { name: "Canon 50mm", qty: 1 }]);
  }
  expect(pickup.event_key).not.toBe(returned.event_key);
 });

 it("keeps independent events from the same booking and excludes unknown return clocks from proximity pairing", async () => {
  vi.setSystemTime(new Date("2026-10-05T07:00:00Z"));
  const day = "2026-10-05";
  const row = {
   ...booking, start_date: day, end_date: day, pickup_method: "collection", return_method: "delivery",
   expanded_items: [
    { item_id: "camera", item_name_canonical: "Sony FX3", qty: 2 },
    { item_id: "lens", item_name_canonical: "Canon 50mm", qty: 1 },
   ],
   site_item_windows: [window("camera", day, day, "10:00", 2), { ...window("lens", day, day, null), pickupTime: "14:00" }],
  };
  const response = await (getNextRentals as any)._handler(context([row]), { accountSlug: null, day: "today" });
  expect(response.pickups).toMatchObject([
   { pickup_time: "09:00", item_tiles: [{ name: "Sony FX3", qty: 2 }], concurrent_returns: [{ return_time: "10:00" }] },
   { pickup_time: "14:00", item_tiles: [{ name: "Canon 50mm", qty: 1 }], concurrent_returns: [] },
  ]);
  expect(response.unpairedReturns).toMatchObject([{ return_time: null, item_tiles: [{ name: "Canon 50mm", qty: 1 }] }]);
  const events = [...response.pickups, ...response.pickups[0].concurrent_returns, ...response.unpairedReturns];
  expect(events.every(event => event.reservation_id === row.hygglo_order_id)).toBe(true);
  expect(new Set(events.map(event => event.event_key)).size).toBe(4);
 });
 it("draws independent Gantt bars with original action IDs and period-specific thumbnails",async()=>{
  const result=await (getGanttWeek as any)._handler(context(),{accountSlug:"dbcinema_web",weekStartIso:"2026-10-05"});
  const camera=result.items.find((i:any)=>i.item_id==="camera");const lens=result.items.find((i:any)=>i.item_id==="lens");
  expect(camera.blocks).toHaveLength(2);expect(camera.blocks.map((b:any)=>b.qty)).toEqual([2,1]);expect(camera.blocks.map((b:any)=>[b.start_date,b.return_date,b.return_time])).toEqual([["2026-10-05","2026-10-06","12:00"],["2026-10-09","2026-10-11",null]]);
  expect(lens.blocks[1].return_time).toBe("19:00");expect(camera.blocks[0].logical_group_id).toBe(lens.blocks[0].logical_group_id);expect(camera.blocks[1].logical_group_id).not.toBe(lens.blocks[1].logical_group_id);
  expect(camera.blocks.every((b:any)=>b.reservation_id===booking._id && b.set_tiles===null)).toBe(true);
 });
 it.each(["unknown", "collection", "delivery"])("keeps a website return method of %s distinct in every calendar view", async returnMethod => {
  const ctx = context([{ ...booking, pickup_method: "delivery", return_method: returnMethod }]);
  const strip = await computeStripLive(ctx, { accountSlug: "dbcinema_web", startDate: "2026-10-05", days: 7 });
  const week = await computeWeeklyLive(ctx, { accountSlug: "dbcinema_web", weekStartDate: "2026-10-05" });
  const gantt = await (getGanttWeek as any)._handler(ctx, { accountSlug: "dbcinema_web", weekStartIso: "2026-10-05" });
  expect(strip[1].returns[0]).toMatchObject({ pickupMethod: "delivery", returnMethod });
  expect(week.days[6].reservations[0]).toMatchObject({ pickupMethod: "delivery", returnMethod });
  const blocks = gantt.items.flatMap((item: any) => item.blocks);
  expect(blocks).toHaveLength(4);
  for (const block of blocks) expect(block).toMatchObject({ pickup_method: "delivery", return_method: returnMethod });
 });
 it("loads Gantt listing images by the product keys present in the requested week",async()=>{
  const rental={...booking,_id:"gantt-image-rental",site_item_windows:undefined};
  const queryOps:Record<string,number>={};
  const result=await (getGanttWeek as any)._handler(context([rental],undefined,undefined,queryOps),{accountSlug:"dbcinema_web",weekStartIso:"2026-10-05"});
  const block=result.items.flatMap((item:any)=>item.blocks).find((row:any)=>row.reservation_id===rental._id);
  expect(block.set_tiles).toEqual([{name:"Entire kit",image_url:"https://images.example/listing-42.png",qty:1}]);
  expect(queryOps["listing_images.index.by_account_product"]).toBe(1);
  expect(queryOps["listing_images.unindexedCollect"]).toBeUndefined();
 });
 it("keeps an away equipment period visible while another item returns",async()=>{
  const mixed={...booking,site_item_windows:[window("camera","2026-10-05","2026-10-07","12:00"),window("lens","2026-10-05","2026-10-09","19:00")]};
  const days=await computeStripLive(context([mixed]),{accountSlug:"dbcinema_web",startDate:"2026-10-05",days:7});
  expect(days[2].returns).toHaveLength(1);expect(days[2].away).toHaveLength(1);expect(days[2].away[0].items[0].itemId).toBe("lens");
 });
 it("reuses compatible period-aware caches",async()=>{
  const cache=[{calendarWindowVersion:4,date:"2026-10-05",pickups:[],returns:[],away:[],holds:[]}];
  expect(await (getCalendarStrip as any)._handler(context([booking],cache),{accountSlug:null,startDate:"2026-10-05",days:7})).toEqual(cache);
  const weekly={calendarWindowVersion:4,days:[]};expect(await (getWeeklyCalendar as any)._handler(context([booking],weekly),{accountSlug:null,weekStartDate:"2026-10-05"})).toEqual(weekly);
 });
 it("chat availability reports the real gap and only upcoming physical periods",async()=>{
  const result=await (getItemAvailabilityForChat as any)._handler(context(),{query:"FX3",horizonDays:5,accountSlug:"leo"});
  expect(result.items).toHaveLength(1);const camera=result.items[0];
  expect(camera.free_today).toBe(true);expect(camera.free_units_today).toBe(1);expect(camera.next_free_date).toBe("2026-10-07");
  expect(camera.upcoming_bookings).toEqual([{renter:"Client",pickup:"2026-10-09 09:00",return:"2026-10-11",qty:1,account:"dbcinema_web"}]);
  const lens=await (getItemAvailabilityForChat as any)._handler(context(),{query:"Canon",horizonDays:5});
  expect(lens.items[0].upcoming_bookings[0].return).toBe("2026-10-11 19:00");
 });
 it("ignores pre-window calendar caches",async()=>{
  const args={accountSlug:null,startDate:"2026-10-05",days:7};
  const strip=await (getCalendarStrip as any)._handler(context([booking],[{date:"2026-10-05",pickups:[],returns:[],away:[],holds:[]}]),args);
  expect(strip[0].pickups).toHaveLength(1);
  const weekly=await (getWeeklyCalendar as any)._handler(context([booking],{days:[]}),{accountSlug:null,weekStartDate:"2026-10-05"});expect(weekly.days).toHaveLength(7);
 });
});

it("preloads listing allocation once and shares the same mapping across refreshed views", async () => {
 const rental={...booking,_id:"leo-rental",account_slug:"leo",site_item_windows:undefined,
   hygglo_items:[{name:"Sony FX3",product_id:42}],items:[{item_name:"Sony FX3",qty:1}]};
 const counts:Record<string,number>={};
 const views=await (computeViews as any)._handler(context([rental],undefined,counts),{
   weekAnchor:"2026-10-05",stripAnchor:"2026-10-07",stripDays:7,slugs:["leo"],
 });
 const byKey=Object.fromEntries(views.map((view:any)=>[view.key,view.payload]));
 expect(counts.hygglo_product_context).toBe(1);
 expect(counts.online_listings).toBe(1);
 expect(counts.hygglo_products).toBe(1);
 expect(byKey["weekly:leo"]).toEqual(await computeWeeklyLive(context([rental]),{
   accountSlug:"leo",weekStartDate:"2026-10-05",
 }));
 expect(byKey["strip:leo"]).toEqual(await computeStripLive(context([rental]),{
   accountSlug:"leo",startDate:"2026-10-07",days:7,
 }));
});


it('keeps paid website verification periods in strip, week, Gantt and chat stock while excluding unrelated pending enquiries',async()=>{
 const pending={...booking,status:'pending_review',order_step:'VERIFIED'};
 const unpaid={...pending,_id:'unpaid-other',account_slug:'leo',hygglo_order_id:'unpaid-other'};
 const ctx=context([pending,unpaid]);
 const strip=await computeStripLive(ctx,{accountSlug:null,startDate:'2026-10-05',days:7});expect(strip[0].pickups).toHaveLength(1);expect(strip[2].away).toEqual([]);
 const week=await computeWeeklyLive(ctx,{accountSlug:null,weekStartDate:'2026-10-05'});expect(week.days[0].reservations).toHaveLength(1);
 const gantt=await (getGanttWeek as any)._handler(ctx,{accountSlug:null,weekStartIso:'2026-10-05'});
 const blocks=gantt.items.flatMap((item:any)=>item.blocks);expect(blocks).toHaveLength(4);expect(blocks.every((b:any)=>b.reservation_id===booking._id && b.order_step==='VERIFIED')).toBe(true);
 vi.setSystemTime(new Date('2026-10-05T10:00:00Z'));
 const stock=await (getItemAvailabilityForChat as any)._handler(ctx,{query:'FX3',horizonDays:7});expect(stock.items[0].free_units_today).toBe(0);
});


it('rejects caches made before paid pending commitments were included',async()=>{
 const pending={...booking,status:'pending_review',order_step:'VERIFIED'};
 const strip=await (getCalendarStrip as any)._handler(context([pending],[{calendarWindowVersion:3,date:'2026-10-05',pickups:[],returns:[],away:[],holds:[]}]),{accountSlug:null,startDate:'2026-10-05',days:7});
 expect(strip[0].pickups).toHaveLength(1);expect(strip[0].calendarWindowVersion).toBe(4);
 const week=await (getWeeklyCalendar as any)._handler(context([pending],{calendarWindowVersion:3,days:[]}),{accountSlug:null,weekStartDate:'2026-10-05'});expect(week.calendarWindowVersion).toBe(4);expect(week.days[0].reservations).toHaveLength(1);
});


it("keeps saved native clocks through the real Gantt query while stock calendars stay conservative",async()=>{
 const native={...booking,_id:"native-rental",account_slug:"leo",hygglo_order_id:"native-order",site_item_windows:undefined,
   items:[{item_name:"Sony FX3",qty:1}],resolved_items:[{item_id:"camera",qty:1}],pickup_time:"09:15",return_time:"17:30"};
 const ctx=context([native]);
 const gantt=await(getGanttWeek as any)._handler(ctx,{weekStartIso:"2026-10-05",accountSlug:"leo"});
 const blocks=gantt.items.flatMap((i:any)=>i.blocks);
 expect(blocks.length).toBeGreaterThan(0);
 expect(blocks[0]).toMatchObject({pickup_time:"09:15",return_time:"17:30",pickup_time_status:"reported",return_time_status:"reported"});
 const week=await computeWeeklyLive(ctx,{accountSlug:"leo",weekStartDate:"2026-10-05"});
 expect(week.days[6].reservations[0].returnTime).toBeNull();
});

it("uses status/date indexes and retains rentals older than the former 120-day overlap scan",async()=>{
 const long={...booking,_id:"long-rental",account_slug:"leo",hygglo_order_id:"long-order",
   site_item_windows:undefined,start_date:"2026-01-01",end_date:"2026-10-10",
   items:[{item_name:"Sony FX3",qty:1}],resolved_items:[{item_id:"camera",qty:1}],
   hygglo_items:[{name:"Sony FX3",product_id:42}]};
 const ops:Record<string,number>={};
 const ctx=context([long],undefined,undefined,ops);
 const weekly=await computeWeeklyLive(ctx,{accountSlug:"leo",weekStartDate:"2026-10-05"});
 expect(weekly.days[0].reservations.map((r:any)=>r.reservationId)).toContain(long._id);

 const strip=await computeStripLive(ctx,{accountSlug:"leo",startDate:"2026-10-05",days:7});
 expect(strip[0].away.some((r:any)=>r.reservationId===long._id)).toBe(true);

 const gantt=await (getGanttWeek as any)._handler(ctx,{weekStartIso:"2026-10-05",accountSlug:"leo"});
 expect(gantt.items.flatMap((item:any)=>item.blocks).some((b:any)=>b.reservation_id===long._id)).toBe(true);

 const search=await (searchCalendarInventory as any)._handler(ctx,{
   query:"Sony FX3",weekStartIso:"2026-10-05",accountSlug:"leo",
 });
 expect(search.reservationIds).toContain(long._id);
 vi.setSystemTime(new Date("2026-10-05T10:00:00Z"));
 const chat=await (getItemAvailabilityForChat as any)._handler(context([long]),{
   query:"Sony FX3",horizonDays:7,accountSlug:"leo",
 });
 expect(chat.items[0].upcoming_bookings.some((b:any)=>b.return==="2026-10-10")).toBe(true);

 const views=await (computeViews as any)._handler(context([long],undefined,undefined,ops),{
   weekAnchor:"2026-10-05",stripAnchor:"2026-10-05",stripDays:7,slugs:["leo"],
 });
 const byKey=Object.fromEntries(views.map((view:any)=>[view.key,view.payload]));
 expect(byKey["weekly:leo"]).toEqual(await computeWeeklyLive(context([long]),{
   accountSlug:"leo",weekStartDate:"2026-10-05",
 }));
 expect(byKey["weekly:leo"].days[0].reservations.map((r:any)=>r.reservationId)).toContain(long._id);
 expect(ops["reservations.index.by_status_end_date"]).toBeGreaterThan(0);
 expect(ops["reservations.index.by_account_status_end_date"]).toBeGreaterThan(0);
 expect(ops["reservations.unindexedCollect"]).toBeUndefined();
});

const day = "2026-10-05";
const dueBooking = {
  _id: "web-final", hygglo_order_id: "web-order", _creationTime: 1, account_slug: "dbcinema_web",
  status: "confirmed", booking_status: "active", order_step: "DELIVERED", renter_name: "Web renter",
  items: [{ item_name: "Camera bundle", qty: 1 }],
  start_date: day, end_date: day, pickup_time: "09:00", return_time: "12:00",
  site_item_windows: [
    { item_id: "camera", start: ms(day), end: ms(day), qty: 2, pickupTime: "09:00", returnTime: "12:00" },
    { item_id: "lens", start: ms(day), end: ms(day), qty: 1, pickupTime: "09:00", returnTime: "21:00" },
  ],
};
type FixtureBooking = Omit<typeof dueBooking, "site_item_windows"> & {
  site_item_windows?: Array<Omit<(typeof dueBooking.site_item_windows)[number], "returnTime"> & { returnTime: string | null }>;
};
type DueCard = { reservationId: string; endDate: string; returnTime: string | null; itemNames: string[] };
type DueReturns = { _handler: (ctx: unknown, args: { accountSlug: string | null; _bypassMv?: boolean }) => Promise<DueCard[]> };
const dueReturns = getDueReturns as unknown as DueReturns;
const dueRow = { reservationId: dueBooking._id, endDate: day, returnTime: "21:00", itemNames: ["Sony FX3 ×2", "Canon 50mm"] };
const cachedEarly = [{ ...dueRow, returnTime: "12:00" }];

function read(row: FixtureBooking, accountSlug: string | null, cached?: DueCard[]) {
  return dueReturns._handler(context([row], undefined, undefined, undefined, cached), { accountSlug, _bypassMv: cached === undefined });
}

describe("Return Hub Website final equipment handover", () => {
  function now(utcTime: string) {
    vi.setSystemTime(new Date(`${day}T${utcTime}Z`));
  }

  it.each([dueBooking.account_slug, null])("waits for the final period on live and cached account %s", async (account) => {
    now("12:00:00"); // 13:00 in London, after the interim return
    expect(await read(dueBooking, account)).toEqual([]);
    expect(await read(dueBooking, account, cachedEarly)).toEqual([]);
    now("20:00:00"); // 21:00 in London, exactly at the final return
    expect(await read(dueBooking, account)).toMatchObject([dueRow]);
    expect(await read(dueBooking, account, cachedEarly)).toMatchObject([dueRow]);
    expect(await read(dueBooking, account, [])).toMatchObject([dueRow]);
  });

  it("keeps an unknown final clock separate from a known same-day period", async () => {
    const row = { ...dueBooking, site_item_windows: [dueBooking.site_item_windows[0], { ...dueBooking.site_item_windows[1], returnTime: null }] };
    now("20:00:00");
    expect(await read(row, dueBooking.account_slug)).toEqual([]);
    expect(await read(row, dueBooking.account_slug, cachedEarly)).toEqual([]);
    now("22:59:00"); // 23:59 London with no recorded final clock
    expect(await read(row, dueBooking.account_slug, [])).toMatchObject([{ ...dueRow, returnTime: null }]);
  });

  it("retains the saved return on older Website and Hygglo rows", async () => {
    now("12:00:00");
    for (const account_slug of [dueBooking.account_slug, "leo"]) {
      const row = { ...dueBooking, account_slug, site_item_windows: undefined };
      expect(await read(row, account_slug)).toMatchObject([{ reservationId: dueBooking._id, endDate: day, returnTime: "12:00" }]);
      expect(await read(row, account_slug, cachedEarly)).toMatchObject([{ reservationId: dueBooking._id, endDate: day, returnTime: "12:00" }]);
    }
  });
});

describe("website mirror item photos (cross-backend truth fix)",()=>{
 const photo=(name:string)=>`https://pub.example.invalid/${name}.jpg`;
 const three=[{_id:"fx3",name_canonical:"Sony FX3",kind:"camera",status:"active",qty:3,image_url:photo("fx3")},{_id:"gm2470",name_canonical:"Sony GM 24-70mm f2.8",kind:"lens",status:"active",qty:2,image_url:photo("gm2470")},{_id:"ninja",name_canonical:"Atomos Ninja V",kind:"monitor",status:"active",qty:1,image_url:photo("ninja")}];
 const w=(id:string)=>({item_id:id,start:ms("2026-10-05"),end:ms("2026-10-06"),qty:1,pickupTime:"09:00",returnTime:"18:00"});
 // Reproduces the live row: legacy name-keyed hints whose FIRST photo used to label every tile,
 // and hygglo_items stored under the dbcinema_web account so product lookups miss.
 const rental=(extra:any={})=>({_id:"web-3",_creationTime:1,account_slug:"dbcinema_web",hygglo_order_id:"web-3",status:"confirmed",order_step:"BOOKED_AFTER_VERIFIED",start_date:"2026-10-05",end_date:"2026-10-06",pickup_time:"09:00",return_time:"18:00",renter_name:"Client",
  items:three.map(i=>({item_name:i.name_canonical,qty:1})),hygglo_items:[{product_id:973616,name:"Sony FX3",qty:1,image_url:photo("listing-973616")}],
  image_hints:[{item_name:"Sony FX3",item_name_normalised:"sonyfx3",image_url:photo("listing-973616"),source:"manual_override",captured_at:1}],
  site_item_windows:three.map(i=>w(i._id)),...extra});
 const ctxFor=(rows:any[],items:any[])=>({db:{get:async()=>null,query:(table:string)=>{
  let result=[...(({reservations:rows,items} as Record<string,any[]>)[table]??[])];const index:any={};
  for(const op of ["eq","gte","lte","lt","gt"])index[op]=(field:string,value:any)=>{result=result.filter(r=>op==="eq"?r[field]===value:op==="gte"?r[field]>=value:op==="lte"?r[field]<=value:op==="lt"?r[field]<value:r[field]>value);return index;};
  const q:any={withIndex:(_:string,fn:any)=>{fn?.(index);return q;},collect:async()=>result,first:async()=>result[0]??null,unique:async()=>result[0]??null,take:async(n:number)=>result.slice(0,n)};return q;
 }}} as any);
 async function views(rows:any[],items:any[]){
  const ctx=ctxFor(rows,items);
  const strip=await computeStripLive(ctx,{accountSlug:"dbcinema_web",startDate:"2026-10-05",days:7});
  const week=await computeWeeklyLive(ctx,{accountSlug:"dbcinema_web",weekStartDate:"2026-10-05"});
  const gantt=await (getGanttWeek as any)._handler(ctx,{accountSlug:"dbcinema_web",weekStartIso:"2026-10-05"});
  const stripImages=Object.fromEntries(strip[0].pickups[0].items.map((i:any)=>[i.itemId,i.imageUrl]));
  const weekImages=Object.fromEntries(week.days[0].reservations[0].items.map((i:any)=>[i.name,i.imageUrl]));
  const ganttImages=Object.fromEntries(gantt.items.map((i:any)=>[i.item_id,i.blocks[0]?.image_url]));
  return {stripImages,weekImages,ganttImages};
 }
 it("renders 3 distinct item photos for a 3-item website booking in strip, weekly and gantt",async()=>{
  const {stripImages,weekImages,ganttImages}=await views([rental()],three);
  const expected={fx3:photo("fx3"),gm2470:photo("gm2470"),ninja:photo("ninja")};
  expect(stripImages).toEqual(expected);
  expect(ganttImages).toEqual(expected);
  expect(new Set(Object.values(weekImages)).size).toBe(3);
  expect(Object.values(weekImages)).toEqual(expect.arrayContaining(Object.values(expected)));
 });
 it("prefers an item-keyed website line photo and never borrows another item's photo",async()=>{
  const shared=[{...three[0],image_url:photo("kit-shot")},{...three[1],image_url:photo("kit-shot")},three[2]];
  const hints=[{item_name:"Atomos Ninja V",item_name_normalised:"atomosninjav",image_url:photo("ninja-listing"),source:"manual_override",captured_at:1,item_id:"ninja"}];
  const {stripImages,ganttImages}=await views([rental({image_hints:hints})],shared);
  // A kit shot shared by two catalogue items labels neither; the hint labels only its own item.
  expect(stripImages).toEqual({fx3:null,gm2470:null,ninja:photo("ninja-listing")});
  expect(ganttImages).toEqual({fx3:null,gm2470:null,ninja:photo("ninja-listing")});
 });
});
