import { afterEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ render: vi.fn(), put: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/render/compose", () => ({ renderFromSource: m.render }));
vi.mock("@/mastra/lib/r2-client", () => ({ putPng: m.put }));
import { POST } from "./route";
const token = "fixture_secret_with_at_least_32_characters";
const payload = { account: "leo", sourceImageUrl: "https://example.test/image", title: "Camera", productId: "12" };
const request = (bearer?: string) => new Request("https://example.test/api/render", { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(payload) });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
describe("listing render service authorization", () => {
  it("rejects missing server configuration and anonymous or invalid credentials before paid work", async () => {
    vi.stubEnv("LISTING_RENDER_SERVICE_TOKEN", "");
    expect((await POST(request(token))).status).toBe(503);
    vi.stubEnv("LISTING_RENDER_SERVICE_TOKEN", token);
    expect((await POST(request())).status).toBe(401);
    expect((await POST(request("incorrect"))).status).toBe(401);
    expect(m.render).not.toHaveBeenCalled(); expect(m.put).not.toHaveBeenCalled();
  });
  it("allows a matching dedicated credential without changing the existing render behavior", async () => {
    vi.stubEnv("LISTING_RENDER_SERVICE_TOKEN", token);
    m.render.mockResolvedValue(Buffer.from("image")); m.put.mockResolvedValue(undefined);
    expect(await (await POST(request(token))).json()).toEqual({ ok: true, key: "rendered/leo/12.png", bytes: 5 });
    expect(m.render).toHaveBeenCalledOnce(); expect(m.put).toHaveBeenCalledOnce();
  });
});
