import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./auth", () => ({ authComponent: { registerRoutes: vi.fn(), safeGetAuthUser: vi.fn() }, createAuth: vi.fn() }));

import http from "./http";
import {
  hmThreadRead, read, parseRequest, assertAllowlisted, redactMessageText, renterFirstName,
  RESPONSE_KEYS, PENDING_WINDOW_MS,
} from "./hm_thread_read";
import { getFunctionName } from "convex/server";

const TOKEN = "thread-token-0123456789abcdef0123456789abcdef";
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const ENDPOINT = "https://fixture.convex.site/hygglo-manager/thread-read";
const PII_KEYS = [
  "phone", "email", "address", "renter_name", "renterName", "display_name", "sender_name", "full_name", "fullName",
  "hygglo_user_id", "renter_id", "notes", "note", "payment", "payments", "card", "iban", "raw", "secret", "token",
  "password", "passport", "document", "image_url", "photos_urls", "body_text", "ai_draft_text", "loc_street", "loc_zip",
  "gross_paid_gbp", "account_slug", "surname",
];
const LEAKS = [
  "Lovelace", "Patel", "Rivera", "Morgan", "ada.lovelace@private.example", "nina@private.example", "07700900123", "+447700900999",
  "10 Secret Street", "SW1A 1AA", "4111111111111111", "GB29NWBK60161331926819", "sk_live_threadreadsecret",
  "https://cdn.example/passport.jpg", "RAW_PROVIDER_PAYLOAD", "DRAFT_SECRET_TEXT", "PRIVATE_NOTE",
  "SECRET_RENTER_NAME", "SYSTEM_STATUS_SECRET", "CROSS_ACCOUNT_BODY", "INQUIRY_ITEM_SHOULD_NOT_LEAK", "user-998877", "424242",
];
const HIDDEN_THREADS = ["DIOGO_ONLY_TEXT", "DBCINEMA_OK", "WEB_ONLY_TEXT", "ANSWERED_BODY", "DISMISSED_BODY", "STALE_BODY", "PROBE_BODY", "STAMP_LIES_OLDER"];

const request = (body: unknown, token: string | null = TOKEN, method = "POST") => new Request(ENDPOINT, {
  method,
  headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : { "content-type": "application/json" },
  body: method === "GET" || method === "HEAD" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
});
const invoke = (ctx: unknown, req: Request) => (hmThreadRead as any)._handler(ctx, req);
const enable = () => {
  vi.stubEnv("HM_THREAD_READ_TOKEN_SHA256", `${"0".repeat(64)},${DIGEST}`);
  vi.stubEnv("HM_THREAD_READ_ENABLED", "true");
};
afterEach(() => vi.unstubAllEnvs());

function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach(entry => keysOf(entry, out));
  else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      out.add(key);
      keysOf(entry, out);
    }
  }
  return out;
}

function fakeDb(rows: Record<string, any[]>) {
  return { query: (table: string) => {
    let values = [...(rows[table] ?? [])];
    const q: any = {
      withIndex: (_name: string, fn?: (b: any) => any) => {
        const b: any = {
          eq: (k: string, v: unknown) => { values = values.filter(r => r[k] === v); return b; },
          gte: (k: string, v: number) => { values = values.filter(r => typeof r[k] === "number" && r[k] >= v); return b; },
        };
        if (fn) fn(b);
        return q;
      },
      collect: async () => values, first: async () => values[0] ?? null, take: async (n: number) => values.slice(0, n),
    };
    return q;
  } };
}

const now = Date.now();
const message = (over: Record<string, unknown>) => ({
  account_slug: "leo", sender: "renter", fetched_at: now, _creationTime: now, ...over,
});
const conversation = (over: Record<string, unknown>) => ({
  last_sender: "renter", last_msg_at: now, last_renter_msg_at: now, created_at: now, ...over,
});

function fixtureRows() {
  return {
    conversations: [
      conversation({ thread_id: "1002001", account_slug: "leo", ai_draft_text: "DRAFT_SECRET_TEXT", notes: "PRIVATE_NOTE",
        email: "ada.lovelace@private.example", phone: "07700900123", inquiry_image_url: "https://cdn.example/passport.jpg",
        inquiry_items: [{ name: "INQUIRY_ITEM_SHOULD_NOT_LEAK", qty: 1 }] }),
      conversation({ thread_id: "1002002", account_slug: "leo", last_renter_msg_at: now - 50_000 }),
      conversation({ thread_id: "1002003", last_renter_msg_at: now - 1_000, email: "nina@private.example", phone: "+447700900999" }),
      conversation({ thread_id: "1002004", account_slug: "diogo" }),
      conversation({ thread_id: "1002005", account_slug: "dbcinema" }),
      conversation({ thread_id: "1002006", account_slug: "dbcinema_web" }),
      conversation({ thread_id: "1002007", account_slug: "leo", last_sender: "owner" }),
      conversation({ thread_id: "1002008", account_slug: "leo", dismissed_at: now, last_renter_msg_at: now - 1_000 }),
      conversation({ thread_id: "1002009", account_slug: "leo", last_msg_at: now - PENDING_WINDOW_MS - 60_000 }),
      conversation({ thread_id: "__probe__1002010", account_slug: "leo" }),
      conversation({ thread_id: "1002011", account_slug: "leo" }),
    ],
    hygglo_messages: [
      message({ thread_id: "1002001", message_id: "m1", sender: "owner", sender_name: "Leo", hygglo_sent_at: now - 3_000,
        body_text: "Hello Lovelace, the FX3 is free.", raw: "RAW_PROVIDER_PAYLOAD" }),
      message({ thread_id: "1002001", message_id: "m2", sender: "renter", sender_name: "Ada Lovelace", hygglo_sent_at: now - 2_000,
        body_text: "Hi, I am Ada Lovelace. Email ada.lovelace@private.example or 07700900123. Pickup SW1A 1AA. Card 4111111111111111. Ref sk_live_threadreadsecret.",
        raw: "RAW_PROVIDER_PAYLOAD" }),
      message({ thread_id: "1002001", message_id: "m3", sender: "system", hygglo_sent_at: now - 1_500, body_text: "SYSTEM_STATUS_SECRET" }),
      message({ thread_id: "1002001", message_id: "m4", sender: "renter", account_slug: "diogo", hygglo_sent_at: now - 1_000, body_text: "CROSS_ACCOUNT_BODY" }),
      message({ thread_id: "1002002", message_id: "e1", sender: "renter", sender_name: "Sam Rivera", hygglo_sent_at: now - 50_000, body_text: "Earlier FX3 question" }),
      message({ thread_id: "1002003", message_id: "n1", sender: "renter", sender_name: "Nina Patel", account_slug: "leo", hygglo_sent_at: now - 1_000, body_text: "Can I collect the lens?" }),
      message({ thread_id: "1002004", message_id: "d1", account_slug: "diogo", sender_name: "Diogo Client", hygglo_sent_at: now - 500, body_text: "DIOGO_ONLY_TEXT" }),
      message({ thread_id: "1002005", message_id: "c1", account_slug: "dbcinema", sender_name: "Casey Morgan", hygglo_sent_at: now - 400, body_text: "DBCINEMA_OK" }),
      message({ thread_id: "1002006", message_id: "w1", account_slug: "dbcinema_web", sender_name: "Web User", hygglo_sent_at: now - 300, body_text: "WEB_ONLY_TEXT" }),
      message({ thread_id: "1002007", message_id: "a1", sender: "owner", hygglo_sent_at: now - 100, body_text: "ANSWERED_BODY" }),
      message({ thread_id: "1002008", message_id: "x1", sender_name: "Ada Lovelace", hygglo_sent_at: now - 1_000, body_text: "DISMISSED_BODY" }),
      message({ thread_id: "1002009", message_id: "s1", sender_name: "Ada Lovelace", hygglo_sent_at: now - PENDING_WINDOW_MS - 60_000, body_text: "STALE_BODY" }),
      message({ thread_id: "__probe__1002010", message_id: "p1", sender_name: "Probe User", hygglo_sent_at: now, body_text: "PROBE_BODY" }),
      message({ thread_id: "1002011", message_id: "o1", sender: "owner", hygglo_sent_at: now - 100, body_text: "owner already replied" }),
      message({ thread_id: "1002011", message_id: "o2", sender: "renter", sender_name: "Ada Lovelace", hygglo_sent_at: now - 200, body_text: "STAMP_LIES_OLDER" }),
    ],
    reservations: [
      { hygglo_order_id: "1002003", account_slug: "leo", is_obsolete: false, renter_name: "SECRET_RENTER_NAME",
        email: "nina@private.example", phone: "+447700900999", loc_street: "10 Secret Street", loc_zip: "SW1A 1AA",
        gross_paid_gbp: 424242, hygglo_user_id: "user-998877", iban: "GB29NWBK60161331926819" },
    ],
    renters: [
      { display_name: "SECRET_RENTER_NAME", email: "nina@private.example", phone: "+447700900999", hygglo_user_id: "user-998877" },
    ],
  };
}

function assertPrivate(payload: unknown) {
  const keys = [...keysOf(payload)];
  expect(keys.every(key => RESPONSE_KEYS.has(key))).toBe(true);
  expect(keys.filter(key => PII_KEYS.includes(key))).toEqual([]);
  const text = JSON.stringify(payload);
  for (const leak of LEAKS) expect(text).not.toContain(leak);
  expect(() => assertAllowlisted((payload as { value?: unknown }).value ?? payload)).not.toThrow();
}

describe("source safety", () => {
  it("contains no write capability and uses its own token", () => {
    const source = readFileSync(new URL("./hm_thread_read.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/mutation/i);
    expect(source).not.toMatch(/runAction|scheduler|internalAction|\baction\(/);
    expect(source).not.toMatch(/\.(insert|patch|replace|delete)\(/);
    expect(source).not.toMatch(/\bfetch\(/);
    expect(source).not.toMatch(/HM_STOCK_READ/);
    expect(source).toMatch(/HM_THREAD_READ_TOKEN_SHA256/);
    expect(source).toMatch(/HM_THREAD_READ_ENABLED/);
    expect(source).toMatch(/internalQuery\(/);
  });
});

describe("redaction", () => {
  it("keeps the first name token and strips contact, payment, and later name tokens", () => {
    expect(renterFirstName("Ada Lovelace")).toBe("Ada");
    expect(renterFirstName("  José Silva ")).toBe("José");
    expect(renterFirstName("ada@private.example")).toBeNull();
    expect(renterFirstName("07700900123 Ada")).toBeNull();
    const text = redactMessageText(
      "Hi, I am Ada Lovelace. Email ada.lovelace@private.example or 07700900123. Pickup SW1A 1AA. Card 4111111111111111. Ref sk_live_threadreadsecret. Order 1234567 on 2027-01-20 costs £80.",
      ["Ada Lovelace"],
    );
    expect(text).toBe("Hi, I am Ada [redacted]. Email [redacted] or [redacted]. Pickup [redacted]. Card [redacted]. Ref [redacted]. Order 1234567 on 2027-01-20 costs £80.");
    expect(text).not.toContain("Lovelace");
  });
});

describe("POST /hygglo-manager/thread-read", () => {
  it("is routed for POST and rejects every other method with 405", async () => {
    expect(http.lookup("/hygglo-manager/thread-read", "POST")?.[0]).toBe(hmThreadRead);
    const runQuery = vi.fn();
    enable();
    for (const method of ["GET", "PUT", "DELETE", "OPTIONS", "PATCH"] as const) {
      expect(http.lookup("/hygglo-manager/thread-read", method)?.[0]).toBe(hmThreadRead);
      const res = await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }, TOKEN, method));
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect(await res.json()).toEqual({ version: 1, status: "error", error: "method_not_allowed" });
    }
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("returns 401 without its own token, before configuration or the kill switch", async () => {
    const runQuery = vi.fn();
    for (const setup of [() => {}, enable, () => vi.stubEnv("HM_THREAD_READ_TOKEN_SHA256", DIGEST)]) {
      vi.unstubAllEnvs(); setup();
      expect((await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }, null))).status).toBe(401);
    }
    enable();
    vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", DIGEST);
    vi.stubEnv("HM_STOCK_READ_ENABLED", "true");
    for (const token of ["wrong", "x".repeat(64), DIGEST]) {
      expect((await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }, token))).status).toBe(401);
    }
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("fails closed when unconfigured and honours the kill switch", async () => {
    const runQuery = vi.fn();
    vi.stubEnv("HM_THREAD_READ_TOKEN_SHA256", "");
    expect((await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }))).status).toBe(503);
    for (const flag of ["", "false", "TRUE", "1"]) {
      vi.stubEnv("HM_THREAD_READ_TOKEN_SHA256", DIGEST);
      vi.stubEnv("HM_THREAD_READ_ENABLED", flag);
      const res = await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe("disabled");
    }
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("rejects an extra key without reading", async () => {
    enable();
    const runQuery = vi.fn();
    const res = await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo", email: "ada@private.example" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_request");
    expect(runQuery).not.toHaveBeenCalled();
  });

  it.each([
    "not json", [], { op: "pending", account: "leo" }, { version: 1, op: "dump", account: "leo" },
    { version: 1, op: "pending", account: "vertus" }, { version: 1, op: "pending", account: "dbcinema_web" },
    { version: 1, op: "pending", account: "leo", threadId: "1002001" },
    { version: 1, op: "thread", account: "leo" },
    { version: 1, op: "thread", account: "leo", threadId: "__probe__1002010" },
    { version: 1, op: "thread", account: "leo", threadId: "../renters" },
  ])("rejects %j without reading", async body => {
    enable();
    const runQuery = vi.fn();
    expect((await invoke({ runQuery }, request(body))).status).toBe(400);
    expect(runQuery).not.toHaveBeenCalled();
  });

  it("bounds the body and hides source errors", async () => {
    enable();
    expect((await invoke({ runQuery: vi.fn() }, request("x".repeat(3000)))).status).toBe(413);
    const res = await invoke({ runQuery: async () => { throw Error("PRIVATE SOURCE DETAIL"); } }, request({ version: 1, op: "pending", account: "leo" }));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("PRIVATE");
  });

  it("refuses to return a response that carries a forbidden key", async () => {
    enable();
    const res = await invoke({ runQuery: async () => ({ op: "pending", account: "leo", threads: [], email: "ada@private.example" }) }, request({ version: 1, op: "pending", account: "leo" }));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("ada@private.example");
  });

  it("dispatches only the internal read query, once, with validated args", async () => {
    enable();
    const runQuery = vi.fn(async () => ({ op: "pending", account: "diogo", threads: [], truncated: false }));
    const res = await invoke({ runQuery }, request({ version: 1, op: "pending", account: "diogo" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(runQuery).toHaveBeenCalledTimes(1);
    const [ref, args] = runQuery.mock.calls[0] as unknown as [any, any];
    expect(getFunctionName(ref)).toBe("hm_thread_read:read");
    expect(args).toEqual({ op: "pending", account: "diogo" });
    assertPrivate(await res.json());
  });
});

describe("internal read query", () => {
  const run = (args: any) => (read as any)._handler({ db: fakeDb(fixtureRows()) }, args);

  it("returns only that account's pending inbound threads, with allowlisted keys and no PII", async () => {
    const value = await run({ op: "pending", account: "leo" });
    assertPrivate(value);
    expect(value.truncated).toBe(false);
    expect(value.threads.map((thread: any) => thread.threadId)).toEqual(["1002003", "1002001", "1002002"]);
    const main = value.threads.find((thread: any) => thread.threadId === "1002001");
    expect(main.renterFirstName).toBe("Ada");
    expect(main.messages.map((entry: any) => entry.sender)).toEqual(["owner", "renter"]);
    expect(main.messages[0].text).toBe("Hello [redacted], the FX3 is free.");
    expect(main.messages[1].text).toBe("Hi, I am Ada [redacted]. Email [redacted] or [redacted]. Pickup [redacted]. Card [redacted]. Ref [redacted].");
    expect(main.messagesTruncated).toBe(false);
    const named = value.threads.find((thread: any) => thread.threadId === "1002003");
    expect(named).toMatchObject({ renterFirstName: "Nina", messages: [{ text: "Can I collect the lens?", sender: "renter" }] });
    expect(value.threads.find((thread: any) => thread.threadId === "1002002").renterFirstName).toBe("Sam");
    const text = JSON.stringify(value);
    for (const hidden of HIDDEN_THREADS) expect(text).not.toContain(hidden);
  });

  it("keeps diogo and dbcinema on their own accounts", async () => {
    const diogo = await run({ op: "pending", account: "diogo" });
    const cinema = await run({ op: "pending", account: "dbcinema" });
    expect(diogo.threads.map((thread: any) => thread.threadId)).toEqual(["1002004"]);
    expect(diogo.threads[0].renterFirstName).toBe("Diogo");
    expect(cinema.threads.map((thread: any) => thread.threadId)).toEqual(["1002005"]);
    expect(cinema.threads[0].renterFirstName).toBe("Casey");
    assertPrivate(diogo);
    assertPrivate(cinema);
    expect(JSON.stringify(diogo)).toContain("DIOGO_ONLY_TEXT");
    expect(JSON.stringify(cinema)).toContain("DBCINEMA_OK");
    expect(JSON.stringify(diogo)).not.toContain("DBCINEMA_OK");
    expect(JSON.stringify(cinema)).not.toContain("DIOGO_ONLY_TEXT");
  });

  it("reads one pending thread and returns null for anything that is not pending inbound on that account", async () => {
    const own = await run({ op: "thread", account: "leo", threadId: "1002001" });
    expect(own.thread.threadId).toBe("1002001");
    expect(own.thread.renterFirstName).toBe("Ada");
    for (const threadId of ["1002004", "1002006", "1002007", "1002008", "1002009", "1002011"]) {
      expect((await run({ op: "thread", account: "leo", threadId })).thread).toBeNull();
    }
    assertPrivate(own);
  });

  it("parseRequest never forwards unknown keys", () => {
    expect(parseRequest({ version: 1, op: "pending", account: "leo" })).toEqual({ args: { op: "pending", account: "leo" } });
    expect(parseRequest({ version: 1, op: "thread", account: "dbcinema", threadId: "1002005" })).toEqual({
      args: { op: "thread", account: "dbcinema", threadId: "1002005" },
    });
    expect(parseRequest({ version: 1, op: "pending", account: "leo", phone: "07700900123" })).toEqual({ error: "invalid_request" });
  });
});

describe("route allowlist over the live query", () => {
  it("returns 200 whose JSON keys are the allowlist and whose values contain no planted PII", async () => {
    enable();
    const db = fakeDb(fixtureRows());
    const runQuery = vi.fn(async (_ref: unknown, args: unknown) => (read as any)._handler({ db }, args));
    const res = await invoke({ runQuery }, request({ version: 1, op: "pending", account: "leo" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("success");
    assertPrivate(body);
    expect(body.value.threads).toHaveLength(3);
    expect(getFunctionName(runQuery.mock.calls[0][0] as never)).toBe("hm_thread_read:read");
  });
});
