import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./auth", () => ({ authComponent: { registerRoutes: vi.fn(), safeGetAuthUser: vi.fn() }, createAuth: vi.fn() }));
import http from "./http";
import { hmDraftWrite, hmDraftWriteMethodNotAllowed, parseRequest, write } from "./hm_draft_write";
import { getFunctionName } from "convex/server";

const TOKEN = "fixture-token-0123456789abcdef0123456789abcdef";
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
const NOW = Date.parse("2026-12-11T12:00:00Z");
const request = (body: unknown, token: string | null = TOKEN, method = "POST") => new Request("https://fixture.convex.site/hygglo-manager/draft-write", {
  method,
  headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : { "content-type": "application/json" },
  body: method === "GET" || method === "HEAD" ? undefined : typeof body === "string" ? body : JSON.stringify(body),
});
const invoke = (ctx: unknown, req: Request) => (hmDraftWrite as unknown as { _handler: (ctx: unknown, req: Request) => Promise<Response> })._handler(ctx, req);
const enable = () => { vi.stubEnv("HM_DRAFT_WRITE_TOKEN_SHA256", `${"0".repeat(64)},${DIGEST}`); vi.stubEnv("HM_DRAFT_WRITE_ENABLED", "true"); };
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

const payload = (patch: Record<string, unknown> = {}) => ({
  version: 1, account: "leo", thread_id: "thread1", last_inbound_message_id: "msg1",
  last_inbound_at: NOW, draft_text: "Happy to help with that weekend.", draft_intent: "GENERAL", ...patch,
});

function memoryDb() {
  const rows: Array<Record<string, unknown> & { _id: string; table: string }> = [];
  let serial = 0;
  const touched: string[] = [];
  const db = {
    query: (table: string) => {
      touched.push(table);
      let values = rows.filter((row) => row.table === table);
      const q: Record<string, unknown> = {
        withIndex: (_name: string, fn?: (b: { eq: (k: string, v: unknown) => unknown }) => unknown) => {
          const b = { eq: (k: string, v: unknown) => { values = values.filter((row) => row[k] === v); return b; } };
          if (fn) fn(b);
          return q;
        },
        take: async (n: number) => values.slice(0, n),
        collect: async () => values,
      };
      return q;
    },
    insert: async (table: string, value: Record<string, unknown>) => {
      touched.push(table);
      const _id = `${table}:${++serial}`;
      rows.push({ ...value, _id, table });
      return _id;
    },
    patch: async (id: string, value: Record<string, unknown>) => {
      const row = rows.find((candidate) => candidate._id === id);
      if (!row) throw new Error("missing");
      touched.push(row.table);
      Object.assign(row, value);
    },
  };
  return { db, rows, touched };
}

describe("source safety", () => {
  it("route file and its imports never import hygglo-write", () => {
    const root = path.resolve(new URL(".", import.meta.url).pathname, "..");
    const start = path.join(root, "convex/hm_draft_write.ts");
    const seen = new Set<string>();
    const pending = [start];
    const forbidden = /hygglo-write|sendManualRenterMessage|sendOrderMessage/;
    while (pending.length) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const specs: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const clause = node.importClause;
          const named = clause?.namedBindings;
          const typesOnly = !!clause && !clause.name && !!named && ts.isNamedImports(named) && named.elements.every((element) => element.isTypeOnly);
          if (!clause?.isTypeOnly && !typesOnly) {
            specs.push(node.moduleSpecifier.text);
            if (named && ts.isNamedImports(named)) {
              for (const element of named.elements) expect(element.name.text).not.toMatch(forbidden);
            }
          }
        }
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0])) {
          specs.push(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
      for (const spec of specs) {
        expect(spec).not.toMatch(forbidden);
        if (!spec.startsWith(".")) continue;
        const base = path.resolve(path.dirname(file), spec);
        const resolved = ["", ".ts", ".tsx", ".js", ".mjs"].map((ext) => base + ext).find((candidate) => {
          try { return readFileSync(candidate); } catch { return false; }
        });
        if (!resolved) throw new Error(`Unresolved import ${spec} from ${file}`);
        expect(resolved).not.toMatch(forbidden);
        if (!resolved.includes(`${path.sep}node_modules${path.sep}`) && !resolved.includes(`${path.sep}_generated${path.sep}`)) pending.push(resolved);
      }
    }
    expect(seen.has(start)).toBe(true);
  });
});

describe("POST /hygglo-manager/draft-write", () => {
  it("is routed as POST and every other method is 405", async () => {
    expect(http.lookup("/hygglo-manager/draft-write", "POST")?.[0]).toBe(hmDraftWrite);
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const) {
      const handler = http.lookup("/hygglo-manager/draft-write", method)?.[0];
      expect(handler).toBe(hmDraftWriteMethodNotAllowed);
      const res = await (handler as unknown as { _handler: (ctx: unknown, req: Request) => Promise<Response> })._handler({}, new Request("https://fixture.convex.site/hygglo-manager/draft-write", { method }));
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
      expect((await res.json()).error).toBe("method_not_allowed");
    }
  });

  it("returns 401 without its own token, before configuration or the kill switch", async () => {
    const runMutation = vi.fn();
    for (const setup of [() => {}, enable, () => vi.stubEnv("HM_DRAFT_WRITE_TOKEN_SHA256", DIGEST)]) {
      vi.unstubAllEnvs(); setup();
      expect((await invoke({ runMutation }, request(payload(), null))).status).toBe(401);
    }
    enable();
    vi.stubEnv("HM_STOCK_READ_TOKEN_SHA256", DIGEST);
    vi.stubEnv("HM_STOCK_READ_ENABLED", "true");
    for (const token of ["wrong", "x".repeat(64), DIGEST]) expect((await invoke({ runMutation }, request(payload(), token))).status).toBe(401);
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("fails closed when unconfigured and honours the kill switch", async () => {
    const runMutation = vi.fn();
    vi.stubEnv("HM_DRAFT_WRITE_TOKEN_SHA256", "");
    expect((await invoke({ runMutation }, request(payload()))).status).toBe(503);
    for (const flag of ["", "false", "TRUE", "1"]) {
      vi.stubEnv("HM_DRAFT_WRITE_TOKEN_SHA256", DIGEST);
      vi.stubEnv("HM_DRAFT_WRITE_ENABLED", flag);
      const res = await invoke({ runMutation }, request(payload()));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toBe("disabled");
    }
    expect(runMutation).not.toHaveBeenCalled();
  });

  it.each([
    "not json",
    [],
    { account: "leo" },
    { version: 1, account: "vertus", thread_id: "thread1", last_inbound_message_id: "msg1", last_inbound_at: NOW, draft_text: "Hi" },
    { version: 1, account: "leo", thread_id: "", last_inbound_message_id: "msg1", last_inbound_at: NOW, draft_text: "Hi" },
    { version: 1, account: "leo", thread_id: "thread1", last_inbound_message_id: "msg1", last_inbound_at: NOW, draft_text: "   " },
    { version: 1, account: "leo", thread_id: "thread1", last_inbound_message_id: "msg1", last_inbound_at: NOW, draft_text: "Hi", write: true },
    { version: 1, account: "leo", thread_id: "thread1", last_inbound_message_id: "msg1", last_inbound_at: NOW, draft_text: "Hi", draft_intent: "NOT_AN_INTENT" },
  ])("rejects %j without writing", async (body) => {
    enable();
    const runMutation = vi.fn();
    expect((await invoke({ runMutation }, request(body))).status).toBe(400);
    expect(runMutation).not.toHaveBeenCalled();
  });

  it("bounds the body and hides source errors", async () => {
    enable();
    expect((await invoke({ runMutation: vi.fn() }, request("x".repeat(MAX_BODY())))).status).toBe(413);
    const res = await invoke({ runMutation: async () => { throw new Error("PRIVATE SOURCE DETAIL"); } }, request(payload()));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("PRIVATE");
  });

  it("replaying the same payload twice keeps exactly one draft", async () => {
    enable();
    const memory = memoryDb();
    const runMutation = async (ref: unknown, args: unknown) => {
      expect(getFunctionName(ref as never)).toBe("hm_draft_write:write");
      return (write as unknown as { _handler: (ctx: unknown, args: unknown) => Promise<unknown> })._handler({ db: memory.db }, args);
    };
    const ctx = { runMutation, runQuery: () => { throw new Error("no read"); }, runAction: () => { throw new Error("no action"); } };
    const first = await invoke(ctx, request(payload()));
    const second = await invoke(ctx, request(payload({ draft_text: "A different replay must not insert." })));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((await first.json()).value.action).toBe("inserted");
    expect((await second.json()).value).toMatchObject({ action: "kept", superseded: 0 });
    expect(memory.rows).toHaveLength(1);
    expect(memory.rows[0]).toMatchObject({ table: "renter_bot_drafts", status: "pending", draft_text: payload().draft_text, generated_by: "hygglo-manager", account_slug: "leo" });
    expect(new Set(memory.touched)).toEqual(new Set(["renter_bot_drafts"]));
  });

  it("a newer inbound message supersedes older pending drafts on the same thread", async () => {
    enable();
    const memory = memoryDb();
    const run = (body: unknown) => invoke({
      runMutation: (_ref: unknown, args: unknown) => (write as unknown as { _handler: Function })._handler({ db: memory.db }, args),
    }, request(body));
    expect((await run(payload())).status).toBe(200);
    memory.rows.push({ _id: "renter_bot_drafts:sent", table: "renter_bot_drafts", thread_id: "thread1", account_slug: "leo", last_inbound_message_id: "msg-sent", status: "sent", draft_text: "already sent" });
    memory.rows.push({ _id: "renter_bot_drafts:other", table: "renter_bot_drafts", thread_id: "thread-other", account_slug: "diogo", last_inbound_message_id: "msg-other", status: "pending", draft_text: "other thread" });
    const next = await run(payload({ last_inbound_message_id: "msg2", draft_text: "Updated reply." }));
    expect(next.status).toBe(200);
    expect((await next.json()).value).toMatchObject({ action: "inserted", superseded: 1 });
    const byId = Object.fromEntries(memory.rows.map((row) => [row.last_inbound_message_id, row]));
    expect(byId.msg1.status).toBe("expired");
    expect(byId.msg2).toMatchObject({ status: "pending", draft_text: "Updated reply.", thread_id: "thread1" });
    expect(byId["msg-sent"].status).toBe("sent");
    expect(byId["msg-other"].status).toBe("pending");
    expect(memory.rows.filter((row) => row.status === "pending" && row.thread_id === "thread1")).toHaveLength(1);
  });

  it("parseRequest keeps only the draft fields", () => {
    const parsed = parseRequest(payload(), NOW);
    if (!("args" in parsed)) throw new Error("expected args");
    expect(parsed.args).toMatchObject({ account_slug: "leo", thread_id: "thread1", draft_intent: "GENERAL", needs_human: false });
    const human = parseRequest({ ...payload(), needs_human: true, draft_text: "", needs_human_reason: "complaint" }, NOW);
    if (!("args" in human)) throw new Error("expected args");
    expect(human.args).toMatchObject({ needs_human: true, draft_text: "" });
  });
});

function MAX_BODY() { return 13_000; }
