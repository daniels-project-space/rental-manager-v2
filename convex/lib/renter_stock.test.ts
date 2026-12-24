import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { evaluateStockWindow, reservationOverlapsStockDateWindow, stockForItem, stockWindowPeak, validIsoDate, type Occupancy } from "./renter_stock";

const request = { item_name: "Sony FX3", start_date: "2026-10-02", end_date: "2026-10-04" };
const evaluate = (overrides: Partial<Parameters<typeof evaluateStockWindow>[0]> = {}) => evaluateStockWindow({ request, owned: true, total: 4, repair: 0, occupancy: [], blackouts: [], vacations: [], ...overrides });
const hire = (qty: number, renter_name = "A") => ({ start: "2026-10-02T00:00", end: "2026-10-05T00:00", qty, renter_name });

describe("renter stock verdicts", () => {
  it("never rents marketing or inactive stock even with no competing bookings", () => {
    expect(evaluate({ owned: false }).available).toBe(false);
    expect(evaluate({ owned: false }).reason).toBe("not_rentable");
  });
  it("allows remaining units when another rental overlaps", () => {
    expect(evaluate({ occupancy: [hire(1)] }).free_units).toBe(3);
    expect(evaluate({ occupancy: [hire(1)] }).available).toBe(true);
  });
  it("checks the quantity the renter requests rather than any free unit", () => {
    expect(evaluate({ occupancy: [hire(3)], request: { ...request, quantity: 2 } }).available).toBe(false);
  });
  it("deducts multi-unit bookings and independent renters", () => {
    expect(evaluate({ occupancy: [hire(2), hire(1, "B")] }).free_units).toBe(1);
  });
  it("counts a proven matching-basket extension once", () => {
    expect(evaluate({ occupancy: [{ ...hire(2), extension_key: "same-basket" }, { ...hire(2), extension_key: "same-basket" }] }).free_units).toBe(2);
  });
  it("does not merge occupancy by renter name alone", () => {
    expect(evaluate({ occupancy: [hire(1), hire(2)] }).free_units).toBe(1);
  });
  it("does not total rentals that do not overlap each other", () => {
    const occupancy = [{ ...hire(3), end: "2026-10-03T00:00" }, { ...hire(3, "B"), start: "2026-10-03T00:00" }];
    expect(evaluate({ occupancy }).free_units).toBe(1);
  });
  it("checks every day including a later conflict", () => {
    expect(evaluate({ occupancy: [{ ...hire(4), start: "2026-10-04T00:00" }] }).available).toBe(false);
  });
  it("deducts repairs", () => {
    expect(evaluate({ repair: 3, occupancy: [hire(1)] }).available).toBe(false);
  });
  it("honors item blackouts and global vacations", () => {
    expect(evaluate({ blackouts: [{ start_date: "2026-10-03", end_date: "2026-10-03" }] }).reason).toBe("owner_blocked");
    expect(evaluate({ vacations: [{ start_date: "2026-10-04", end_date: "2026-10-06" }] }).reason).toBe("owner_away");
  });
  it("allows a same-day handover only after the actual buffered return", () => {
    const occupancy = [{ ...hire(1), end: "2026-10-02T12:00" }];
    expect(evaluate({ total: 1, occupancy, request: { ...request, pickup_time: "11:59" } }).available).toBe(false);
    expect(evaluate({ total: 1, occupancy, request: { ...request, pickup_time: "12:00" } }).available).toBe(true);
  });
  it("does not count a booking outside the requested window", () => {
    expect(evaluate({ occupancy: [{ ...hire(4), start: "2026-10-05T00:00", end: "2026-10-06T00:00" }] }).available).toBe(true);
  });
  it.each(["2026-02-30", "2026-13-01", "tomorrow", "2026-10-2"])("rejects invalid date %s rather than claiming free", (date) => {
    expect(validIsoDate(date)).toBe(false);
    expect(evaluate({ request: { ...request, start_date: date } }).available).toBeNull();
  });
  it("rejects reversed, excessively long and invalid-time windows", () => {
    expect(evaluate({ request: { ...request, end_date: "2026-10-01" } }).available).toBeNull();
    expect(evaluate({ request: { ...request, end_date: "2028-01-01" } }).available).toBeNull();
    expect(evaluate({ request: { ...request, pickup_time: "25:00" } }).available).toBeNull();
  });
  it("never implies available when requested stock quantity is invalid", () => {
    expect(evaluate({ request: { ...request, quantity: 0 } }).available).toBeNull();
    expect(evaluate({ request: { ...request, quantity: 1.5 } }).available).toBeNull();
  });
  it("has no arbitrary calendar horizon that can hide later bookings", () => {
    expect(evaluate({ request: { ...request, end_date: "2027-01-01" }, occupancy: [{ ...hire(4), start: "2026-12-01T00:00", end: "2026-12-02T00:00" }] }).available).toBe(false);
  });
  it("reports no competing renter identity in the tool result", () => {
    expect(JSON.stringify(evaluate({ occupancy: [hire(1, "Private customer")] }))).not.toContain("Private customer");
  });
  it("does not merge unnamed renters", () => {
    expect(stockWindowPeak([{ ...hire(1), renter_name: undefined }, { ...hire(1), renter_name: undefined }], "2026-10-02T00:00", "2026-10-03T00:00")).toBe(2);
  });
});

describe("stock-window sweep equivalence", () => {
  const referencePeak = (occupancy: Occupancy[], start: string, end: string) => {
    const instants = new Set([start, ...occupancy.map((row) => row.start).filter((at) => at >= start && at < end)]);
    let peak = 0;
    for (const at of instants) {
      const extensions = new Map<string, number>();
      let independent = 0;
      for (const row of occupancy.filter((candidate) => candidate.start <= at && candidate.end > at)) {
        if (!row.extension_key) independent += row.qty;
        else extensions.set(row.extension_key, Math.max(extensions.get(row.extension_key) ?? 0, row.qty));
      }
      peak = Math.max(peak, independent + [...extensions.values()].reduce((sum, qty) => sum + qty, 0));
    }
    return peak;
  };

  it("matches the prior half-open peak calculation across randomized overlapping and extended rentals", () => {
    let seed = 17;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const instant = (hours: number) => new Date(Date.parse("2026-10-01T00:00:00Z") + hours * 3600000).toISOString().slice(0, 16);
    for (let sample = 0; sample < 250; sample++) {
      const rows: Occupancy[] = Array.from({ length: 1 + random(24) }, (_, index) => {
        const startHour = random(144) - 48;
        return {
          start: instant(startHour),
          end: instant(startHour + 1 + random(48)),
          qty: 1 + random(8),
          ...(random(4) === 0 ? {} : { extension_key: `basket-${random(4)}` }),
          order_id: `order-${sample}-${index}`,
        };
      });
      const startHour = random(96) - 24;
      const start = instant(startHour);
      const end = instant(startHour + 1 + random(96));
      expect(stockWindowPeak(rows, start, end)).toBe(referencePeak(rows, start, end));
    }
  });

  it("treats a return and a new pickup at the same instant as non-overlapping", () => {
    const adjacent: Occupancy[] = [
      { start: "2026-10-02T00:00", end: "2026-10-03T00:00", qty: 2 },
      { start: "2026-10-03T00:00", end: "2026-10-04T00:00", qty: 3 },
    ];
    expect(stockWindowPeak(adjacent, "2026-10-02T00:00", "2026-10-04T00:00")).toBe(3);
  });

  it("preserves verdicts while skipping per-day detail for summary-only callers", () => {
    const cases = [
      { occupancy: [hire(2)], request: { ...request, quantity: 2 } },
      { occupancy: [hire(3), { ...hire(1), start: "2026-10-03T10:00", end: "2026-10-03T11:00" }] },
      { blackouts: [{ start_date: "2026-10-03", end_date: "2026-10-03" }] },
      { vacations: [{ start_date: "2026-10-04", end_date: "2026-10-06" }] },
      { owned: false, repair: 1, occupancy: [hire(1)] },
    ];
    for (const overrides of cases) {
      const args = { request, owned: true, total: 4, repair: 0, occupancy: [], blackouts: [], vacations: [], ...overrides };
      const detailed = evaluateStockWindow(args);
      const summary = evaluateStockWindow(args, false);
      expect(summary.available).toBe(detailed.available);
      expect(summary.reason).toBe(detailed.reason);
      expect(summary.free_units).toBe(detailed.free_units);
      expect(summary.total_units).toBe(detailed.total_units);
      expect(summary.per_day).toEqual([]);
    }
  });
});

describe("shared kit stock across separate reservations", () => {
  const pool = {_id:"b",name_canonical:"NP-F570 batteries",kind:"power",unit_kind:"unit",track_independent_stock:true,status:"active",qty:12};
  const camera = (id:string) => ({_id:id,name_canonical:id,kind:"camera",supplied_stock:[{item_id:"b",qty:5,source:"kit"}]});
  const items = [camera("pro"),camera("ff"),pool];
  const reservation = (order:string,product:number,extra={}) => ({hygglo_order_id:order,account_slug:"leo",renter_name:"Same Renter",status:"confirmed",start_date:"2026-10-20",end_date:"2026-10-21",hygglo_items:[{product_id:product}],...extra});
  const check = (reservations:any[]) => stockForItem({items,reservations,productIndex:new Map(),overrides:new Map([["leo#1",[{item_id:"pro",qty:1}]],["leo#2",[{item_id:"ff",qty:1}]]]),claims:[],blackouts:[],vacations:[]} as any,pool as any,{item_name:pool.name_canonical,start_date:"2026-10-20",end_date:"2026-10-21",quantity:3});
  it("counts five batteries in each different kit for the same renter",()=>{
    const result=check([reservation("pro-order",1),reservation("ff-order",2)]);
    expect(result.free_units).toBe(2);
    expect(result.available).toBe(false);
    expect(result.per_day.map(d=>d.booked)).toEqual([10,10]);
  });
  it("preserves matching kit extensions with normalized names",()=>{
    expect(check([reservation("original",1),reservation("extension",1,{renter_name:" SAME   RENTER "})]).free_units).toBe(7);
  });
  it("counts different renter IDs separately even when names match",()=>{
    expect(check([reservation("a",1,{renter_id:"person-a"}),reservation("b",1,{renter_id:"person-b"})]).free_units).toBe(2);
  });
  it("does not merge unknown renters or changed basket quantities",()=>{
    expect(check([reservation("a",1,{renter_name:"Unknown"}),reservation("b",1,{renter_name:"Unknown"})]).free_units).toBe(2);
    expect(check([reservation("a",1),reservation("b",1,{hygglo_items:[{product_id:1,qty:2}]})]).free_units).toBe(0);
  });
});

describe("renter-safe dated unavailability reasons", () => {
  const item = { _id: "camera", name_canonical: "Sony FX3", kind: "camera_body", status: "active", is_marketing_only: false, qty: 2 };
  const requested = { ...request, item_name: item.name_canonical, quantity: 2 };
  const source = (extra: Record<string, unknown> = {}) => ({
    items: [item], reservations: [], productIndex: new Map(), overrides: new Map(), claims: [], blackouts: [], vacations: [], ...extra,
  });
  const check = (extra: Record<string, unknown> = {}, selected = item) => stockForItem(
    source(extra) as unknown as Parameters<typeof stockForItem>[0],
    selected as unknown as Parameters<typeof stockForItem>[1],
    requested,
  );

  it("reports an existing rental only when the shared stock ledger proves the dated conflict", () => {
    const result = check({
      reservations: [{
        hygglo_order_id: "booking-1", account_slug: "leo", status: "confirmed",
        start_date: request.start_date, end_date: request.end_date,
        resolved_items: [{ item_id: item._id, qty: 2 }],
      }],
    });
    expect(result).toMatchObject({ available: false, reason: "insufficient_units" });
    expect(result.renter_safe_availability_note).toBe("Some units are already booked during part of the requested period.");
  });

  it("reports repair only from a stock-holding repair claim and keeps the claim private", () => {
    const result = check({
      claims: [{ stage: "in_for_repair", status: "open", repair_item_ids: [item._id], description: "PRIVATE CASE NOTES" }],
    }, { ...item, qty: 1 });
    expect(result).toMatchObject({ available: false, reason: "insufficient_units" });
    expect(result.renter_safe_availability_note).toBe("Some units are away for repair during part of the requested period.");
    expect(JSON.stringify(result)).not.toContain("PRIVATE CASE NOTES");
  });

  it("does not claim a reason for marketing-only inventory or an owner blackout", () => {
    const marketing = check({ items: [{ ...item, is_marketing_only: true }] }, { ...item, is_marketing_only: true });
    const blackout = check({ blackouts: [{ item_id: item._id, start_date: request.start_date, end_date: request.end_date, reason: "PRIVATE BLOCK" }] });
    expect(marketing.renter_safe_availability_note).toBeUndefined();
    expect(blackout.renter_safe_availability_note).toBeUndefined();
  });
});

describe("owner-confirmed minimum stock",()=>{
 const minimum={_id:"b",name_canonical:"Sony NP-FZ100 batteries",kind:"accessory",unit_kind:"unit",track_independent_stock:true,status:"active",qty:12,
  quantity_basis:{basis:"owner_lower_bound",source:"owner",note:"at least 12",recorded_at:1}};
 const sources={items:[minimum],reservations:[],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[]};
 const check=(item:any,quantity:number,extra={})=>stockForItem({...sources,...extra} as any,item,{item_name:item.name_canonical,start_date:"2026-10-20",end_date:"2026-10-21",quantity});
 it("confirms stock within the minimum and treats a greater need as unknown",()=>{
  expect(check(minimum,12).available).toBe(true);
  expect(check(minimum,15)).toMatchObject({available:null,reason:"stock_above_confirmed_minimum",free_units:12});
  expect(check({...minimum,quantity_basis:{...minimum.quantity_basis,basis:"owner_exact"}},15).available).toBe(false);
 });
 it("retains definite closures and inactive equipment",()=>{
  expect(check({...minimum,status:"inactive"},15)).toMatchObject({available:false,reason:"not_rentable"});
  expect(check(minimum,15,{vacations:[{start_date:"2026-10-20",end_date:"2026-10-21"}]})).toMatchObject({available:false,reason:"owner_away"});
 });
});

describe("website physical allocation dates in real quoting",()=>{
 it("quotes the gap as free and each separate extension as three bodies",()=>{
  const item={_id:"camera",name_canonical:"FX3",status:"active",qty:3};
  const day=(n:number)=>Date.UTC(2035,0,n);
  const sources={items:[item],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[],reservations:[{account_slug:"dbcinema_web",hygglo_order_id:"web",status:"confirmed",start_date:"2035-01-01",end_date:"2035-01-05",site_item_windows:[{item_id:"camera",qty:3,start:day(1),end:day(2)},{item_id:"camera",qty:3,start:day(4),end:day(5)}]}]};
  const quote=(date:string)=>stockForItem(sources as any,item as any,{item_name:"FX3",start_date:date,end_date:date,pickup_time:"01:00"});
  expect(quote("2035-01-01").free_units).toBe(0);expect(quote("2035-01-03").free_units).toBe(3);expect(quote("2035-01-04").free_units).toBe(0);
  expect(stockForItem(sources as any,item as any,{item_name:"FX3",start_date:"2035-01-01",end_date:"2035-01-05",thread_id:"web",account_slug:"dbcinema_web"}).free_units).toBe(3);
 });
});


describe("saved website clocks in actual quoting",()=>{
 const item={_id:"camera",name_canonical:"FX3",status:"active",qty:1};
 const window={item_id:"camera",qty:1,start:Date.UTC(2035,0,1),end:Date.UTC(2035,0,2),pickupTime:"09:00",returnTime:"12:00"};
 const quote=(saved:any,start_date:string,pickup_time:string,return_time?:string)=>{
  const reservation={account_slug:"dbcinema_web",hygglo_order_id:"web",status:"confirmed",start_date:"2035-01-01",end_date:"2035-01-02",pickup_time:"06:00",return_time:"22:00",site_item_windows:[saved]};
  const sources={items:[item],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[],reservations:[reservation]};
  return stockForItem(sources as any,item as any,{item_name:"FX3",start_date,end_date:start_date,pickup_time,return_time});
 };
 it("allows the next handover only after the saved confirmed return plus one hour",()=>{
  expect(quote(window,"2035-01-02","12:59").available).toBe(false);
  expect(quote(window,"2035-01-02","13:00").available).toBe(true);
 });
 it("uses the saved pickup instead of an unrelated booking clock",()=>{
  expect(quote(window,"2035-01-01","07:00","08:59").available).toBe(true);
  expect(quote(window,"2035-01-01","08:00","09:01").available).toBe(false);
 });
 it("keeps an explicitly undefined return unavailable for its whole return day",()=>{
  expect(quote({...window,returnTime:null},"2035-01-02","23:59").available).toBe(false);
  expect(quote({...window,returnTime:null},"2035-01-03","00:59").available).toBe(false);
  expect(quote({...window,returnTime:null},"2035-01-03","01:00").available).toBe(true);
 });
 it("inherits booking clocks only for older windows without those fields",()=>{
  const {pickupTime,returnTime,...legacy}=window;
  expect(quote(legacy,"2035-01-02","13:00").available).toBe(false);
  expect(quote(legacy,"2035-01-02","23:00").available).toBe(true);
 });
 it("releases after one elapsed hour when a late return crosses midnight",()=>{
  expect(quote({...window,returnTime:"23:30"},"2035-01-03","00:29").available).toBe(false);
  expect(quote({...window,returnTime:"23:30"},"2035-01-03","00:30").available).toBe(true);
 });
});

describe("booked-period availability and separate custody",()=>{
 beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));});
 afterEach(()=>vi.useRealTimers());
 const item={_id:"camera",name_canonical:"FX3",status:"active",qty:3};
 const hire={account_slug:"leo",hygglo_order_id:"out",status:"confirmed",order_step:"DELIVERED",start_date:"2026-08-01",end_date:"2026-08-02",return_time:"12:00",resolved_items:[{item_id:"camera",qty:2}]};
 const quote=(reservation:any,extra={})=>stockForItem({items:[item],reservations:[reservation],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[]} as any,item as any,{item_name:"FX3",start_date:"2027-01-01",end_date:"2027-01-02",quantity:2,...extra});
 it("restores forecast availability after the agreed period without recording a return",()=>{
  const saved=JSON.stringify(hire);
  const result=quote(hire);
  expect(result.available).toBe(true);expect(result.free_units).toBe(3);
  expect(result.per_day.map(d=>d.booked)).toEqual([0,0]);
  expect(JSON.stringify(hire)).toBe(saved);
  expect(quote({...hire,status:"ongoing"}).free_units).toBe(3);
  expect(quote(hire,{start_date:"2026-08-01",end_date:"2026-08-02"}).free_units).toBe(1);
  expect(quote({...hire,order_step:"RETURNED"},{start_date:"2026-08-01",end_date:"2026-08-02"}).free_units).toBe(1);
 });
 it("releases recorded returns and excludes obsolete copies",()=>{
  expect(quote({...hire,order_step:"REVIEWED"},{start_date:"2026-08-01",end_date:"2026-08-02"}).free_units).toBe(3);
  expect(quote({...hire,is_obsolete:true}).free_units).toBe(3);
 });
 it("preserves planned future handovers and request identity",()=>{
  expect(quote({...hire,start_date:"2026-10-20",end_date:"2026-10-21"}).free_units).toBe(3);
  expect(quote(hire,{thread_id:"out"}).free_units).toBe(3);
  expect(quote(hire,{end_date:"tomorrow"}).available).toBeNull();
 });
 it("keeps independent website allocation dates without forecast extensions",()=>{
  const reservation={...hire,account_slug:"dbcinema_web",site_item_windows:[
   {item_id:"camera",qty:2,start:Date.UTC(2026,7,1),end:Date.UTC(2026,7,2),returnTime:"12:00"},
   {item_id:"camera",qty:2,start:Date.UTC(2026,7,3),end:Date.UTC(2026,7,4),returnTime:"12:00"},
  ]};
  const saved=JSON.stringify(reservation);const result=quote(reservation);
  expect(result.free_units).toBe(3);expect(result.per_day.map(d=>d.booked)).toEqual([0,0]);
  expect(JSON.stringify(reservation)).toBe(saved);
 });
});

describe("reservation stock-window candidate filtering", () => {
  const window = { start_date: "2026-10-21", end_date: "2026-10-22" };
  const booking = (overrides: Record<string, unknown> = {}) => ({
    start_date: "2026-10-20",
    end_date: "2026-10-21",
    ...overrides,
  }) as any;

  it("keeps rentals overlapping either requested day", () => {
    expect(reservationOverlapsStockDateWindow(booking(), window)).toBe(true);
    expect(reservationOverlapsStockDateWindow(booking({ start_date: "2026-10-22", end_date: "2026-10-22" }), window)).toBe(true);
  });

  it("keeps the prior-day return for the one-hour turnaround buffer", () => {
    expect(reservationOverlapsStockDateWindow(booking({ start_date: "2026-10-19", end_date: "2026-10-20" }), window)).toBe(true);
    expect(reservationOverlapsStockDateWindow(booking({ start_date: "2026-10-18", end_date: "2026-10-19" }), window)).toBe(false);
  });

  it("excludes rentals that start after the requested window", () => {
    expect(reservationOverlapsStockDateWindow(booking({ start_date: "2026-10-23", end_date: "2026-10-24" }), window)).toBe(false);
  });

  it("keeps website rows because their timestamp item windows own occupancy", () => {
    expect(reservationOverlapsStockDateWindow(booking({ account_slug: "dbcinema_web", site_item_windows: [] }), window)).toBe(true);
  });
});

describe("marked website occupied endpoints",()=>{
 const item={_id:"camera",name_canonical:"FX3",status:"active",qty:1};
 const quote=(pickup_time:string)=>stockForItem({items:[item],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[],reservations:[{account_slug:"dbcinema_web",hygglo_order_id:"web",status:"confirmed",start_date:"2026-10-09",end_date:"2026-10-09",site_item_windows:[{item_id:"camera",qty:1,start:Date.UTC(2026,9,9,8),end:Date.UTC(2026,9,9,12),endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60,pickupTime:"09:00",returnTime:"12:00"}]}]} as any,item as any,{item_name:"FX3",start_date:"2026-10-09",end_date:"2026-10-09",pickup_time});
 it("blocks until13:00 for a12:00 return without adding a second hour",()=>{expect(quote("12:59").available).toBe(false);expect(quote("13:00").available).toBe(true);});
});

describe("website temporary holds in the same physical stock pool",()=>{
 it("counts two held batteries, releases on expiry, and excludes those holds from the website export",async()=>{
  const {sharedStockSnapshot}=await import("./storefront_stock");
  const item={_id:"battery",name_canonical:"V-mount 95Wh",kind:"power",status:"active",qty:2,is_marketing_only:false} as any;
  const start=Date.parse("2026-10-02T10:00:00Z"),end=Date.parse("2026-10-04T17:00:00Z");
  const sources:any={items:[item],reservations:[],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[],checkoutHolds:[{bookingId:"pending",item_id:"battery",start,end,endExclusive:true,bufferMinutes:60,qty:2,expiresAt:Date.now()+60000}]};
  expect(stockForItem(sources,item,{...request,item_name:item.name_canonical}).available).toBe(false);
  expect(sharedStockSnapshot(sources,Date.now()).units[0].windows).toHaveLength(0);
  sources.checkoutHolds[0].expiresAt=Date.now()-1;expect(stockForItem(sources,item,{...request,item_name:item.name_canonical}).available).toBe(true);
 });
});

describe('query-local physical occupancy reuse',()=>{
 const item:any={_id:'camera',name_canonical:'Sony FX3',kind:'camera',qty:3,status:'active',is_marketing_only:false};
 const booking=(id:string,qty=1)=>({_id:id,hygglo_order_id:id,account_slug:'fixture',status:'confirmed',start_date:'2026-10-02',end_date:'2026-10-04',resolved_items:[{item_id:'camera',qty}]});
 const source=()=>({items:[item],reservations:[booking('one'),booking('two')],productIndex:new Map(),overrides:new Map(),claims:[],blackouts:[],vacations:[],occupancyCache:{byItem:new Map()}} as any);
 it('matches uncached stock for different requester exclusions and date windows while reusing one physical timeline',()=>{
  const sources=source();
  for(const thread_id of [undefined,'one','two','outside'])for(const start_date of ['2026-10-02','2026-10-08']){
   const input={...request,thread_id,account_slug:'fixture',start_date,end_date:start_date};
   const actual=stockForItem(sources,item,input),expected=stockForItem({...sources,occupancyCache:undefined},item,input);
   expect({...actual,checked_at:0}).toEqual({...expected,checked_at:0});
  }
  expect(sources.occupancyCache.byItem.size).toBe(1);
  const timeline=sources.occupancyCache.byItem.get('camera');stockForItem(sources,item,request);expect(sources.occupancyCache.byItem.get('camera')).toBe(timeline);
 });
 it('invalidates custody when reservation membership or allocation maps change',()=>{
  const sources=source();expect(stockForItem(sources,item,request).free_units).toBe(1);
  const old=sources.occupancyCache.byItem.get('camera');sources.reservations=[...sources.reservations,booking('three')];expect(stockForItem(sources,item,request).free_units).toBe(0);expect(sources.occupancyCache.byItem.get('camera')).not.toBe(old);
  const prior=sources.occupancyCache.byItem.get('camera');sources.overrides=new Map();stockForItem(sources,item,request);expect(sources.occupancyCache.byItem.get('camera')).not.toBe(prior);
 });
 it('excludes only the requesting checkout hold and retains other holds',()=>{
  const sources=source();sources.reservations=[];sources.checkoutHolds=[{bookingId:'checkout-fixture',item_id:'camera',start:Date.parse('2026-10-02T00:00Z'),end:Date.parse('2026-10-04T23:00Z'),endExclusive:true,bufferMinutes:60,qty:2,expiresAt:Date.now()+60000}];
  expect(stockForItem(sources,item,{...request,thread_id:'other'}).free_units).toBe(1);
  expect(stockForItem(sources,item,{...request,website_booking_id:'checkout-fixture'}).free_units).toBe(3);
 });
 it.each([true,false])('does not exclude another provider account with the same order ID (cached=%s)',(cached)=>{
  const sources=source();
  sources.reservations=[booking('shared'),{...booking('shared'),_id:'other',account_slug:'other'}];
  const scoped={...request,thread_id:'shared',account_slug:'fixture'};
  expect(stockForItem({...sources,occupancyCache:cached?sources.occupancyCache:undefined},item,scoped).free_units).toBe(2);
  expect(stockForItem({...sources,occupancyCache:cached?sources.occupancyCache:undefined},item,{...request,thread_id:'shared'}).free_units).toBe(1);
 });
 it.each([true,false])('handles shared claim self-exclusion consistently (cached=%s)',(cached)=>{
  const sources=source();sources.reservations=[];
  sources.sharedStockClaims=[{holds_stock:true,request_id:'claim-fixture',items:[{item_id:'camera',qty:1,start:Date.parse('2026-10-02T00:00Z'),end:Date.parse('2026-10-04T23:00Z')}]}];
  expect(stockForItem({...sources,occupancyCache:cached?sources.occupancyCache:undefined},item,{...request,shared_claim_request_id:'claim-fixture'}).free_units).toBe(3);
  expect(stockForItem({...sources,occupancyCache:cached?sources.occupancyCache:undefined},item,{...request,thread_id:'claim-fixture',account_slug:'fixture'}).free_units).toBe(2);
 });
 it.each([true,false])('scopes website booking exclusions to website allocations (cached=%s)',(cached)=>{
  const sources=source();
  const start=Date.parse('2026-10-02T00:00Z'),end=Date.parse('2026-10-04T23:00Z');
  sources.reservations=[{...booking('same'),account_slug:'other'},{...booking('same'),_id:'web',account_slug:'dbcinema_web',site_item_windows:[{item_id:'camera',qty:1,start,end,endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60}]}];
  sources.sharedStockClaims=[{holds_stock:true,request_id:'site-claim',booking_id:'same',items:[{item_id:'camera',qty:1,start,end}]}];
  const checked={...sources,occupancyCache:cached?sources.occupancyCache:undefined};
  expect(stockForItem(checked,item,{...request,website_booking_id:'same'}).free_units).toBe(2);
  expect(stockForItem(checked,item,{...request,account_slug:'other',thread_id:'same'}).free_units).toBe(2);
 });
 it.each([true,false])('does not self-exclude an ambiguous mirror shared by two claims (cached=%s)',(cached)=>{
  const sources=source(),start=Date.parse('2026-10-02T00:00Z'),end=Date.parse('2026-10-04T23:00Z');
  sources.reservations=[{...booking('site'),account_slug:'dbcinema_web',site_item_windows:[{item_id:'camera',qty:1,start,end,endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60}]}];
  sources.sharedStockClaims=['one','two'].map(request_id=>({holds_stock:true,request_id,booking_id:'site',items:[{item_id:'camera',qty:1,start,end}]}));
  const checked={...sources,occupancyCache:cached?sources.occupancyCache:undefined};
  expect(stockForItem(checked,item,request).free_units).toBe(0);
  expect(stockForItem(checked,item,{...request,shared_claim_request_id:'one'}).free_units).toBe(1);
  expect(stockForItem(checked,item,{...request,website_booking_id:'site'}).free_units).toBe(1);
 });
});
