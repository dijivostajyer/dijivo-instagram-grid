import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  result: { ok: true, userId: "user-1" } as { ok: boolean; userId?: string; status?: number; error?: string },
}));
vi.mock("@/lib/server-auth", () => ({ authenticateRequest: async () => auth.result }));

import { POST } from "./route";

const MB = 1024 * 1024;
const call = (body: unknown) =>
  POST(new Request("http://localhost/api/media/upload-intent", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));

describe("POST /api/media/upload-intent", () => {
  beforeEach(() => {
    auth.result = { ok: true, userId: "user-1" };
  });

  it("oturumsuz istek 401 ile reddedilir", async () => {
    auth.result = { ok: false, status: 401, error: "Oturum gerekli." };
    const res = await call({ purpose: "b/video", size: MB * 10, mime: "video/mp4" });
    expect(res.status).toBe(401);
  });

  it("geçerli istekte yol kullanıcı kimliğiyle başlar", async () => {
    const res = await call({ purpose: "b/video", size: 43 * MB, mime: "video/mp4" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.path).toMatch(/^user-1\/b\/video\/[0-9a-f-]{36}\.mp4$/);
    expect(json.contentType).toBe("video/mp4");
  });

  it("MOV mp4 olarak etiketlenir", async () => {
    const json = await (await call({ purpose: "b/video", size: 20 * MB, mime: "video/quicktime" })).json();
    expect(json.contentType).toBe("video/mp4");
    expect(json.path.endsWith(".mp4")).toBe(true);
  });

  it("50 MB üstü, yol kaçışı, bozuk gövde ve geçersiz tür reddedilir", async () => {
    expect((await call({ purpose: "b/video", size: 51 * MB, mime: "video/mp4" })).status).toBe(400);
    expect((await call({ purpose: "b/video", size: 87 * MB, mime: "video/mp4" })).status).toBe(400);
    expect((await call({ purpose: "../x", size: MB, mime: "video/mp4" })).status).toBe(400);
    expect((await call({ purpose: "b", size: MB, mime: "application/pdf" })).status).toBe(400);
    expect((await call("not json")).status).toBe(400);
    expect((await call("x".repeat(3000))).status).toBe(413);
  });

  it("istemci başka kullanıcı yolu dayatamaz (path alanı yok sayılır)", async () => {
    const json = await (await call({ purpose: "b/video", size: MB, mime: "video/mp4", path: "victim/evil.mp4", userId: "victim" })).json();
    expect(json.path.startsWith("user-1/")).toBe(true);
  });
});
