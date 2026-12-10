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

  describe("sabit nesne kimliği (içe aktarılan Instagram medyası)", () => {
    const ID = `ig-${"0123456789abcdef".repeat(2)}`;

    it("geçerli kimlikte yol deterministiktir ve kullanıcı önekiyle başlar", async () => {
      const first = await (await call({ purpose: "brand-1/video", size: 20 * MB, mime: "video/mp4", objectId: ID })).json();
      const second = await (await call({ purpose: "brand-1/video", size: 20 * MB, mime: "video/mp4", objectId: ID })).json();
      expect(first.path).toBe(`user-1/brand-1/video/${ID}.mp4`);
      expect(second.path).toBe(first.path);
    });

    it("yol her zaman OTURUM sahibine aittir; aynı kimlik başka kullanıcıda başka yoldur", async () => {
      auth.result = { ok: true, userId: "user-2" };
      const json = await (await call({ purpose: "brand-1/video", size: MB, mime: "video/mp4", objectId: ID, userId: "user-1", path: `user-1/brand-1/video/${ID}.mp4` })).json();
      expect(json.path).toBe(`user-2/brand-1/video/${ID}.mp4`);
    });

    it("uzantı istemciden değil doğrulanan MIME'dan gelir", async () => {
      expect((await (await call({ purpose: "b/video", size: MB, mime: "video/webm", objectId: ID })).json()).path).toBe(`user-1/b/video/${ID}.webm`);
      expect((await (await call({ purpose: "b/video", size: MB, mime: "video/quicktime", objectId: ID })).json()).path).toBe(`user-1/b/video/${ID}.mp4`);
    });

    it("biçime uymayan her kimlik 400 ile reddedilir (rastgele yola sessizce düşülmez)", async () => {
      const bad: unknown[] = [
        "", null, 0, 42, true, [], [ID], {}, { toString: "x" },
        "ig-", `ig-${"a".repeat(31)}`, `ig-${"a".repeat(33)}`, `ig-${"a".repeat(64)}`, `ig-${"A".repeat(32)}`, `ig-${"g".repeat(32)}`,
        `IG-${"a".repeat(32)}`, "a".repeat(35), `xig-${"a".repeat(32)}`,
        `../${ID}`, `${ID}/..`, `${ID}/x`, `x/${ID}`, `${ID}.mp4`, `${ID}%2f..`, `${ID}\\x`, `${ID}\n`, `\n${ID}`, ` ${ID}`, `${ID}\u0000`,
        `ig-${"a".repeat(30)}..`, `ig-${"а".repeat(32)}`,
      ];
      for (const objectId of bad) {
        const res = await call({ purpose: "brand-1/video", size: MB, mime: "video/mp4", objectId });
        expect(res.status, JSON.stringify(objectId)).toBe(400);
        expect((await res.json()).path).toBeUndefined();
      }
    });

    it("geçerli kimlik güvensiz amaçla, aşırı boyutla veya oturumsuz kullanılamaz", async () => {
      expect((await call({ purpose: "../victim/video", size: MB, mime: "video/mp4", objectId: ID })).status).toBe(400);
      expect((await call({ purpose: "brand-1/../../victim", size: MB, mime: "video/mp4", objectId: ID })).status).toBe(400);
      expect((await call({ purpose: "brand-1/video", size: 51 * MB, mime: "video/mp4", objectId: ID })).status).toBe(400);
      expect((await call({ purpose: "brand-1/video", size: MB, mime: "text/html", objectId: ID })).status).toBe(400);
      auth.result = { ok: false, status: 401, error: "Oturum gerekli." };
      expect((await call({ purpose: "brand-1/video", size: MB, mime: "video/mp4", objectId: ID })).status).toBe(401);
    });

    it("gövde dizi ise alanlar okunmaz", async () => {
      expect((await call([{ purpose: "b/video", size: MB, mime: "video/mp4" }])).status).toBe(400);
    });
  });
});
