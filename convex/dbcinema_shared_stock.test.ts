import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./auth", () => ({ authComponent: { registerRoutes: vi.fn() }, createAuth: vi.fn() }));
import schema from "./schema";
import http from "./http";
import { dispatch, acquireStockClaim, releasePreparedStockClaim } from "./dbcinema_shared_stock";
import { loadStockSources, stockForItem, stockOccupancyForItem } from "./lib/renter_stock";

const start = Date.UTC(2035, 0, 1, 10);
const returnAt = start + 8 * 60 * 60 * 1000;
const lines = [{ itemId: "camera", start, returnAt, quantity: 1 }];
const acquire = (requestId: string, items = lines, bookingId?: string) => ({ operation: "acquire", args: { requestId, items, ...(bookingId ? { bookingId } : {}) } });
const handler = (definition: unknown) => (definition as { _handler: (ctx: any, args: any) => Promise<any> })._handler;

function fixture() {
  const names = ["items", "reservations", "hygglo_product_index", "listing_resolution_override", "insurance_claims", "owner_unavailability", "vacation_periods", "storefront_checkout_stock", "dbcinema_shared_stock_claims", "dbcinema_shared_stock_authority_state", "dbcinema_shared_stock_booking_releases", "stock_input_cache_state", "stock_input_cache_blobs", "hygglo_products", "online_listings"];
  const tables: Record<string, any[]> = Object.fromEntries(names.map(name => [name, []]));
  tables.items.push({ _id: "camera", _creationTime: 1, name_canonical: "Sony FX3", name_input: "Sony FX3", slug: "sony-fx3", kind: "camera_body", unit_kind: "unit", status: "active", qty: 1, is_marketing_only: false, aliases: [], created_at: 1, updated_at: 1 });
  let serial = 1;
  const indexes: Record<string, string[]> = {
    by_key: ["key"], by_holds_stock: ["holds_stock"], by_request_id: ["request_id"], by_booking_id: ["booking_id"], by_event_id: ["event_id"],
    by_status: ["status"], by_status_end_date: ["status", "end_date"], by_status_return_date: ["status", "return_date"], by_account_status: ["account_slug", "status"],
    by_active_start: ["is_active", "start_date"], by_account_product: ["account_slug", "product_id"],
  };
  const db: any = {
    query(table: string) {
      let filters: Array<(row: any) => boolean> = [], index = "";
      const query: any = {
        withIndex(name: string, build?: (range: any) => unknown) {
          index = name; filters = [];
          const range = {
            eq(key: string, value: unknown) { filters.push(row => row[key] === value); return range; },
            gte(key: string, value: any) { filters.push(row => row[key] >= value); return range; },
            gt(key: string, value: any) { filters.push(row => row[key] > value); return range; },
            lte(key: string, value: any) { filters.push(row => row[key] <= value); return range; },
          };
          build?.(range); return query;
        },
        async collect() { return structuredClone((tables[table] ?? []).filter(row => filters.every(filter => filter(row)))); },
        async take(limit: number) { return (await query.collect()).slice(0, limit); },
        async first() { return (await query.collect())[0] ?? null; },
        async unique() { const rows = await query.collect(); if (rows.length > 1) throw Error(`duplicate ${table}.${index}`); return rows[0] ?? null; },
      };
      return query;
    },
    normalizeId(table: string, id: string) { return tables[table]?.some(row => row._id === id) ? id : null; },
    async get(id: string) { return structuredClone(Object.values(tables).flat().find((row: any) => row._id === id) ?? null); },
    async insert(table: string, value: any) {
      const validator = schema.tables[table as keyof typeof schema.tables].validator as any;
      const row = { ...structuredClone(value), _id: `${table}:${serial}`, _creationTime: serial++ };
      tables[table].push(row); return row._id;
    },
    async patch(id: string, patch: any) {
      const table = Object.keys(tables).find(name => tables[name].some(row => row._id === id));
      if (!table) throw Error("missing row");
      const row = tables[table].find(value => value._id === id);
      for (const [key, value] of Object.entries(structuredClone(patch))) if (value === undefined) delete row[key]; else row[key] = value;
    },
  };
  const ctx: any = { db };
  const scheduled: unknown[][] = [];
  const newContext = () => ({ db, scheduler: { async runAfter(...args: unknown[]) { scheduled.push(args); return "job"; } } });
  let tail = Promise.resolve();
  const transact = (work: () => Promise<any>) => {
    const next = tail.then(work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
  const send = (request: any) => transact(() => handler(dispatch)(newContext(), { request }));
  return { tables, db, ctx, scheduled, send, transact, newContext };
}

afterEach(() => vi.unstubAllEnvs());

describe("Manager shared stock claim authority", () => {
  it("acquires idempotently, rejects a changed replay, and releases only before execution including renter decline", async () => {
    const f = fixture();
    const first = await f.send(acquire("claim-one"));
    expect(first).toMatchObject({ status: "confirmed", result: { state: "prepared", replayed: false } });
    expect(await f.send(acquire("claim-one"))).toMatchObject({ status: "confirmed", result: { state: "prepared", replayed: true } });
    expect(await f.send(acquire("claim-one", [{ ...lines[0], quantity: 2 }]))).toMatchObject({ status: "request_conflict" });
    const declined = { operation: "releasePrepared", args: { id: "claim-one", fingerprint: first.result.fingerprint, reason: "renter_declined_before_execution" } };
    expect(await f.send(declined)).toMatchObject({ status: "confirmed", result: { state: "released", replayed: false } });
    expect(await f.send(declined)).toMatchObject({ status: "confirmed", result: { state: "released", replayed: true } });
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ status: "released", holds_stock: false, release_reason: "renter_declined_before_execution" });
    expect((await f.send(acquire("claim-retry"))).status).toBe("confirmed");
  });

  it("invalidates the cached public stock projection only when an active claim changes", async () => {
    const f = fixture();
    f.tables.stock_input_cache_state.push({ _id: "stock-inputs", key: "inputs:v1", revision: 1, ready_revision: 1, enabled: true, queued: false, job_token: 0, attempts: 0, updated_at: 1 });
    const first = await f.send(acquire("cached-claim"));
    expect(first.status).toBe("confirmed");
    expect(f.tables.stock_input_cache_state[0]).toMatchObject({ revision: 2, queued: true, job_token: 1 });
    expect(f.scheduled).toHaveLength(1);
    expect(await f.send(acquire("cached-claim"))).toMatchObject({ status: "confirmed", result: { replayed: true } });
    expect(f.tables.stock_input_cache_state[0].revision).toBe(2);
    await f.send({ operation: "releasePrepared", args: { id: "cached-claim", fingerprint: first.result.fingerprint, reason: "withdrawn_before_execution" } });
    expect(f.tables.stock_input_cache_state[0]).toMatchObject({ revision: 3, ready_revision: 1, queued: true });
    expect(f.scheduled).toHaveLength(1);
    expect(f.scheduled[0][0]).toBe(5_000);
  });

  it("serializes competing claims for the last unit and reserves that stock in ordinary Manager availability reads", async () => {
    const f = fixture();
    const [left, right] = await Promise.all([f.send(acquire("competing-left")), f.send(acquire("competing-right"))]);
    const sourcesAfter = await loadStockSources(f.ctx);
    expect(stockOccupancyForItem(sourcesAfter, sourcesAfter.items[0], { item_name: "Sony FX3", start_date: "2035-01-01", end_date: "2035-01-01" })).toHaveLength(1);
    expect([left, right].filter(value => value.status === "confirmed")).toHaveLength(1);
    expect([left, right].filter(value => value.status === "capacity_conflict")).toHaveLength(1);
    expect(f.tables.dbcinema_shared_stock_authority_state[0].revision).toBe(2);
    const sources = await loadStockSources(f.ctx);
    expect(stockForItem(sources, sources.items[0], { item_name: "Sony FX3", start_date: "2035-01-01", end_date: "2035-01-01", pickup_time: "10:00", return_time: "18:00" }).available).toBe(false);
  });

  it("paid pending verification and the later acquire path share one reservation, and release is replay-safe", async () => {
    const f = fixture();
    const bookingId = "booking-paid-pending";
    const args = { requestId: `booking_${bookingId}`, bookingId, bookingRevision: 7, verificationState: "pending", paymentEvidence: { status: "succeeded", paymentIntentId: "pi_test_only", paidAt: start - 1000 }, items: lines };
    const paid = await f.send({ operation: "acquirePaidBooking", args });
    expect(paid).toMatchObject({ status: "confirmed", result: { operation: "acquirePaidBooking", outcome: "execution_started", holdsStock: true, replayed: false } });
    expect(await f.send({ operation: "acquirePaidBooking", args })).toMatchObject({ status: "confirmed", result: { replayed: true, holdsStock: true } });
    expect(await f.send(acquire(args.requestId))).toMatchObject({ status: "confirmed", result: { state: "execution_started", replayed: true, fingerprint: paid.result.fingerprint } });
    const release = { operation: "releaseBooking", args: { bookingId, bookingRevision: 8, eventId: "booking_paid_pending_8_booking_cancelled", reason: "booking_cancelled" } };
    expect(await f.send(release)).toMatchObject({ status: "confirmed", result: { releasedClaims: 1, idempotent: false } });
    expect(await f.send(release)).toMatchObject({ status: "confirmed", result: { releasedClaims: 1, idempotent: true } });
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ status: "released", holds_stock: false, booking_id: bookingId });
  });

  it("advances the same paid stock hold without accepting a changed receipt, window or stale release", async () => {
    const f = fixture();
    const bookingId = "paid-booking-advance";
    const args = { requestId: `booking_${bookingId}`, bookingId, bookingRevision: 7, verificationState: "pending", paymentEvidence: { status: "succeeded", paymentIntentId: "pi_test_only", paidAt: start - 1000 }, items: lines };
    const paid = (changes: Partial<typeof args> = {}) => ({ operation: "acquirePaidBooking", args: { ...args, ...changes } });
    const first = await f.send(paid());
    const release = (revision: number) => ({ operation: "releaseBooking", args: { bookingId, bookingRevision: revision, eventId: `release-${revision}`, reason: "booking_returned" } });
    const [advance, staleRelease] = await Promise.all([f.send(paid({ bookingRevision: 9 })), f.send(release(8))]);
    expect(advance).toMatchObject({ status: "confirmed", result: { outcome: "execution_started", holdsStock: true, replayed: true, fingerprint: first.result.fingerprint } });
    expect(staleRelease).toMatchObject({ status: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims).toHaveLength(1);
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ booking_revision: 9, holds_stock: true });
    expect(await f.send(paid({ bookingRevision: 9 }))).toEqual(advance);
    expect(await f.send(paid())).toMatchObject({ status: "request_conflict" });
    expect(await f.send(paid({ bookingRevision: 10, paymentEvidence: { ...args.paymentEvidence, paidAt: start - 2000 } }))).toMatchObject({ status: "request_conflict" });
    expect(await f.send(paid({ bookingRevision: 10, paymentEvidence: { ...args.paymentEvidence, paymentIntentId: "pi_changed" } }))).toMatchObject({ status: "request_conflict" });
    expect(await f.send(paid({ bookingRevision: 10, items: [{ ...lines[0], returnAt: returnAt + 3600000 }] }))).toMatchObject({ status: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ booking_revision: 9, holds_stock: true });
    expect(await f.send(release(10))).toMatchObject({ status: "confirmed", result: { releasedClaims: 1 } });
    expect(await f.send(paid({ bookingRevision: 11 }))).toMatchObject({ status: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ status: "released", holds_stock: false });
  });

  it("does not create a delayed paid stock claim after a terminal release found no existing claim", async () => {
    const f = fixture();
    const bookingId = "paid-after-terminal";
    const [release, paid] = await Promise.all([
      f.send({ operation: "releaseBooking", args: { bookingId, bookingRevision: 9, eventId: "terminal-release", reason: "booking_cancelled" } }),
      f.send({ operation: "acquirePaidBooking", args: { requestId: `booking_${bookingId}`, bookingId, bookingRevision: 8, verificationState: "pending", paymentEvidence: { status: "succeeded", paymentIntentId: "pi_test_only", paidAt: start - 1000 }, items: lines } }),
    ]);
    expect(release).toMatchObject({ status: "confirmed", result: { releasedClaims: 0 } });
    expect(paid).toMatchObject({ status: "request_conflict" });
    expect(await f.send(acquire("linked-after-release", lines, bookingId))).toMatchObject({ status: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims).toHaveLength(0);
  });

  it("persists route booking IDs and rejects a paid-booking replay bound to a different booking", async () => {
    const f = fixture();
    f.tables.items[0].qty = 2;
    const route = http.lookup("/dbcinema/shared-stock", "POST")?.[0] as unknown as {
      _handler: (
        ctx: { runMutation: (reference: unknown, args: { request: { operation: string; args: Record<string, unknown> } }) => Promise<unknown> },
        request: Request,
      ) => Promise<Response>;
    };
    expect(route).toBeTruthy();
    const secret = "synthetic-manager-secret-123456789012345";
    vi.stubEnv("DBCINEMA_SHARED_STOCK_SECRET", secret);
    vi.stubEnv("DBCINEMA_SHARED_STOCK_ENABLED", "true");
    vi.stubEnv("SHARED_STOCK_AUTHORITY_EXPERIMENTAL", "true");
    const runMutation = vi.fn(async (_reference: unknown, { request }: { request: { operation: string; args: Record<string, unknown> } }) =>
      f.transact(() => handler(dispatch)(f.newContext(), { request })));
    const post = (operation: string, args: Record<string, unknown>) => route._handler(
      { runMutation },
      new Request("https://manager.convex.site/dbcinema/shared-stock", {
        method: "POST",
        headers: { "x-shared-stock-token": secret, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, operation, args }),
      }),
    );

    const ordinaryBookingId = "route-booking-123";
    const ordinaryResponse = await post("acquire", { requestId: "route-acquire-123", bookingId: ordinaryBookingId, items: lines });
    expect(ordinaryResponse.status).toBe(200);
    expect(f.tables.dbcinema_shared_stock_claims[0]).toMatchObject({ request_id: "route-acquire-123", booking_id: ordinaryBookingId });

    const paidBookingId = "paid-booking-456";
    const paidArgs = {
      requestId: `booking_${paidBookingId}`, bookingId: paidBookingId, bookingRevision: 7, verificationState: "pending",
      paymentEvidence: { status: "succeeded", paymentIntentId: "pi_test_only", paidAt: start - 1000 }, items: lines,
    };
    expect(await f.send({ operation: "acquirePaidBooking", args: paidArgs })).toMatchObject({ status: "confirmed" });
    expect(f.tables.dbcinema_shared_stock_claims[1]).toMatchObject({ booking_id: paidBookingId, operation: "acquirePaidBooking" });

    const advancedPaidReplay = await post("acquirePaidBooking", { ...paidArgs, bookingRevision: 8 });
    expect(advancedPaidReplay.status).toBe(200);
    expect(await advancedPaidReplay.json()).toMatchObject({
      version: 1, ok: true, operation: "acquirePaidBooking", bookingId: paidBookingId, requestId: paidArgs.requestId,
      outcome: "execution_started", holdsStock: true, replayed: true, executionKey: `booking_execution_${paidBookingId}`,
    });

    const matchingReplay = await post("acquire", { requestId: paidArgs.requestId, bookingId: paidBookingId, items: lines });
    expect(matchingReplay.status).toBe(200);
    const mismatchedReplay = await post("acquire", { requestId: paidArgs.requestId, bookingId: "different-booking-789", items: lines });
    expect(mismatchedReplay.status).toBe(409);
    expect(await mismatchedReplay.json()).toMatchObject({ error: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims[1]).toMatchObject({ booking_id: paidBookingId, operation: "acquirePaidBooking", status: "execution_started", holds_stock: true });
  });

  it("counts a paid claim once when its exact pending-verification reservation is mirrored", async () => {
    const f = fixture();
    f.tables.items[0].qty = 2;
    const bookingId = "mirrored-paid-booking";
    const paid = await f.send({ operation: "acquirePaidBooking", args: {
      requestId: `booking_${bookingId}`, bookingId, bookingRevision: 1, verificationState: "pending",
      paymentEvidence: { status: "succeeded", paymentIntentId: "pi_mirror_test", paidAt: start - 1000 }, items: lines,
    } });
    f.tables.reservations.push({
      _id: "mirrored-reservation", _creationTime: 50, status: "pending_review", account_slug: "dbcinema_web", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", order_step: "VERIFIED",
      site_item_windows: [{ item_id: "camera", start, end: returnAt + 3600000, qty: 1, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 }],
    });
    const sources = await loadStockSources(f.ctx);
    expect(stockForItem(sources, sources.items[0], { item_name: "Sony FX3", start_date: "2035-01-01", end_date: "2035-01-01", pickup_time: "10:00", return_time: "18:00" })).toMatchObject({ free_units: 1, available: true });
    expect(paid).toMatchObject({ status: "confirmed", result: { outcome: "execution_started", holdsStock: true } });
  });

  it("rechecks an existing paid claim after its exact reservation is mirrored", async () => {
    const f = fixture(), bookingId = "mirror-recheck";
    const paid = await f.send({ operation: "acquirePaidBooking", args: {
      requestId: `booking_${bookingId}`, bookingId, bookingRevision: 1, verificationState: "pending",
      paymentEvidence: { status: "succeeded", paymentIntentId: "pi_mirror_recheck_test", paidAt: start - 1000 }, items: lines,
    } });
    f.tables.reservations.push({ _id: "mirror-recheck-row", _creationTime: 50, status: "pending_review", account_slug: "dbcinema_web", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", order_step: "VERIFIED",
      site_item_windows: [{ item_id: "camera", start, end: returnAt + 3600000, qty: 1, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 }] });
    expect(await f.send({operation:"checkExecution",args:{id:`booking_${bookingId}`,fingerprint:paid.result.fingerprint,executionKey:`booking_execution_${bookingId}`}})).toMatchObject({status:"confirmed"});
    f.tables.reservations.push({ _id: "other-booking", _creationTime: 51, status: "confirmed", account_slug: "other-provider", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", resolved_items: [{ item_id: "camera", qty: 1 }] });
    expect(await f.send({operation:"checkExecution",args:{id:`booking_${bookingId}`,fingerprint:paid.result.fingerprint,executionKey:`booking_execution_${bookingId}`}})).toMatchObject({status:"capacity_conflict"});
  });

  it("retains extra mirrored reservation units during a paid claim recheck", async () => {
    const f = fixture(), bookingId = "mirror-extra";
    const paid = await f.send({ operation: "acquirePaidBooking", args: {
      requestId: `booking_${bookingId}`, bookingId, bookingRevision: 1, verificationState: "pending",
      paymentEvidence: { status: "succeeded", paymentIntentId: "pi_mirror_extra_test", paidAt: start - 1000 }, items: lines,
    } });
    f.tables.reservations.push({ _id: "mirror-extra-row", _creationTime: 50, status: "pending_review", account_slug: "dbcinema_web", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", order_step: "VERIFIED",
      site_item_windows: [{ item_id: "camera", start, end: returnAt + 3600000, qty: 2, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 }] });
    expect(await f.send({operation:"checkExecution",args:{id:`booking_${bookingId}`,fingerprint:paid.result.fingerprint,executionKey:`booking_execution_${bookingId}`}})).toMatchObject({status:"capacity_conflict"});
  });

  it("does not assign one mirrored reservation to two active claims", async () => {
    const f = fixture(), bookingId = "ambiguous-mirror";
    f.tables.items[0].qty = 2;
    const first = await f.send(acquire("ambiguous-one", lines, bookingId));
    expect(await f.send(acquire("ambiguous-two", lines, bookingId))).toMatchObject({status:"confirmed"});
    f.tables.reservations.push({ _id: "ambiguous-row", _creationTime: 50, status: "pending_review", account_slug: "dbcinema_web", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", order_step: "VERIFIED",
      site_item_windows: [{ item_id: "camera", start, end: returnAt + 3600000, qty: 1, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 }] });
    expect(await f.send({operation:"beginExecution",args:{id:"ambiguous-one",fingerprint:first.result.fingerprint,executionKey:"ambiguous-execution"}})).toMatchObject({status:"capacity_conflict"});
  });

  it.each([1, 2])("retains website reservation copies before matching a claim (second quantity %s)", async secondQty => {
    const f = fixture(), bookingId = "duplicate-mirror";
    f.tables.items[0].qty = 2;
    const paid = await f.send({ operation: "acquirePaidBooking", args: {
      requestId: `booking_${bookingId}`, bookingId, bookingRevision: 1, verificationState: "pending",
      paymentEvidence: { status: "succeeded", paymentIntentId: "pi_duplicate_test", paidAt: start - 1000 }, items: lines,
    } });
    const mirror = { status: "pending_review", account_slug: "dbcinema_web", hygglo_order_id: bookingId,
      start_date: "2035-01-01", end_date: "2035-01-01", order_step: "VERIFIED" };
    const window = { item_id: "camera", start, end: returnAt + 3600000, endExclusive: true, stockWindowVersion: 2, turnaroundBufferMinutes: 60 };
    f.tables.reservations.push({ ...mirror, _id: "copy-one", _creationTime: 50, site_item_windows: [{...window,qty:1}] },
      { ...mirror, _id: "copy-two", _creationTime: 51, site_item_windows: [{...window,qty:secondQty}] },
      { _id: "other-booking", _creationTime: 52, status: "confirmed", account_slug: "other-provider", hygglo_order_id: "other-id",
        start_date: "2035-01-01", end_date: "2035-01-01", resolved_items: [{ item_id: "camera", qty: 1 }] });
    expect(await f.send({operation:"checkExecution",args:{id:`booking_${bookingId}`,fingerprint:paid.result.fingerprint,executionKey:`booking_execution_${bookingId}`}})).toMatchObject({status:"capacity_conflict"});
  });

  it("validates every claim revision before releasing any booking claim", async () => {
    const f = fixture();
    const later = [{ ...lines[0], start: start + 5 * 86400000, returnAt: returnAt + 5 * 86400000 }];
    await f.send(acquire("release-old", lines, "same-booking"));
    await f.db.patch(f.tables.dbcinema_shared_stock_claims[0]._id, { booking_revision: 1 });
    await f.send(acquire("release-new", later, "same-booking"));
    await f.db.patch(f.tables.dbcinema_shared_stock_claims[1]._id, { booking_revision: 9 });
    const result = await f.send({ operation: "releaseBooking", args: { bookingId: "same-booking", bookingRevision: 5, eventId: "same-booking-rev-5", reason: "booking_cancelled" } });
    expect(result).toMatchObject({ status: "request_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims.map(row => row.status)).toEqual(["prepared", "prepared"]);
    expect(f.tables.dbcinema_shared_stock_booking_releases).toHaveLength(0);
  });

  it("rechecks stock before execution and refuses a prepared-only release after execution starts", async () => {
    const f = fixture();
    const acquired = await f.send(acquire("execution-claim"));
    const execution = { id: "execution-claim", fingerprint: acquired.result.fingerprint, executionKey: "provider-execution-1" };
    expect(await f.send({ operation: "beginExecution", args: execution })).toMatchObject({ status: "confirmed", result: { state: "execution_started", replayed: false } });
    expect(await f.send({ operation: "beginExecution", args: execution })).toMatchObject({ status: "confirmed", result: { state: "execution_started", replayed: true } });
    expect(await f.send({ operation: "releasePrepared", args: { id: execution.id, fingerprint: execution.fingerprint, reason: "withdrawn_before_execution" } })).toMatchObject({ status: "not_found" });
    expect(await f.send({ operation: "beginExecution", args: { ...execution, executionKey: "different-execution" } })).toMatchObject({ status: "request_conflict" });
  });

  it.each(["beginExecution", "checkExecution"])("keeps unrelated provider reservations in %s capacity checks even when their ID matches the claim", async operation => {
    const f = fixture();
    const acquired = await f.send(acquire("collision-claim"));
    const execution = { id: "collision-claim", fingerprint: acquired.result.fingerprint, executionKey: "provider-execution-1" };
    if (operation === "checkExecution") expect(await f.send({ operation: "beginExecution", args: execution })).toMatchObject({ status: "confirmed" });
    f.tables.reservations.push({ _id: "provider-order", _creationTime: 50, status: "confirmed", account_slug: "other-provider", hygglo_order_id: "collision-claim",
      start_date: "2035-01-01", end_date: "2035-01-01", resolved_items: [{ item_id: "camera", qty: 1 }] });
    expect(await f.send({ operation, args: execution })).toMatchObject({ status: "capacity_conflict" });
    expect(f.tables.dbcinema_shared_stock_claims[0].status).toBe(operation === "checkExecution" ? "execution_started" : "prepared");
  });

  it("keeps the authority disabled by default and authenticates before calling its internal mutation", async () => {
    const route = http.lookup("/dbcinema/shared-stock", "POST")?.[0] as any;
    expect(route).toBeTruthy();
    vi.stubEnv("DBCINEMA_SHARED_STOCK_SECRET", "synthetic-manager-secret-123456789012345");
    const runMutation = vi.fn(async () => ({ status: "confirmed", result: { state: "prepared", replayed: false, requestId: "route-request", fingerprint: "fingerprint" } }));
    const makeRequest = (token: string) => new Request("https://manager.convex.site/dbcinema/shared-stock", { method: "POST", headers: { "x-shared-stock-token": token, "content-type": "application/json" }, body: JSON.stringify({ version: 1, operation: "acquire", args: { requestId: "route-request", items: lines } }) });
    expect((await route._handler({ runMutation }, makeRequest("wrong"))).status).toBe(401);
    expect(runMutation).not.toHaveBeenCalled();
    expect((await route._handler({ runMutation }, makeRequest("synthetic-manager-secret-123456789012345"))).status).toBe(503);
    expect(runMutation).not.toHaveBeenCalled();
    vi.stubEnv("DBCINEMA_SHARED_STOCK_ENABLED", "true");
    vi.stubEnv("SHARED_STOCK_AUTHORITY_EXPERIMENTAL", "true");
    expect((await route._handler({ runMutation }, makeRequest("synthetic-manager-secret-123456789012345"))).status).toBe(200);
    expect(runMutation).toHaveBeenCalledTimes(1);
  });
});
