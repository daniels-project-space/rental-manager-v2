import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ send: vi.fn(), create: vi.fn(), edit: vi.fn(), client: vi.fn(), render: vi.fn() }));
vi.mock("@/mastra/lib/r2-client", () => ({ getR2: async () => ({ s3: { send: m.send }, bucket: "synthetic" }) }));
vi.mock("@/lib/render/compose", () => ({ renderFromSource: m.render }));
vi.mock("@/lib/hygglo/listings", () => ({
  isAllowedAccount: (account: string) => account === "leo",
  listingClient: m.client, createListing: m.create, editListing: m.edit,
  listMine: vi.fn(), getItem: vi.fn(), categories: vi.fn(), locations: vi.fn(), setOpeningTimes: vi.fn(), slim: vi.fn(),
}));
import { PATCH, POST } from "./[...path]/route";

const valid = { name: "Fixture", categoryId: 1, prices: [{ days: 1, price: 40, pricePerDay: 40 }] };
const post = (body: unknown) => new NextRequest("https://example.invalid/api/listings/leo/item", { method: "POST", body: JSON.stringify(body) });
const context = { params: Promise.resolve({ path: ["leo", "item"] }) };
beforeEach(() => { vi.clearAllMocks(); m.client.mockReturnValue({}); m.create.mockResolvedValue({ ok: true, id: 7 });
  m.send.mockResolvedValue({ Body: { transformToByteArray: async () => Uint8Array.from([1, 2, 3]) } }); });

describe("listing source-image paid render containment", () => {
  it("fails closed before rendering, storage or provider creation", async () => {
    const res = await POST(post({ ...valid, sourceImageUrl: "https://example.invalid/image.png" }), context);
    expect(res.status).toBe(503); expect(await res.json()).toMatchObject({ error: "source_image_render_unavailable" });
    expect(m.render).not.toHaveBeenCalled(); expect(m.send).not.toHaveBeenCalled(); expect(m.client).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
  });
  it.each([false, true])("preserves R2 creation and source precedence when both are present: %s", async (withSource) => {
    const res = await POST(post({ ...valid, r2Key: "synthetic.png", ...(withSource ? { sourceImageUrl: "https://example.invalid/image.png" } : {}) }), context);
    expect(res.status).toBe(200); expect(await res.json()).toEqual({ ok: true, id: 7 });
    expect(m.send).toHaveBeenCalledOnce(); expect(m.create).toHaveBeenCalledOnce(); expect(m.render).not.toHaveBeenCalled();
  });
  it.each([false, true])("preserves R2 image and listing fields with isPublished=%s", async (isPublished) => {
    const res = await POST(post({ ...valid, description: "Fixture description", valuation: 120, isPublished,
      r2Key: "synthetic.png", sourceImageUrl: "https://example.invalid/image.png" }), context);
    expect(res.status).toBe(200);
    expect(m.create).toHaveBeenCalledWith(expect.anything(), { ...valid, description: "Fixture description", valuation: 120,
      isPublished, pngBytes: Buffer.from([1, 2, 3]) });
    expect(m.send).toHaveBeenCalledOnce(); expect(m.render).not.toHaveBeenCalled();
  });
  it("retains existing invalid-body and missing-image behavior", async () => {
    expect((await POST(post({}), context)).status).toBe(400);
    expect((await POST(post(valid), context)).status).toBe(400);
    expect(m.send).not.toHaveBeenCalled(); expect(m.create).not.toHaveBeenCalled();
  });
  it("leaves listing edits routed to the existing writer", async () => {
    m.edit.mockResolvedValue({ ok: true, id: "9" });
    const req = new NextRequest("https://example.invalid/api/listings/leo/item/9", { method: "PATCH", body: JSON.stringify({ name: "Changed" }) });
    const res = await PATCH(req, { params: Promise.resolve({ path: ["leo", "item", "9"] }) });
    expect(await res.json()).toEqual({ ok: true, id: "9" }); expect(m.edit).toHaveBeenCalledOnce();
  });
});
