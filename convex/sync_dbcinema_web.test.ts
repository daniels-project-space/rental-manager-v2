import { describe, expect, it, vi, afterEach } from "vitest";
import { getFunctionName } from "convex/server";
vi.mock("./hygglo", () => ({ computePollHash: (s: string) => s }));
vi.mock("./notifications", () => ({ queueNotificationEvents: vi.fn(async () => 1) }));
import { loadStockSources, stockForItem, stockOccupancyForItem } from "./lib/renter_stock";
import { computeAvailability, loadAvailCtx } from "./replyInbox";
import { dispatch as sharedStockDispatch } from "./dbcinema_shared_stock";
import { realisedMonthRevenue } from "./lib/reservations/monthRevenue";
import { getEarningsByPeriod } from "./revenue";
import { computeEarningsByPeriod, refresh as refreshEarnings } from "./mv/earnings_by_period";
import { writeEarningsByPeriod } from "./mv/master";
import { isPendingVerification, isUpcoming } from "./lib/reservations/predicates";
import { computePollHash } from "./hygglo";
import { bookedUnitsOnDate, repairHeldUnits } from "./lib/availability";
import { reservationItemUnits } from "./lib/reservations/itemUnits";
import { queueNotificationEvents } from "./notifications";
import { adminDeleteSiteBooking, adminPurgeWebData, syncDbcinemaWeb, upsertSiteBookingsBatch, upsertStockReviewFinancialBatch } from "./sync_dbcinema_web";
import { websiteVerificationLabel } from "../src/lib/websiteVerificationLabel";
const invoke = (f: any, ctx: any, args: any) => f._handler(ctx, args);
it("does not claim a verification snapshot proves collection readiness or a pending card hold",()=>{
 expect(websiteVerificationLabel({approved:true},true)).toBe("Stock needs review · check website before collection");
 expect(websiteVerificationLabel({approved:true})).toBe("Last sync: checks passed · verify on website before collection");
 expect(websiteVerificationLabel({approved:false,documentsApproved:true})).toBe("Last sync: documents approved · check website before collection");
 expect(websiteVerificationLabel({approved:false})).toBe("Last sync: verification pending · check website");
 expect(websiteVerificationLabel(null)).toBe("No website result · check website before collection");
});
it.each([
 ["rejected", "verification declined"],
 ["requires_input", "resubmission requested"],
 ["manual_review", "manual review needed"],
 ["processing", "verification in progress"],
 ["required", "verification required"],
 ["not_required", "verification not required"],
 ["verified", "verification reported"],
] as const)("shows the exact last reported %s stage without authorising collection", (status, expected) => {
 const label = websiteVerificationLabel({ status, approved: false });
 expect(label).toContain(`Last sync: ${expected}`);
 expect(label).toContain("check website");
});
function database() {
 const rows = new Map<string, any>(); let serial=0;
 const db = {
  normalizeId: (table:string,id:string) => id.startsWith(table+':')||rows.get(id)?.table===table?id:null,
  get: async (id:string) => rows.has(id)?{_creationTime:1,...rows.get(id)}:null,
  delete: async (id:string) => {rows.delete(id)},
  insert: async (table:string,value:any) => {const id=`${table}:${++serial}`;rows.set(id,{...value,_id:id,_creationTime:serial,table});return id},
  patch: async (id:string,value:any) => { rows.set(id,{...rows.get(id),...value}) },
  query: (table:string) => {
   const predicates: Array<(row: any) => boolean> = [];
   const q:any={withIndex: (_:string, select:any) => {
    const selector:any={
      eq:(key:string,value:any)=>{predicates.push(row=>row[key]===value);return selector},
      gte:(key:string,value:any)=>{predicates.push(row=>row[key]>=value);return selector},
      lte:(key:string,value:any)=>{predicates.push(row=>row[key]<=value);return selector},
      lt:(key:string,value:any)=>{predicates.push(row=>row[key]<value);return selector},
    };
    select?.(selector);return q;
   },collect:async()=>[...rows.values()].filter(r=>r.table===table && predicates.every(predicate=>predicate(r))),take:async(n:number)=>(await q.collect()).slice(0,n),first:async()=>(await q.collect())[0]??null,unique:async()=>{const selected=await q.collect();if(selected.length>1)throw Error('Duplicate unique key');return selected[0]??null}};return q;
  },
 };
 return {ctx:{db,scheduler:{runAfter:vi.fn()}},rows};
}
const booking=(extra:any={})=>({id:'web-rental-1',revision:1,status:'confirmed',verification:verification({status:'verified',archiveReady:true,approved:true}),customerName:'Alex',customerEmail:'test@example.invalid',fulfilment:'collection',pickupTime:'10:30',returnTime:'17:00',start:Date.UTC(2035,0,1),end:Date.UTC(2035,0,2),subtotal:100,discount:10,deliveryFee:0,depositAmount:20,total:110,currency:'GBP',createdAt:1,lineItems:[{title:'Camera',qty:1,units:[]}],...extra});

describe("website rental date stock transfer", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function transferFixture(status: "confirmed" | "active" = "confirmed", cash?: { receipt: unknown; timing: unknown }) {
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "true");
    vi.stubEnv("DBCINEMA_SHARED_STOCK_ENABLED", "true");
    vi.stubEnv("SHARED_STOCK_AUTHORITY_EXPERIMENTAL", "true");
    const { ctx, rows } = database();
    const itemId = await ctx.db.insert("items", {
      name_canonical: "Camera stock", name_input: "Camera stock", slug: "camera-stock", kind: "camera_body",
      unit_kind: "unit", status: "active", qty: 1, is_marketing_only: false, aliases: [], created_at: 1, updated_at: 1,
    });
    const old = { itemId, start: Date.UTC(2035, 0, 1, 10), end: Date.UTC(2035, 0, 3, 18), quantity: 1 };
    const next = { itemId, start: Date.UTC(2035, 0, 2, 10), end: Date.UTC(2035, 0, 4, 18), quantity: 1 };
    const physical = (w: typeof old) => [{
      rmv2ItemId: itemId, start: w.start, end: w.end, qty: w.quantity,
      endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60,
    }];
    const financial = cash ? { checkoutPaidAt: Date.UTC(2026, 9, 1), rentalRevenue: cash.receipt } : {};
    const original = booking({ ...financial, rentalCashTiming: cash?.timing, status, physicalReservations: physical(old), end: Date.UTC(2035, 0, 3) });
    const target = booking({ ...financial, status, revision: 2, start: Date.UTC(2035, 0, 2), end: Date.UTC(2035, 0, 4), physicalReservations: physical(next) });
    await invoke(upsertSiteBookingsBatch, ctx, { bookings: [original], reconcile: false });
    const send = async (target: any, reconcile = false) => (await invoke(upsertSiteBookingsBatch, ctx, { bookings: [target], reconcile })).receipts[0];
    const patch = (phase: string, extra: Record<string, unknown> = {}) => ({ ...target, dateStockTransfer: {
      version: 1, phase, operationId: "whole-rental-2035-move", sourceRevision: 1, oldWindows: [old], newWindows: [next], ...extra,
    } });
    const claimRow = () => [...rows.values()].find(row => row.table === "dbcinema_shared_stock_claims" && row.operation === "dateStockTransfer");
    const siteRow = () => [...rows.values()].find(row => row.table === "reservations" && row.hygglo_order_id === original.id)!;
    const claim = (requestId: string, start: number, returnAt: number) => invoke(sharedStockDispatch, ctx, { request: {
      operation: "acquire", args: { requestId, items: [{ itemId, start, returnAt, quantity: 1 }] },
    } });
    const release = (revision: number) => invoke(sharedStockDispatch, ctx, { request: { operation: "releaseBooking", args: {
      bookingId: original.id, bookingRevision: revision, eventId: `terminal-${revision}`, reason: "booking_returned",
    } } });
    return { ctx, rows, itemId, old, next, original, target, send, patch, claimRow, siteRow, claim, release };
  }

  it("holds the old allocation and only the positive destination delta until an exact commit", async () => {
    const f = await transferFixture();
    const prepared = await f.send(f.patch("prepare"));
    expect(prepared).toMatchObject({
      outcome: "date_transfer_prepared", appliedRevision: 1,
      dateStockTransferAcknowledgement: { version: 1, state: "prepared", operationId: "whole-rental-2035-move", sourceRevision: 1, bookingRevision: 2,
        oldFingerprint: JSON.stringify([[f.itemId, f.old.start, f.old.end, 1]]), newFingerprint: JSON.stringify([[f.itemId, f.next.start, f.next.end, 1]]) },
    });
    expect(f.siteRow()).toMatchObject({ site_revision: 1, start_date: "2035-01-01" });
    expect(f.claimRow()).toMatchObject({ holds_stock: true, items: [{ item_id: f.itemId, start: f.old.end, end: f.next.end, qty: 1 }] });
    expect(await f.send(f.patch("prepare"))).toEqual(prepared);
    expect(await f.release(2)).toMatchObject({ status: "request_conflict" });
    expect(await f.send(f.patch("prepare", { operationId: "another-date-move" }))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await invoke(sharedStockDispatch, f.ctx, { request: { operation: "releasePrepared", args: {
      id: f.claimRow().request_id, fingerprint: f.claimRow().fingerprint, reason: "abandoned_before_execution",
    } } })).toMatchObject({ status: "invalid_request" });
    expect(await f.send(f.target)).toMatchObject({ outcome: "ignored", reason: "date_transfer_pending", appliedRevision: 1 });
    await invoke(upsertSiteBookingsBatch, f.ctx, { bookings: [], reconcile: true });
    expect(f.siteRow()).toMatchObject({ status: "confirmed", site_revision: 1 });
    const sources = await loadStockSources(f.ctx as any);
    const intervals = stockOccupancyForItem(sources, sources.items[0], { item_name: "Camera stock", start_date: "2035-01-01", end_date: "2035-01-04" });
    expect(intervals.map(row => [row.startInstant, row.endInstant, row.qty])).toEqual([[f.old.start, f.old.end, 1], [f.old.end, f.next.end, 1]]);
    expect(await f.claim("native-destination-contender", Date.UTC(2035, 0, 4, 10), Date.UTC(2035, 0, 4, 12))).toMatchObject({ status: "capacity_conflict" });
    expect(await f.claim("native-orig-contender", Date.UTC(2035, 0, 1, 11), Date.UTC(2035, 0, 1, 13))).toMatchObject({ status: "capacity_conflict" });
    expect(await f.send({ ...f.patch("commit"), customerName: "Another renter" })).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.send(f.patch("commit", { sourceRevision: 2 }))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });

    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "false");
    const committed = await f.send(f.patch("commit"));
    expect(committed).toMatchObject({ outcome: "applied", appliedRevision: 2, dateStockTransferAcknowledgement: { ...prepared.dateStockTransferAcknowledgement, state: "committed" } });
    expect(f.siteRow()).toMatchObject({ site_revision: 2, start_date: "2035-01-02" });
    expect(f.claimRow()).toMatchObject({ holds_stock: false, status: "converted" });
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "unchanged", dateStockTransferAcknowledgement: committed.dateStockTransferAcknowledgement });
    expect(await f.send(f.patch("prepare"))).toEqual(prepared);
    expect(await f.send(f.original)).toMatchObject({ outcome: "stale", appliedRevision: 2 });
    expect(await f.release(1)).toMatchObject({ status: "request_conflict" });
    expect(await f.send(f.patch("abort"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.claim("source-released-after-commit", Date.UTC(2035, 0, 1, 11), Date.UTC(2035, 0, 1, 13))).toMatchObject({ status: "confirmed" });
    expect(await f.claim("destination-protected-after-commit", Date.UTC(2035, 0, 4, 10), Date.UTC(2035, 0, 4, 12))).toMatchObject({ status: "capacity_conflict" });
    expect(await f.send({ ...f.target, revision: 3 })).toMatchObject({ outcome: "applied", appliedRevision: 3 });
    expect(await f.release(2)).toMatchObject({ status: "request_conflict" });
    expect(await f.release(3)).toMatchObject({ status: "request_conflict" });
    expect(await f.send({ ...f.target, revision: 4, status: "returned" })).toMatchObject({ outcome: "applied", appliedRevision: 4 });
    expect(await f.release(4)).toMatchObject({ status: "confirmed" });
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_terminal" });
  });

  it("keeps verified cash dates through a date-only stock transfer, outside its signed fingerprint", async () => {
    const timing = { currency: "GBP", version: 1,
      dated: [{ date: "2026-10-01", receivedPence: 7500, refundedPence: 0, count: 1 }],
      undated: { receivedPence: 0, refundedPence: 1000, count: 1 } };
    const f = await transferFixture("confirmed", { receipt: moneyReceipt(6500), timing });
    const facts = () => [...f.rows.values()].filter(row => row.table === "website_cash_months");
    const before = structuredClone(facts());
    expect(before).toHaveLength(2);
    expect(await f.send({ ...f.patch("prepare"), rentalCashTiming: timing })).toMatchObject({ outcome: "date_transfer_prepared" });
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "applied", appliedRevision: 2 });
    expect(facts()).toEqual(before);
    expect(f.siteRow()).toMatchObject({ revenue_date: "2026-10-01", start_date: "2035-01-02" });
  });

  it("rejects a conflicting or disabled prepare, and aborts only the exact pending move", async () => {
    const f = await transferFixture();
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "false");
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_unavailable" });
    expect(f.claimRow()).toBeUndefined();
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "true");
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_not_prepared" });
    expect(await f.send(f.patch("prepare", { oldWindows: [{ ...f.old, quantity: 2 }] }))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.send({ ...f.patch("prepare"), stockReconciliation: "needs_review" })).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.send({ ...f.patch("prepare"), stockApplicationReceipt: { kind: "booking_confirmation" } })).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    const competing = await f.claim("pre-existing-destination", Date.UTC(2035, 0, 4, 10), Date.UTC(2035, 0, 4, 12));
    expect(competing.status).toBe("confirmed");
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_capacity_conflict" });
    expect(f.claimRow()).toBeUndefined();
    expect(f.siteRow()).toMatchObject({ site_revision: 1, start_date: "2035-01-01" });
    const first = [...f.rows.values()].find(row => row.table === "dbcinema_shared_stock_claims");
    await f.ctx.db.delete(first._id);
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "date_transfer_prepared" });
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "false");
    const aborted = await f.send(f.patch("abort"));
    expect(aborted).toMatchObject({ outcome: "date_transfer_aborted", appliedRevision: 1, dateStockTransferAcknowledgement: { state: "aborted" } });
    expect(await f.send(f.patch("abort"))).toEqual(aborted);
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(f.siteRow()).toMatchObject({ site_revision: 1, start_date: "2035-01-01" });
    expect(f.claimRow()).toMatchObject({ holds_stock: false, status: "released", release_reason: "date_transfer_aborted" });
  });

  it("preserves an earlier exact paid claim through prepare and consumes it with the original mirror at commit", async () => {
    const f = await transferFixture();
    const duplicateId = await f.ctx.db.insert("dbcinema_shared_stock_claims", {
      request_id: `booking_${f.original.id}`, source: "website", operation: "acquirePaidBooking",
      fingerprint: "historical-paid-claim", canonical_request: "historical-paid-receipt",
      status: "execution_started", holds_stock: true,
      items: [{ item_id: f.itemId, start: f.old.start, end: f.old.end, qty: 1 }],
      booking_id: f.original.id, booking_revision: 1, execution_key: `booking_execution_${f.original.id}`, created_at: 1, updated_at: 1,
    });
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "date_transfer_prepared" });
    expect((await f.ctx.db.get(duplicateId))?.holds_stock).toBe(true);
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "applied" });
    expect(await f.ctx.db.get(duplicateId)).toMatchObject({ holds_stock: false, status: "converted" });
    expect(await f.claim("old-paid-claim-consumed", Date.UTC(2035, 0, 1, 11), Date.UTC(2035, 0, 1, 13))).toMatchObject({ status: "confirmed" });
  });

  it("preserves custody for active equipment when asked to move the entire booking", async () => {
    const f = await transferFixture("active");
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict", appliedRevision: 1 });
    expect(f.claimRow()).toBeUndefined();
    expect(f.siteRow()).toMatchObject({ site_revision: 1, start_date: "2035-01-01", booking_status: "active", order_step: "DELIVERED" });
    expect(await f.claim("active-gear-custody", Date.UTC(2035, 0, 1, 11), Date.UTC(2035, 0, 1, 13))).toMatchObject({ status: "capacity_conflict" });
  });

  it("protects the prepared source even when an admin deletes or purges mirrors", async () => {
    const f = await transferFixture();
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "date_transfer_prepared" });
    const source = f.siteRow();
    await expect(invoke(adminDeleteSiteBooking, f.ctx, { externalId: f.original.id })).rejects.toThrow("prepared website date transfer");
    await expect(invoke(adminPurgeWebData, f.ctx, {})).rejects.toThrow("prepared website date transfer");
    expect(f.siteRow()).toEqual(source);
    expect(f.claimRow()).toMatchObject({ holds_stock: true, status: "prepared" });
    expect(await f.send(f.patch("abort"))).toMatchObject({ outcome: "date_transfer_aborted" });
    expect(await invoke(adminDeleteSiteBooking, f.ctx, { externalId: f.original.id })).toEqual({ deleted: 1 });
    expect(f.siteRow()).toBeUndefined();
  });

  it("writes an exact abort fence after a capacity rejection even when prepare never held stock", async () => {
    const f = await transferFixture();
    expect(await f.claim("pre-existing-destination", Date.UTC(2035, 0, 4, 10), Date.UTC(2035, 0, 4, 12))).toMatchObject({ status: "confirmed" });
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_capacity_conflict", receivedRevision: 2, appliedRevision: 1 });
    expect(f.claimRow()).toBeUndefined();
    expect(await f.send(f.patch("abort", { oldWindows: [{ ...f.old, start: f.old.start + 1 }] }))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(f.claimRow()).toBeUndefined();
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "false");
    const aborted = await f.send(f.patch("abort"));
    expect(aborted).toMatchObject({ outcome: "date_transfer_aborted", receivedRevision: 2, appliedRevision: 1,
      dateStockTransferAcknowledgement: { version: 1, state: "aborted", sourceRevision: 1, bookingRevision: 2 } });
    expect(await f.send(f.patch("abort"))).toEqual(aborted);
    expect(f.claimRow()).toMatchObject({ holds_stock: false, items: [], status: "released", release_reason: "date_transfer_aborted" });
    const conflict = [...f.rows.values()].find(row => row.request_id === "pre-existing-destination");
    await f.ctx.db.delete(conflict._id);
    vi.stubEnv("DBCINEMA_DATE_STOCK_TRANSFER_ENABLED", "true");
    expect(await f.send(f.patch("prepare"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.send(f.patch("commit"))).toMatchObject({ outcome: "ignored", reason: "date_transfer_conflict" });
    expect(await f.send(f.patch("prepare", { operationId: "a-genuinely-new-date-move" }))).toMatchObject({ outcome: "date_transfer_prepared" });
    expect(f.siteRow()).toMatchObject({ site_revision: 1, start_date: "2035-01-01" });
  });
});
const moneyReceipt = (cashPence: number, creditPence = 0) => ({ version: 1, currency: 'GBP', complete: true, cashPence, creditPence });
function legacyRevenueFields(row: any, source: ReturnType<typeof booking>, version?: number) {
 const projected = JSON.parse(row.poll_hash);
 // Version 7 deliberately omits original gross. Restore its exact v4–v6
 // write-set position when constructing a replay fixture.
 const fields = Object.fromEntries(Object.entries(projected).flatMap(([key, value]) => key === 'net_to_owner_gbp'
  ? [['gross_paid_gbp', source.total - source.depositAmount], [key, value]]
  : key === 'site_rental_revenue' && !('net_to_owner_gbp' in projected)
    ? [['gross_paid_gbp', source.total - source.depositAmount], ['net_to_owner_gbp', source.subtotal - source.discount], [key, value]]
    : [[key, value]]));
 delete fields.site_rental_revenue;
 delete fields.sourceMoneySnapshot;
 fields.gross_paid_gbp = source.total - source.depositAmount;
 fields.net_to_owner_gbp = source.subtotal - source.discount;
 fields.site_projection_version = version;
 return fields;
}
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();vi.clearAllMocks()});
describe('real website reservation sync handlers',()=>{
 it('updates cached monthly and weekly earnings from paid Website revisions and agrees with a source rebuild', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
  try {
   const { ctx, rows } = database();
   for (const snapshot of computeEarningsByPeriod({ reservations: [], generatedAt: Date.now() })) {
    await ctx.db.insert("mv_earnings_by_period", snapshot);
   }
   const receipt = { version: 1, currency: 'GBP', complete: true, cashPence: 6123, creditPence: 2000 };
   const original = booking({ checkoutPaidAt: Date.UTC(2026, 8, 30, 23, 45), rentalRevenue: receipt });
   const read = (accountSlug: string | null, granularity: "monthly" | "weekly") =>
    invoke(getEarningsByPeriod, ctx, { accountSlug, granularity, months: 12 });
   await invoke(upsertSiteBookingsBatch, ctx, { bookings: [original], reconcile: false });
   expect(await read("dbcinema_web", "monthly")).toEqual([{ period: "2026-10", revenue: 61.23, bookings: 1 }]);
   expect(await read(null, "weekly")).toEqual([{ period: "2026-W40", revenue: 61.23, bookings: 1 }]);
   const retained = { ...original, status: 'cancelled', revision: 2, rentalRevenue: { ...receipt, cashPence: 1200, creditPence: 0 } };
   await invoke(upsertSiteBookingsBatch, ctx, { bookings: [retained], reconcile: false });
   await invoke(upsertSiteBookingsBatch, ctx, { bookings: [retained, original], reconcile: false });
   const expected = [{ period: "2026-10", revenue: 12, bookings: 1 }];
   expect(await read(null, "monthly")).toEqual(expected);
   const siteCache = [...rows.values()].find(record =>
    record.table === "mv_earnings_by_period" && record.account === "dbcinema_web" && record.granularity === "monthly");
   const writerProjection = { account: siteCache.account, granularity: siteCache.granularity,
    generatedAt: siteCache.generatedAt, basisVersion: siteCache.basisVersion,
    buckets: [{ period: "2026-10", revenue: 999, bookings: 1 }] };
   expect(await invoke(writeEarningsByPeriod, ctx, { rows: [
    { ...writerProjection, basisVersion: 1 },
    { ...writerProjection, generatedAt: writerProjection.generatedAt - 1 },
   ] })).toMatchObject({ written: 0 });
   expect(await read("dbcinema_web", "monthly")).toEqual(expected);
   await ctx.db.patch(siteCache._id, { basisVersion: undefined, buckets: [{ period: "2026-10", revenue: 999, bookings: 1 }] });
   // The actual cold reader must use the payment index. This rental begins in 2035.
   expect(await read("dbcinema_web", "monthly")).toEqual(expected);
   await invoke(refreshEarnings, ctx, {});
   expect(await read("dbcinema_web", "monthly")).toEqual(expected);
   await invoke(adminDeleteSiteBooking, ctx, { externalId: original.id });
   expect(await read(null, "monthly")).toEqual([]);
   expect(await read("dbcinema_web", "weekly")).toEqual([]);
  } finally {
   vi.useRealTimers();
  }
 });

 it('projects only verified cash, keeps credit separate and retains cancellation cash without reserving stock', async () => {
  const { ctx, rows } = database();
  const receipt = { version: 1, currency: 'GBP', complete: true, cashPence: 6123, creditPence: 2000 };
  const paidAt = Date.UTC(2026, 8, 30, 23, 45);
  const b = booking({ checkoutPaidAt: paidAt, rentalRevenue: receipt });
  const saved = () => [...rows.values()].find(record => record.hygglo_order_id === b.id);
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false });
  expect(saved()).toMatchObject({ revenue_date: '2026-10-01', gross_paid_gbp: undefined, net_to_owner_gbp: 61.23, site_rental_revenue: receipt });
  expect(realisedMonthRevenue([saved()], '2026-10').netGbp).toBe(61.23);
  expect(realisedMonthRevenue([saved()], '2035-01').netGbp).toBe(0);
  const cancelled = { ...b, status: 'cancelled', revision: 2, rentalRevenue: { ...receipt, creditPence: 0 } };
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [cancelled], reconcile: false });
  expect(saved()).toMatchObject({ status: 'cancelled', is_obsolete: true });
  expect(realisedMonthRevenue([saved()], '2026-10').netGbp).toBe(61.23);
  expect((await loadStockSources(ctx as any)).reservations).toHaveLength(0);
  expect(await invoke(upsertSiteBookingsBatch, ctx, { bookings: [cancelled], reconcile: false })).toMatchObject({ upserted: 0 });
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false });
  expect(saved().status).toBe('cancelled');
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...cancelled, revision: 3, rentalRevenue: { ...receipt, cashPence: 0, creditPence: 0 } }], reconcile: false });
  expect(realisedMonthRevenue([saved()], '2026-10').netGbp).toBe(0);
 });
 it('refines late timing evidence from the poll without changing stock or accepting conflicting booking revisions', async () => {
  const { ctx, rows } = database();
  const b = booking({ checkoutPaidAt: Date.UTC(2026, 8, 30, 23, 45), rentalRevenue: moneyReceipt(6300, 1000) });
  const fixtures = (table: string) => [...rows.values()].filter(row => row.table === table);
  const poll = async (value: any) => {
    vi.stubEnv('DBCINEMA_CONVEX_URL', 'https://website.example.invalid');
    vi.stubEnv('DBCINEMA_ADMIN_TOKEN', 'fixture-website-token');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      status: 'success', value: { authorized: true, bookings: [value], isDone: true },
    })));
    return invoke(syncDbcinemaWeb, { ...ctx, runMutation: (_ref: unknown, args: any) => invoke(upsertSiteBookingsBatch, ctx, args) }, {});
  };
  const expected = { version: 1, currency: 'GBP',
    dated: [{ date: '2026-10-01', receivedPence: 7000, refundedPence: 0, count: 1 }],
    undated: { receivedPence: 0, refundedPence: 700, count: 1 },
  };
  const enriched = { ...expected,
    dated: [...expected.dated, { date: '2026-11-06', receivedPence: 0, refundedPence: 700, count: 1 }],
    undated: { receivedPence: 0, refundedPence: 0, count: 0 },
  };
  expect(await poll(b)).toMatchObject({ ok: true, upserted: 1 });
  const stockProjection = structuredClone(fixtures('reservations')[0]);
  expect(await poll({ ...b, rentalCashTiming: expected })).toMatchObject({ ok: true, upserted: 0 });
  expect(fixtures('reservations')[0]).toEqual(stockProjection);
  expect(fixtures('website_cash_receipts')[0]).toMatchObject({ revision: 1, timing: { dated: expected.dated, undated: expected.undated } });
  expect(await poll({ ...b, rentalCashTiming: enriched })).toMatchObject({ ok: true, upserted: 0 });
  const projected = structuredClone(fixtures('website_cash_months'));
  expect(projected).toEqual(expect.arrayContaining([
    expect.objectContaining({ month: '2026-10', receivedPence: 7000, refundedPence: 0 }),
    expect.objectContaining({ month: '2026-11', receivedPence: 0, refundedPence: 700 }),
    expect.objectContaining({ month: undefined, count: 0 }),
  ]));
  for (const timing of [
    expected,
    { ...enriched, dated: [...expected.dated, { ...enriched.dated[1], date: '2026-11-07' }] },
    { ...enriched, dated: [...enriched.dated, enriched.dated[1]] },
    { ...enriched, dated: [...expected.dated, { ...enriched.dated[1], date: '2026-02-31' }] },
    { ...enriched, dated: [...expected.dated, { ...enriched.dated[1], refundedPence: 710 }] },
  ]) await poll({ ...b, rentalCashTiming: timing });
  expect(fixtures('website_cash_months')).toEqual(projected);
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...b, returnTime: '16:00', rentalCashTiming: enriched }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
  expect(fixtures('reservations')[0]).toEqual(stockProjection);
  await poll({ ...b, revision: 2 });
  expect(fixtures('website_cash_receipts')).toHaveLength(0);
  expect(fixtures('website_cash_months')).toHaveLength(0);
  expect(fixtures('reservations')[0].site_rental_revenue).toEqual(b.rentalRevenue);
  await poll({ ...b, rentalCashTiming: enriched });
  expect(fixtures('website_cash_months')).toHaveLength(0);
  await poll({ ...b, revision: 2, rentalCashTiming: enriched });
  expect(fixtures('website_cash_months')).toHaveLength(3);
  await invoke(adminDeleteSiteBooking, ctx, { externalId: b.id });
  expect(fixtures('website_cash_months')).toHaveLength(0);
  expect(fixtures('website_cash_receipts')).toHaveLength(0);
 });
 it('keeps verified undated cash off monthly totals and treats missing, incomplete or malformed receipts as unknown', async () => {
  const { ctx, rows } = database();
  const valid = { version: 1, currency: 'GBP', complete: true, cashPence: 6123, creditPence: 2000 };
  const names = ['undated', 'missing', 'incomplete', 'wrong currency', 'fractional', 'negative', 'bad timestamp'];
  const inputs = [
   { rentalRevenue: valid }, {}, { rentalRevenue: { ...valid, complete: false } },
   { rentalRevenue: { ...valid, currency: 'USD' } }, { rentalRevenue: { ...valid, creditPence: 2.5 } },
   { rentalRevenue: { ...valid, cashPence: -1 } }, { rentalRevenue: valid, checkoutPaidAt: Number.MAX_SAFE_INTEGER },
  ];
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: inputs.map((input, i) => booking({ id: names[i], createdAt: Date.UTC(2026, 9, 1), ...input })), reconcile: false });
  const saved = [...rows.values()].filter(record => record.table === 'reservations');
  expect(saved.map(row => row.revenue_date)).toEqual(names.map(() => undefined));
  expect(saved.map(row => row.net_to_owner_gbp)).toEqual([61.23, undefined, undefined, undefined, undefined, undefined, 61.23]);
  expect(saved.slice(1, -1).map(row => row.site_rental_revenue)).toEqual(names.slice(1, -1).map(() => ({ version: 1, currency: 'GBP', complete: false })));
  expect(realisedMonthRevenue(saved, '2026-10').rentals).toHaveLength(0);
  expect(realisedMonthRevenue(saved, '2035-01').rentals).toHaveLength(0);
 });
 it('retains a verified receipt on an exact legacy replay and drops it when the paid basis changes', async () => {
  const { ctx, rows } = database();
  const b = booking({ checkoutPaidAt: Date.UTC(2026, 9, 5), rentalRevenue: moneyReceipt(6300, 1000) });
  const saved = () => [...rows.values()].find(record => record.hygglo_order_id === b.id);
  const { rentalRevenue, ...legacyPayload } = b;
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false });
  expect(await invoke(upsertSiteBookingsBatch, ctx, { bookings: [legacyPayload], reconcile: false })).toMatchObject({ upserted: 0 });
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...legacyPayload, total: 99 }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...legacyPayload, revision: 2 }], reconcile: false });
  expect(saved()).toMatchObject({ site_revision: 2, site_rental_revenue: rentalRevenue, net_to_owner_gbp: 63 });
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...legacyPayload, revision: 3, status: 'cancelled', total: 0 }], reconcile: false });
  expect(saved()).toMatchObject({ site_revision: 3, site_rental_revenue: { complete: false }, net_to_owner_gbp: undefined });
  expect(realisedMonthRevenue([saved()], '2026-10').netGbp).toBe(0);
  const cancelled = { ...legacyPayload, revision: 3, status: 'cancelled', total: 0, rentalRevenue: moneyReceipt(6300) };
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...cancelled, returnTime: '16:00' }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [cancelled], reconcile: false });
  expect(saved()).toMatchObject({ site_revision: 3, site_rental_revenue: moneyReceipt(6300), net_to_owner_gbp: 63 });
  expect(realisedMonthRevenue([saved()], '2026-10').netGbp).toBe(63);
 });
 it('emits one schedule-change alert after a newer saved website revision, never a repeat',async()=>{
  const {ctx}=database();await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking()],reconcile:false});vi.clearAllMocks();
  const revised=booking({revision:2,pickupTime:'11:30',returnTime:'18:00'});
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[revised],reconcile:false});
  expect(queueNotificationEvents).toHaveBeenCalledTimes(1);expect(vi.mocked(queueNotificationEvents).mock.calls[0][1][0]).toMatchObject({type:'rental_time_changed',thread_id:'dbcinema:web-rental-1',title:'Alex has changed their rental times to pickup 11:30 · return 18:00'});
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[revised],reconcile:false});expect(queueNotificationEvents).toHaveBeenCalledTimes(1);
 });
 it('emits one upcoming confirmation and preserves times, then ignores repeat and stale updates',async()=>{
  const {ctx,rows}=database();const b=booking();
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
  expect(queueNotificationEvents).toHaveBeenCalledTimes(1);
  expect(vi.mocked(queueNotificationEvents).mock.calls[0][1][0]).toMatchObject({thread_id:`dbcinema:${b.id}`,event_key:`dbcinema:paid:${b.id}`,account_slug:'dbcinema_web',url:'/?thread=dbcinema%3Aweb-rental-1&account=dbcinema_web'});
  const row=()=>[...rows.values()].find(r=>r.table==='reservations');expect(row()).toMatchObject({pickup_time:'10:30',return_time:'17:00',status:'confirmed'});
  expect(await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false})).toMatchObject({upserted:0,skipped:1});
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,status:'returned',pickupTime:null,returnTime:null})],reconcile:false});
  expect(row()).toMatchObject({status:'completed',site_revision:2,order_step:'REVIEWED'});expect(row().pickup_time).toBeUndefined();
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});expect(row().status).toBe('completed');expect(queueNotificationEvents).toHaveBeenCalledTimes(1);
 });
 it('imports history quietly and cancels only explicitly identified bookings',async()=>{
  const {ctx,rows}=database();await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({start:1,end:86400001}),booking({id:'other'})],reconcile:false});
  expect(queueNotificationEvents).toHaveBeenCalledTimes(1);
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[],reconcile:false});expect([...rows.values()].filter(r=>r.table==='reservations'&&r.status==='confirmed')).toHaveLength(2);
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,status:'cancelled'})],reconcile:false});
  expect([...rows.values()].find(r=>r.hygglo_order_id==='web-rental-1')).toMatchObject({status:'cancelled',is_obsolete:true,order_step:undefined});expect([...rows.values()].find(r=>r.hygglo_order_id==='other').status).toBe('confirmed');
 });
 it('isolates a legacy verification row from valid siblings without changing its mirror', async () => {
  const { ctx, rows } = database();
  const itemId = await ctx.db.insert('items', { name_canonical: 'Sony FX3' });
  const original = booking({ physicalReservations: [{ rmv2ItemId: itemId, qty: 1, start: Date.UTC(2035, 0, 1), end: Date.UTC(2035, 0, 2) }] });
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [original] });
  const saved = [...rows.values()].find(row => row.hygglo_order_id === original.id);
  const unproven = { ...original, revision: 2, status: 'pending_verification', checkoutPaidAt: null, physicalReservations: [] };
  const sibling = booking({ id: 'valid-sibling' });
  const result = await invoke(upsertSiteBookingsBatch, ctx, {
   bookings: [unproven, { ...unproven, id: 'no-prior-mirror' }, sibling],
  });
  expect(result).toMatchObject({ upserted: 1, skipped: 2, cancelled: 0, receipts: [
   { bookingId: original.id, receivedRevision: 2, appliedRevision: null, outcome: 'ignored', reason: 'stock_reconciliation_needs_review' },
   { bookingId: 'no-prior-mirror', receivedRevision: 2, appliedRevision: null, outcome: 'ignored', reason: 'stock_reconciliation_needs_review' },
   { bookingId: sibling.id, outcome: 'applied' },
  ] });
  expect(rows.get(saved._id)).toEqual(saved);
  expect([...rows.values()].filter(row => row.table === 'reservations').map(row => row.hygglo_order_id)).toEqual([original.id, sibling.id]);
 });
 it('clears obsolete image hints instead of retaining unrelated equipment photos',async()=>{
  const {ctx,rows}=database();await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking()],reconcile:false});const row=[...rows.values()].find(r=>r.table==='reservations');await ctx.db.patch(row._id,{image_hints:[{url:'wrong'}],photos_urls:['wrong'],order_step:'DELIVERED'});
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2})],reconcile:false});expect(rows.get(row._id)).toMatchObject({image_hints:[],photos_urls:[],order_step:'BOOKED_AFTER_VERIFIED'});
 });
 it('uses the saved physical stock ledger and each item date rather than current listing decomposition',async()=>{
  const {ctx,rows}=database();const id=await ctx.db.insert('items',{name_canonical:'Sony FX3',image_url:'https://example.invalid/fx3.png'});
  const day=(n:number)=>Date.UTC(2035,0,n);
  const physicalReservations=[{rmv2ItemId:id,hyggloProductId:42,qty:3,start:day(1),end:day(2)},{rmv2ItemId:id,hyggloProductId:42,qty:3,start:day(4),end:day(5)}];
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({end:day(5),physicalReservations})],reconcile:false});
  const row=[...rows.values()].find(r=>r.table==='reservations');expect(row.expanded_items).toEqual([{item_id:id,item_name_canonical:'Sony FX3',qty:3}]);
  expect(row.site_item_windows).toHaveLength(2);expect(row.photos_urls).toEqual(['https://example.invalid/fx3.png']);expect(row.hygglo_items[0]).toMatchObject({qty:3,product_id:42});
  expect(bookedUnitsOnDate([row] as any,id as any,'2035-01-01')).toBe(3);expect(bookedUnitsOnDate([row] as any,id as any,'2035-01-03')).toBe(0);expect(bookedUnitsOnDate([row] as any,id as any,'2035-01-04')).toBe(3);
  expect(reservationItemUnits(row,new Map()).get(id)).toBe(3);
  expect(bookedUnitsOnDate([row] as any,id as any,'2035-01-03',{productIndex:new Map(),overrides:new Map(),inventory:[]})).toBe(0);
  await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,physicalReservations:[{...physicalReservations[0],rmv2ItemId:'missing'}]})],reconcile:false})).rejects.toThrow('canonical master inventory mapping');
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:3,physicalReservations:[]})],reconcile:false});expect(reservationItemUnits([...rows.values()].find(r=>r.table==='reservations'),new Map()).size).toBe(0);
 });
 it('refreshes handover methods from the scheduled website feed after a one-way delivery is upgraded', async () => {
  vi.stubEnv('DBCINEMA_CONVEX_URL', 'https://store.example.invalid');
  vi.stubEnv('DBCINEMA_ADMIN_TOKEN', 'fixture');
  const { ctx, rows } = database();
  const oneWay = booking({ fulfilment: 'delivery', deliveryLegs: 'one_way', checkoutPaidAt: Date.UTC(2034, 11, 1), rentalRevenue: moneyReceipt(6300) });
  const roundTrip = { ...oneWay, revision: 2, deliveryLegs: 'round_trip', rentalRevenue: moneyReceipt(7300, 500) };
  const legacy = booking({ id: 'legacy-delivery', fulfilment: 'delivery', deliveryLegs: null });
  const collection = booking({ id: 'in-person' });
  const row = (id: string) => [...rows.values()].find(record => record.hygglo_order_id === id);
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [oneWay, legacy, collection], reconcile: false });
  expect(row(oneWay.id)).toMatchObject({ pickup_method: 'delivery', return_method: 'collection' });
  expect(row(legacy.id)).toMatchObject({ pickup_method: 'delivery', return_method: 'unknown' });
  expect(row(collection.id)).toMatchObject({ pickup_method: 'collection', return_method: 'collection' });
  ctx.scheduler.runAfter.mockClear();
  vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
   const request = JSON.parse(options.body);
   expect(request.path).toBe('rmv2_sync:forRmv2SyncPage');
   return Response.json({ status: 'success', value: { authorized: true, bookings: [roundTrip], isDone: true, continueCursor: '' } });
  }));
  const actionContext = { runMutation: vi.fn(async (_ref, args) => invoke(upsertSiteBookingsBatch, ctx, args)) };
  expect(await invoke(syncDbcinemaWeb, actionContext, {})).toMatchObject({ ok: true, upserted: 1 });
  expect(row(oneWay.id)).toMatchObject({ pickup_method: 'delivery', return_method: 'delivery', site_revision: 2, net_to_owner_gbp: 73, site_rental_revenue: roundTrip.rentalRevenue });
  expect(ctx.scheduler.runAfter.mock.calls.filter(([, fn]) => getFunctionName(fn) === 'mv/calendar:requestRefresh')).toHaveLength(1);
  expect(await invoke(syncDbcinemaWeb, actionContext, {})).toMatchObject({ ok: true, upserted: 0 });
  expect(ctx.scheduler.runAfter.mock.calls.filter(([, fn]) => getFunctionName(fn) === 'mv/calendar:requestRefresh')).toHaveLength(1);
 });
 it.each([4, 5, 6])('reprojects settled revenue and handover methods only from a matching v%s delivery', async priorVersion => {
  const { ctx, rows } = database();
  const itemId = await ctx.db.insert('items', { name_canonical: 'Sony FX3', image_url: 'https://example.invalid/fx3.png' });
  const b = booking({
   fulfilment: 'delivery', deliveryLegs: 'one_way',
   deliveryAddress: 'Delivery private street sentinel', deliveryPostcode: 'Private postcode sentinel', pickupAddress: 'Private collection address sentinel',
   checkoutPaidAt: Date.UTC(2034, 11, 1),
   rentalRevenue: moneyReceipt(6300, 1000),
   verification: verification({ status: 'verified', archiveReady: true, approved: priorVersion === 4, ...(priorVersion > 4 ? { documentsApproved: true } : {}) }),
   physicalReservations: [{ rmv2ItemId: itemId, qty: 1, start: Date.UTC(2035, 0, 1), end: Date.UTC(2035, 0, 2) }],
  });
  await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false });
  const row = () => [...rows.values()].find(record => record.hygglo_order_id === b.id);
  const saved = row();
  const priorFields = legacyRevenueFields(saved, b, priorVersion);
  priorFields.return_method = priorVersion === 6 ? 'collection' : 'delivery';
  await ctx.db.patch(saved._id, { ...priorFields, site_rental_revenue: undefined, poll_hash: computePollHash(JSON.stringify(priorFields)) });
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...b, returnTime: '16:00' }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
  expect(row().return_method).toBe(priorFields.return_method);
  expect(await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false })).toMatchObject({ receipts: [{ outcome: 'applied', appliedRevision: 1 }] });
  expect(row()).toMatchObject({ pickup_method: 'delivery', return_method: 'collection', site_revision: 1, site_projection_version: 7, site_item_windows: saved.site_item_windows, site_rental_revenue: moneyReceipt(6300, 1000), net_to_owner_gbp: 63 });
  const serialized = JSON.stringify(row());
  expect(serialized).not.toContain('street sentinel');
  expect(serialized).not.toContain('postcode sentinel');
  expect(serialized).not.toContain('address sentinel');
  expect(await invoke(upsertSiteBookingsBatch, ctx, { bookings: [b], reconcile: false })).toMatchObject({ receipts: [{ outcome: 'unchanged', appliedRevision: 1 }] });
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...b, deliveryLegs: 'round_trip' }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
  await expect(invoke(upsertSiteBookingsBatch, ctx, { bookings: [{ ...b, rentalRevenue: moneyReceipt(6301, 1000) }], reconcile: false })).rejects.toThrow('Conflicting website rental revision');
 });
 it('fetches beyond 1000 rentals without reconciling partial pages',async()=>{
  vi.stubEnv('DBCINEMA_CONVEX_URL','https://store.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','fixture');let page=0;
  vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{const req=JSON.parse(options.body);expect(req.path).toBe('rmv2_sync:forRmv2SyncPage');expect(req.args.paginationOpts.cursor).toBe(page?String(page):null);page++;return {ok:true,json:async()=>({status:'success',value:{authorized:true,bookings:Array.from({length:100},(_,i)=>booking({id:`${page}-${i}`})),isDone:page===12,continueCursor:String(page)}})}}));
  const ctx={runMutation:vi.fn(async(_ref,args)=>{expect(args.reconcile).toBe(false);return {upserted:args.bookings.length,mapped_units:0,unmapped_units:0}})};
  expect(await invoke(syncDbcinemaWeb,ctx,{})).toMatchObject({ok:true,upserted:1200});expect(ctx.runMutation).toHaveBeenCalledTimes(12);
 });
 it('stops on a stalled cursor without any absence cancellation',async()=>{
  vi.stubEnv('DBCINEMA_CONVEX_URL','https://store.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','fixture');vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({status:'success',value:{authorized:true,bookings:[],isDone:false,continueCursor:'same'}})})));
  const ctx={runMutation:vi.fn(async(_ref,args)=>{expect(args.reconcile).toBe(false);return {upserted:0,mapped_units:0,unmapped_units:0}})};expect(await invoke(syncDbcinemaWeb,ctx,{})).toMatchObject({ok:false,reason:'invalid_cursor'});expect(ctx.runMutation).toHaveBeenCalledTimes(2);
 });
});

it('persists individual equipment clocks and refuses malformed times before changing saved stock',async()=>{
 const {ctx,rows}=database();const id=await ctx.db.insert('items',{name_canonical:'Sony FX3'});const start=Date.UTC(2035,0,1),end=Date.UTC(2035,0,2);
 const windows=[{rmv2ItemId:id,qty:1,start,end,pickupTime:'10:00',returnTime:'12:00'},{rmv2ItemId:id,qty:1,start:start+3*86400000,end:end+3*86400000,pickupTime:null,returnTime:null}];
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({physicalReservations:windows})],reconcile:false});
 const saved=[...rows.values()].find(r=>r.table==='reservations');expect(saved.site_item_windows.map((w:any)=>[w.pickupTime,w.returnTime])).toEqual([['10:00','12:00'],[null,null]]);
 const previous=JSON.stringify(saved.site_item_windows);
 for(const returnTime of ['25:00','9am','12:99'])await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,physicalReservations:[{...windows[0],returnTime}]})],reconcile:false})).rejects.toThrow('Invalid website equipment time');
 expect(JSON.stringify(rows.get(saved._id).site_item_windows)).toBe(previous);
});

it('imports source damage cases exactly once and preserves assessed payouts across website revisions',async()=>{
 vi.stubEnv('OWNER_AUTH_REQUIRED','true');
 const {ctx,rows}=database();const c={id:'source-case-1',itemKey:'unit:0',title:'Sony FX3 · unit 1',details:'Damaged casing with photographs',status:'open',openedAt:2000,closedAt:null,resolution:null,customerAccountId:'web-customer',rmv2ItemId:null as string | null};
 const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3'});c.rmv2ItemId=itemId;
 const b=booking({status:'returned',damageCases:[c],rentalRevenue:moneyReceipt(9000)});await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
 const claim=()=>[...rows.values()].find(r=>r.table==='insurance_claims');expect(claim()).toMatchObject({site_case_id:c.id,site_booking_id:b.id,site_customer_account_id:'web-customer',description:c.details,item_name_canonical:c.title,amount_gbp:0,status:'open',stage:'case_opened'});
 expect(claim().repair_item_ids).toEqual([itemId]);expect(repairHeldUnits([claim()] as any,itemId as any)).toBe(0);
 const reservation=[...rows.values()].find(r=>r.table==='reservations');expect(claim().reservation_id).toBe(reservation._id);expect(reservation.net_to_owner_gbp).toBe(90);
 await ctx.db.patch(claim()._id,{amount_gbp:250,stage:'quote_received',payout_amount_gbp:150,description:'Operator added repair quotation.'});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});expect([...rows.values()].filter(r=>r.table==='insurance_claims')).toHaveLength(1);expect(repairHeldUnits([claim()] as any,itemId as any)).toBe(1);
 const closed={...c,status:'closed',closedAt:3000,resolution:'Repair complete and case resolved.'};await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...b,revision:2,damageCases:[closed]}],reconcile:false});expect(claim()).toMatchObject({site_case_status:'closed',site_case_resolution:closed.resolution,stage:'quote_received',amount_gbp:250,payout_amount_gbp:150,description:'Operator added repair quotation.'});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});expect(claim().site_case_status).toBe('closed');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...b,revision:3}],reconcile:false});expect(claim().site_case_status).toBe('closed');
});
it('rejects duplicate or misbound cases rather than moving evidence to another rental',async()=>{
 vi.stubEnv('OWNER_AUTH_REQUIRED','true');
 const {ctx}=database();const c={id:'source-case',itemKey:'legacy:0',title:'Lens',details:'Scratched coating',status:'open',openedAt:2000,closedAt:null,resolution:null,customerAccountId:null,rmv2ItemId:null};
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({damageCases:[c,c]})],reconcile:false})).rejects.toThrow('Invalid website damage cases');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({damageCases:[c]})],reconcile:false});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({id:'other-booking',damageCases:[c]})],reconcile:false})).rejects.toThrow('binding mismatch');
});

it('blocks private case import until public manager queries enforce owner access',async()=>{
 vi.stubEnv('OWNER_AUTH_REQUIRED','false');const {ctx,rows}=database();const c={id:'private-case',itemKey:'unit:0',title:'Camera',details:'Private customer evidence',status:'open',openedAt:2000,closedAt:null,resolution:null,customerAccountId:'private-account',rmv2ItemId:null};
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({damageCases:[c]})],reconcile:false})).rejects.toThrow('enforced owner authentication');expect([...rows.values()].filter(r=>r.table==='insurance_claims')).toHaveLength(0);
});

const verification=(extra:any={})=>({version:1,provider:"didit",status:"processing",checks:{identity:"approved",selfie:"approved",address:"review"},accountId:"customer-1",sessionId:"source-case-session",updatedAt:1000,securityReady:true,archiveReady:false,requiresDroneLicence:false,droneLicenceStatus:"not_required",approved:false,...extra});
it('persists verification independently of paid status, refuses conflicting or stale approvals, and keeps financial and stock totals unchanged',async()=>{
 const {ctx,rows}=database();
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:verification()})],reconcile:false});
 const saved=()=>[...rows.values()].find(r=>r.table==='reservations');
 expect(saved().site_verification).toMatchObject({approved:false,sessionId:'source-case-session'});
 const before={net:saved().net_to_owner_gbp,gross:saved().gross_paid_gbp,stock:saved().expanded_items};
 const approved=verification({status:'verified',approved:true,archiveReady:true});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:approved})],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:approved})],reconcile:false});
 expect(saved()).toMatchObject({site_revision:2,status:'confirmed',order_step:'BOOKED_AFTER_VERIFIED',site_verification:approved});
 expect({net:saved().net_to_owner_gbp,gross:saved().gross_paid_gbp,stock:saved().expanded_items}).toEqual(before);
 expect(await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:approved})],reconcile:false})).toMatchObject({upserted:0,skipped:1});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:verification()})],reconcile:false});expect(saved().site_verification.approved).toBe(true);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:3,verification:verification({status:'rejected'})})],reconcile:false});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:approved})],reconcile:false});expect(saved().site_verification.approved).toBe(false);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:4,verification:undefined})],reconcile:false});expect(saved().site_verification).toBeUndefined();
});
it('rejects malformed or inconsistent approvals before writes and permits authenticated human review override',async()=>{
 const {ctx,rows}=database();
 for(const verificationValue of [verification({version:2}),verification({checks:{identity:'bogus',selfie:'approved',address:'approved'}}),verification({status:'verified',approved:true,archiveReady:true,accountId:null}),verification({status:'verified',approved:true,archiveReady:false}),verification({status:'verified',approved:true,archiveReady:true,requiresDroneLicence:true,droneLicenceStatus:'waiting'})]){
  await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:verificationValue})],reconcile:false})).rejects.toThrow(/website verification/);
 }
 expect([...rows.values()].filter(r=>r.table==='reservations')).toHaveLength(0);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:verification({status:'verified',approved:true,archiveReady:true,sessionId:null})})],reconcile:false});
 expect([...rows.values()].find(r=>r.table==='reservations').site_verification).toMatchObject({approved:true,checks:{address:'review'},sessionId:null});
});

it('retains the v2 buffered endpoint marker through the real website receiver',async()=>{
 const {ctx,rows}=database();const id=await ctx.db.insert('items',{name_canonical:'Sony FX3'});
 const physicalReservations=[{rmv2ItemId:id,qty:1,start:Date.UTC(2035,0,1,10),end:Date.UTC(2035,0,2,18),pickupTime:'10:00',returnTime:'17:00',endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60}];
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({physicalReservations})],reconcile:false});
 expect([...rows.values()].find(r=>r.table==='reservations').site_item_windows[0]).toMatchObject({end:Date.UTC(2035,0,2,18),returnTime:'17:00',turnaroundBufferMinutes:60});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,physicalReservations:[{...physicalReservations[0],turnaroundBufferMinutes:120}]})],reconcile:false})).rejects.toThrow('Invalid website turnaround buffer');
});

it('retains signed civil dates without changing exact stock epochs and rejects impossible dates',async()=>{const {ctx,rows}=database();const id=await ctx.db.insert('items',{name_canonical:'Sony FX3'});const w={rmv2ItemId:id,qty:1,start:Date.UTC(2026,9,8,23),end:Date.UTC(2026,9,11,0),endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60,pickupDate:'2026-10-09',returnDate:'2026-10-10',returnTime:'18:00'};await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({physicalReservations:[w]})],reconcile:false});const saved=[...rows.values()].find(r=>r.table==='reservations');expect(saved.site_item_windows[0]).toMatchObject({start:w.start,end:w.end,pickupDate:w.pickupDate,returnDate:w.returnDate,item_id:id});for(const returnDate of ['2026-02-30','2026-10-08','10/10/2026'])await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,physicalReservations:[{...w,returnDate}]})],reconcile:false})).rejects.toThrow('Invalid website equipment date');});


it('keeps verification pending and stock held while counting payment-confirmed website revenue', async () => {
 const {ctx,rows}=database();
 const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3',qty:2,status:'active',is_marketing_only:false});
 const physicalReservations=[{rmv2ItemId:itemId,qty:1,start:Date.UTC(2035,0,1,10),end:Date.UTC(2035,0,2,18),endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60,pickupTime:'10:00',returnTime:'17:00'}];
 const pending=booking({checkoutPaidAt:Date.UTC(2035,0,1),rentalRevenue:moneyReceipt(9000),physicalReservations,verification:verification()});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[pending],reconcile:false});
 const row=()=>[...rows.values()].find(r=>r.table==='reservations');
 expect(row()).toMatchObject({status:'pending_review',order_step:'VERIFIED',site_projection_version:7});
 expect(isPendingVerification(row())).toBe(true);expect(isUpcoming(row(),'2034-12-31')).toBe(false);
 expect(realisedMonthRevenue([row()],'2035-01','dbcinema_web').netGbp).toBe(90);
 expect(queueNotificationEvents).not.toHaveBeenCalled();
 const sources=await loadStockSources(ctx as any);
 expect(stockForItem(sources,rows.get(itemId),{item_name:'Sony FX3',start_date:'2035-01-01',end_date:'2035-01-01',pickup_time:'10:00',return_time:'11:00'} as any).free_units).toBe(1);
 for (const includePending of [false, true]) {
  const inbox = await loadAvailCtx(ctx as any, includePending, undefined, false);
  const request = { account_slug:'leo', hygglo_order_id:'another-rental', start_date:'2035-01-01', end_date:'2035-01-01' };
  const result = computeAvailability(request as any, inbox, [{ name:'Sony FX3', qty:2, image_url:null }] as any);
  expect(result.items[0]).toMatchObject({ available:false, free:1 });
 }
 const docs=verification({status:'verified',archiveReady:true,documentsApproved:true,securityReady:false,approved:false});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...pending,revision:2,verification:docs}],reconcile:false});
 expect(row()).toMatchObject({status:'confirmed',order_step:'BOOKED_AFTER_VERIFIED',site_verification:{documentsApproved:true,securityReady:false,approved:false}});
 expect(realisedMonthRevenue([row()],'2035-01','dbcinema_web').netGbp).toBe(90);
 expect(queueNotificationEvents).toHaveBeenCalledTimes(1);expect(row().site_item_windows).toHaveLength(1);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...pending,revision:3,verification:verification({status:'requires_input'})}],reconcile:false});
 expect(row()).toMatchObject({status:'pending_review',order_step:'VERIFIED'});
 expect(realisedMonthRevenue([row()],'2035-01','dbcinema_web').netGbp).toBe(90);
 expect(row().gross_paid_gbp).toBeUndefined();expect(row().site_item_windows).toHaveLength(1);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...pending,revision:2,verification:docs}],reconcile:false});expect(row().status).toBe('pending_review');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...pending,revision:4,status:'cancelled'}],reconcile:false});
 expect((await loadStockSources(ctx as any)).reservations).toHaveLength(0);
});

it('fails closed on a missing verification snapshot and rejects inconsistent document approvals',async()=>{
 const {ctx,rows}=database();await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:undefined})],reconcile:false});
 expect([...rows.values()].find(r=>r.table==='reservations')).toMatchObject({status:'pending_review',order_step:'VERIFIED'});
 for(const snapshot of [verification({documentsApproved:true}),verification({status:'verified',archiveReady:true,documentsApproved:false,approved:true}),verification({documentsApproved:'yes'})])
  await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:snapshot})],reconcile:false})).rejects.toThrow(/website document approval/);
});

it('keeps a confirmed website booking visible when its documents are verified but account access is not yet attested',async()=>{
 const {ctx,rows}=database();
 const snapshot=verification({status:'verified',archiveReady:true,accountId:null,documentsApproved:true,approved:false});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({verification:snapshot})],reconcile:false});
 const saved=[...rows.values()].find(r=>r.table==='reservations');
 expect(saved).toMatchObject({status:'confirmed',booking_status:'confirmed',site_verification:{accountId:null,documentsApproved:true,approved:false}});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:{...snapshot,approved:true}})],reconcile:false})).rejects.toThrow(/website verification/);
});

it('updates stock-review money without releasing the original stock or approving collection',async()=>{
 const {ctx,rows}=database();
 const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3',qty:2,status:'active',is_marketing_only:false});
 const source=booking({verification:verification({status:'verified',archiveReady:true,approved:true}),
  physicalReservations:[{rmv2ItemId:itemId,qty:1,start:Date.UTC(2035,0,1,10),end:Date.UTC(2035,0,2,18),endExclusive:true,stockWindowVersion:2,turnaroundBufferMinutes:60}],
  rentalRevenue:moneyReceipt(15100)});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[source],reconcile:false});
 const row=()=>[...rows.values()].find(r=>r.table==='reservations');
 const old=structuredClone(row());const timing={version:1,currency:'GBP',dated:[{date:'2026-11-05',receivedPence:15100,refundedPence:1200,count:2}],undated:{receivedPence:0,refundedPence:0,count:0}};
 const fact={id:source.id,revision:2,status:'pending_verification',rentalRevenue:moneyReceipt(13900),rentalCashTiming:timing};
 await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
 expect(row()).toMatchObject({status:old.status,booking_status:'pending_verification',site_stock_review:true,site_revision:1,
   site_review_financial_revision:2,net_to_owner_gbp:139,revenue_date:'2026-11-05',site_verification:{approved:false}});
 expect(row().site_item_windows).toEqual(old.site_item_windows);
 expect(row().resolved_items).toEqual(old.resolved_items);
 expect(realisedMonthRevenue([row()],'2026-11').netGbp).toBe(139);
 expect([...rows.values()].filter(r=>r.table==='website_cash_months'&&r.month==='2026-11')).toMatchObject([{receivedPence:15100,refundedPence:1200}]);
 const before=structuredClone(row());await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});expect(row()).toEqual(before);
 // Convex returns stored object keys in canonical order, which must not turn a replay into a conflict.
 await ctx.db.patch(row()._id,{site_rental_revenue:{cashPence:13900,complete:true,creditPence:0,currency:'GBP',version:1}});
 await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
 await expect(invoke(upsertStockReviewFinancialBatch,ctx,{facts:[{...fact,rentalRevenue:moneyReceipt(14000)}]})).rejects.toThrow('Conflicting stock-review financial revision');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[source],reconcile:false});expect(row()).toEqual(before);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...source,revision:3}],reconcile:false});
 expect(row().site_stock_review).toBeUndefined();expect(row().site_review_financial_revision).toBeUndefined();
 expect([...rows.values()].filter(r=>r.table==='website_stock_review_alerts')).toHaveLength(0);
});

it('keeps an orphan stock review visible and rejects older mirrors without inventing stock',async()=>{
 const {ctx,rows}=database();const source=booking({id:'orphan-review',revision:4});
 const itemId=await ctx.db.insert('items',{name_canonical:'Sony FX3',qty:2,status:'active',is_marketing_only:false});
 const timing={version:1,currency:'GBP',dated:[{date:'2026-11-16',receivedPence:6500,refundedPence:0,count:1}],undated:{receivedPence:0,refundedPence:0,count:0}};
 const fact={id:source.id,revision:5,status:'pending_verification',rentalRevenue:moneyReceipt(6500),rentalCashTiming:timing};
 await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
 expect([...rows.values()].filter(r=>r.table==='website_stock_review_alerts')).toMatchObject([{bookingId:source.id,revision:5}]);
 const row=()=>[...rows.values()].find(r=>r.table==='reservations');expect(row()).toMatchObject({site_financial_only:true,site_stock_review:true,items:[],site_item_windows:[]});
 expect(row().start_date).toBeUndefined();expect(row().end_date).toBeUndefined();
 const stock=await loadStockSources(ctx as any);
 expect(stockForItem(stock,rows.get(itemId),{item_name:'Sony FX3',start_date:'2035-01-01',end_date:'2035-01-01',pickup_time:'10:00',return_time:'11:00'} as any).free_units).toBe(2);
 expect(realisedMonthRevenue([row()],'2026-11').netGbp).toBe(65);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[source],reconcile:false});
 expect(row().site_financial_only).toBe(true);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...source,revision:6}],reconcile:false});
 expect([...rows.values()].filter(r=>r.table==='reservations')).toHaveLength(1);
 expect(row().site_financial_only).toBeUndefined();
 expect([...rows.values()].filter(r=>r.table==='website_stock_review_alerts')).toHaveLength(0);
});

it('treats a stored cash receipt with reordered object keys as an unchanged replay',async()=>{
 const {ctx,rows}=database();
 const timing={version:1,currency:'GBP',dated:[{date:'2026-11-16',receivedPence:6500,refundedPence:0,count:1}],undated:{receivedPence:0,refundedPence:0,count:0}};
 const fact={id:'review-replay',revision:5,status:'pending_verification',rentalRevenue:moneyReceipt(6500),rentalCashTiming:timing};
 await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
 const receipt=[...rows.values()].find(r=>r.table==='website_cash_receipts');
 await ctx.db.patch(receipt._id,{timing:{dated:[{count:1,date:'2026-11-16',receivedPence:6500,refundedPence:0}],undated:{count:0,receivedPence:0,refundedPence:0}}});
 ctx.scheduler.runAfter.mockClear();
 expect(await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]})).toEqual({updated:0});
 expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
});

it('counts proven paid cash for a stale cancelled mirror without reactivating unconfirmed stock',async()=>{
 const {ctx,rows}=database();const source=booking({rentalRevenue:moneyReceipt(6500)});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[source],reconcile:false});
 const row=()=>[...rows.values()].find(r=>r.table==='reservations');
 await ctx.db.patch(row()._id,{status:'cancelled',is_obsolete:true,obsolete_reason:'renter_cancelled'});
 const timing={version:1,currency:'GBP',dated:[{date:'2026-11-16',receivedPence:6500,refundedPence:0,count:1}],undated:{receivedPence:0,refundedPence:0,count:0}};
 await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[{id:source.id,revision:2,status:'pending_verification',rentalRevenue:moneyReceipt(6500),rentalCashTiming:timing}]});
 expect(row()).toMatchObject({status:'cancelled',is_obsolete:true,booking_status:'pending_verification',site_stock_review:true,net_to_owner_gbp:65});
 expect(realisedMonthRevenue([row()],'2026-11').netGbp).toBe(65);
 expect((await loadStockSources(ctx as any)).reservations).toHaveLength(0);
});

it('polls stock-review financial facts through the same revision and stock fence as the push',async()=>{
 const {ctx,rows}=database();const source=booking({rentalRevenue:moneyReceipt(15100)});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[source],reconcile:false});
 const timing={version:1,currency:'GBP',dated:[{date:'2026-11-05',receivedPence:15100,refundedPence:1200,count:2}],undated:{receivedPence:0,refundedPence:0,count:0}};
 const fact={id:source.id,revision:2,status:'pending_verification',rentalRevenue:moneyReceipt(13900),rentalCashTiming:timing};
 vi.stubEnv('DBCINEMA_CONVEX_URL','https://website.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','fixture-token');
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'success',value:{authorized:true,bookings:[],stockReviewFinancial:[fact],isDone:true}})));
 const actionCtx={...ctx,runMutation:async(ref:unknown,args:any)=>getFunctionName(ref as any).endsWith('upsertStockReviewFinancialBatch')
   ? invoke(upsertStockReviewFinancialBatch,ctx,args) : invoke(upsertSiteBookingsBatch,ctx,args)};
 expect(await invoke(syncDbcinemaWeb,actionCtx,{})).toMatchObject({ok:true});
 const saved=[...rows.values()].find(r=>r.table==='reservations');expect(saved).toMatchObject({status:'confirmed',site_stock_review:true,net_to_owner_gbp:139});
 expect(realisedMonthRevenue([saved],'2026-11').netGbp).toBe(139);
});

it('isolates an old conflicting revision while syncing sibling bookings and financial reviews',async()=>{
 vi.stubEnv('DBCINEMA_CONVEX_URL','https://website.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','fixture-token');
 const facts=[{id:'review',revision:4,status:'pending_verification',rentalRevenue:moneyReceipt(6500)}];
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'success',value:{authorized:true,
   bookings:[booking({id:'good-1'}),booking({id:'old-conflict'}),booking({id:'good-2'})],stockReviewFinancial:facts,isDone:true}})));
 const accepted:string[]=[];let reviewApplied=false;
 const ctx={runMutation:vi.fn(async(ref:unknown,args:any)=>{
   if(getFunctionName(ref as any).endsWith('upsertStockReviewFinancialBatch')){reviewApplied=true;return {updated:1}}
   if(args.bookings.some((b:any)=>b.id==='old-conflict'))throw Error('Conflicting website rental revision');
   accepted.push(...args.bookings.map((b:any)=>b.id));return {upserted:args.bookings.length,mapped_units:0,unmapped_units:0};
 })};
 expect(await invoke(syncDbcinemaWeb,ctx,{})).toMatchObject({ok:true,upserted:2,conflicting_revisions:1});
 expect(accepted).toEqual(['good-1','good-2']);expect(reviewApplied).toBe(true);
});

it('upgrades only an exact unchanged legacy projection at the same source revision',async()=>{
 const {ctx,rows}=database();const b=booking({verification:verification(),rentalRevenue:moneyReceipt(9000)});await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
 const saved=[...rows.values()].find(r=>r.table==='reservations');
 const oldFields=legacyRevenueFields(saved,b);delete oldFields.revenue_date;oldFields.status='confirmed';delete oldFields.order_step;
 await ctx.db.patch(saved._id,{site_projection_version:undefined,status:'confirmed',order_step:undefined,poll_hash:computePollHash(JSON.stringify(oldFields))});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...b,total:999}],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
 expect(rows.get(saved._id)).toMatchObject({status:'pending_review',site_projection_version:7,site_revision:1});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...b,verification:verification({status:'verified',archiveReady:true,approved:true})}],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
});


it('upgrades the documents-only approval projection without changing source revision or bypassing the conflict fence',async()=>{
 const {ctx,rows}=database();const old=verification({status:'verified',archiveReady:true,securityReady:false,approved:false});const b=booking({verification:old});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});const row=()=>[...rows.values()].find(r=>r.table==='reservations');expect(row()).toMatchObject({status:'pending_review',site_projection_version:7});
 const current={...b,verification:{...old,documentsApproved:true}};
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...current,total:999}],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[current],reconcile:false});expect(row()).toMatchObject({status:'confirmed',site_projection_version:7,site_revision:1});
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...current,verification:{...current.verification,documentsApproved:false}}],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
});

it('removes only a proven legacy session redaction from a cancelled booking without accepting unrelated changes',async()=>{
 const {ctx,rows}=database();
 const old=verification({documentsApproved:false,archiveReady:false,approved:false,sessionId:'old-private-session'});
 const b=booking({status:'cancelled',verification:old});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
 const row=()=>[...rows.values()].find(r=>r.table==='reservations');
 const prior=legacyRevenueFields(row(),b,6);
 await ctx.db.patch(row()._id,{...prior,site_rental_revenue:undefined,poll_hash:computePollHash(JSON.stringify(prior))});
 const redacted={...b,verification:{...old,sessionId:null}};
 await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[{...redacted,total:999}],reconcile:false})).rejects.toThrow('Conflicting website rental revision');
 expect(row().site_verification.sessionId).toBe('old-private-session');
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[redacted],reconcile:false});
 expect(row()).toMatchObject({status:'cancelled',is_obsolete:true,site_revision:1,site_verification:{sessionId:null,approved:false}});
 expect(realisedMonthRevenue([row()],'2035-01').netGbp).toBe(0);
});

it('stores a paid website booking month separately from its future hire month and refreshes Lifetime Revenue', async()=>{
 const {ctx,rows}=database();
 const paymentAt=Date.UTC(2026,10,19,12);
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({start:Date.UTC(2026,11,12),end:Date.UTC(2026,11,13),checkoutPaidAt:paymentAt})],reconcile:false});
 const row=[...rows.values()].find(r=>r.table==='reservations');
 expect(row).toMatchObject({start_date:'2026-12-12',revenue_date:'2026-11-19',booking_status:'confirmed'});
  expect(ctx.scheduler.runAfter.mock.calls.filter((call) => call[0] === 0)).toHaveLength(2);
  expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(0,expect.anything(),{});
  expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(10 * 60 * 1000,expect.anything(),{});
});


it('imports legacy not-required cancellation history without granting verification or collection approval',async()=>{
 const {ctx,rows}=database();const legacy=verification({status:'not_required'});
 await invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({id:'legacy-cancelled',status:'cancelled',verification:legacy}),booking({id:'legacy-paid',verification:legacy})],reconcile:false});
 const cancelled=[...rows.values()].find(r=>r.hygglo_order_id==='legacy-cancelled');const paid=[...rows.values()].find(r=>r.hygglo_order_id==='legacy-paid');
 expect(cancelled).toMatchObject({status:'cancelled',is_obsolete:true,site_verification:{status:'not_required',approved:false}});
 expect(paid).toMatchObject({status:'pending_review',order_step:'VERIFIED'});expect(realisedMonthRevenue([paid],'2035-01','dbcinema_web').netGbp).toBe(0);expect(queueNotificationEvents).not.toHaveBeenCalled();
 for(const flag of ['approved','documentsApproved'])await expect(invoke(upsertSiteBookingsBatch,ctx,{bookings:[booking({revision:2,verification:{...legacy,archiveReady:true,[flag]:true}})],reconcile:false})).rejects.toThrow(/Inconsistent website/);
});

describe('cross-backend truth fixes (website rentals in Rental Manager)',()=>{
 afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
 const start=Date.UTC(2035,0,12,9),end=Date.UTC(2035,0,12,18);
 it('keys each website item photo hint by its own item and never labels an item with a kit shot',async()=>{
  const {ctx,rows}=database();
  const fx3=await ctx.db.insert('items',{name_canonical:'Sony FX3',image_url:'https://img.example.invalid/fx3.jpg'});
  const lens=await ctx.db.insert('items',{name_canonical:'Sony GM 24-70mm f2.8',image_url:'https://img.example.invalid/2470.jpg'});
  const tripod=await ctx.db.insert('items',{name_canonical:'Small rig tripod',image_url:'https://img.example.invalid/tripod.jpg'});
  const w=(id:string,listingId:string)=>({rmv2ItemId:id,listingId,qty:1,start,end});
  const b=booking({lineItems:[
   {listingId:'kit',title:'FX3 + 24-70 kit',qty:1,units:[],imageUrl:'https://dbcinemarentals.com/kit.jpg'},
   {listingId:'tripod',title:'Tripod',qty:1,units:[],imageUrl:'https://dbcinemarentals.com/tripod-listing.jpg'}],
   physicalReservations:[w(fx3,'kit'),w(lens,'kit'),w(tripod,'tripod')]});
  await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
  const row=()=>[...rows.values()].find(r=>r.table==='reservations');
  const expected={[fx3]:'https://img.example.invalid/fx3.jpg',[lens]:'https://img.example.invalid/2470.jpg',[tripod]:'https://dbcinemarentals.com/tripod-listing.jpg'};
  expect(Object.fromEntries(row().image_hints.map((h:any)=>[h.item_id,h.image_url]))).toEqual(expected);
  // Hashed fields keep catalogue photos, so saved same-revision mirrors never conflict.
  expect([...row().photos_urls].sort()).toEqual(['https://img.example.invalid/2470.jpg','https://img.example.invalid/fx3.jpg','https://img.example.invalid/tripod.jpg']);
  // An existing legacy row (name-keyed hints) gets item-keyed hints on an unchanged replay.
  await ctx.db.patch(row()._id,{image_hints:[{item_name:'Sony FX3',item_name_normalised:'sonyfx3',image_url:'https://img.example.invalid/fx3.jpg',source:'manual_override',captured_at:1}]});
  const replay=await invoke(upsertSiteBookingsBatch,ctx,{bookings:[b],reconcile:false});
  expect(replay.receipts[0]).toMatchObject({outcome:'unchanged'});
  expect(Object.fromEntries(row().image_hints.map((h:any)=>[h.item_id,h.image_url]))).toEqual(expected);
 });
 it('skips one malformed booking and one malformed review fact while syncing every other row',async()=>{
  vi.stubEnv('DBCINEMA_CONVEX_URL','https://website.example.invalid');vi.stubEnv('DBCINEMA_ADMIN_TOKEN','fixture-token');
  const {ctx,rows}=database();
  const id=await ctx.db.insert('items',{name_canonical:'Sony FX3'});
  const ok=(bid:string)=>booking({id:bid,physicalReservations:[{rmv2ItemId:id,qty:1,start,end}]});
  const malformed=booking({id:'malformed',physicalReservations:[{rmv2ItemId:'missing-item',qty:1,start,end}]});
  const facts=[{id:'bad-fact',revision:0,status:'pending_verification'},{id:'review-ok',revision:3,status:'pending_verification',rentalRevenue:moneyReceipt(6500)}];
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({status:'success',value:{authorized:true,bookings:[ok('a'),malformed,ok('b'),ok('c')],stockReviewFinancial:facts,isDone:true}})));
  const actionCtx={...ctx,runMutation:async(ref:unknown,args:any)=>getFunctionName(ref as any).endsWith('upsertStockReviewFinancialBatch')
   ? invoke(upsertStockReviewFinancialBatch,ctx,args) : invoke(upsertSiteBookingsBatch,ctx,args)};
  const result=await invoke(syncDbcinemaWeb,actionCtx,{});
  // (The in-memory fixture is not transactional, so the upserted count is not asserted.)
  expect(result).toMatchObject({ok:true,failed_bookings:2,conflicting_revisions:0});
  expect(result.failures.map((f:any)=>f.id)).toEqual(['malformed','bad-fact']);
  expect([...rows.values()].filter(r=>r.table==='reservations').map(r=>r.hygglo_order_id).sort()).toEqual(['a','b','c','review-ok']);
 });
 it('replaces a same-revision money-only placeholder with the paid allocation and keeps it on later money-only polls',async()=>{
  const {ctx,rows}=database();
  const id=await ctx.db.insert('items',{name_canonical:'Sony A7 V',image_url:'https://img.example.invalid/a7v.jpg'});
  const fact={id:'paid-pending',revision:4,status:'pending_verification',rentalRevenue:moneyReceipt(18300)};
  await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
  const row=()=>[...rows.values()].find(r=>r.table==='reservations'&&r.hygglo_order_id==='paid-pending');
  expect(row()).toMatchObject({site_financial_only:true,site_item_windows:[]});
  const full=booking({id:'paid-pending',revision:4,status:'pending_verification',checkoutPaidAt:Date.UTC(2026,11,17),verification:verification(),rentalRevenue:moneyReceipt(18300),
   physicalReservations:[{rmv2ItemId:id,qty:1,start:Date.UTC(2035,0,22,10),end:Date.UTC(2035,0,25,18)}]});
  const res=await invoke(upsertSiteBookingsBatch,ctx,{bookings:[full],reconcile:false});
  expect(res.receipts[0]).toMatchObject({bookingId:'paid-pending',outcome:'applied'});
  expect(row()).toMatchObject({status:'pending_review',site_revision:4});expect(row().site_financial_only).toBeUndefined();
  expect(row().site_item_windows).toHaveLength(1);
  expect([...rows.values()].filter(r=>r.table==='website_stock_review_alerts')).toHaveLength(0);
  await invoke(upsertStockReviewFinancialBatch,ctx,{facts:[fact]});
  expect(row().site_item_windows).toHaveLength(1);expect(row().site_stock_review).toBeUndefined();
  expect((await invoke(upsertSiteBookingsBatch,ctx,{bookings:[full],reconcile:false})).receipts[0]).toMatchObject({outcome:'unchanged'});
 });
});
