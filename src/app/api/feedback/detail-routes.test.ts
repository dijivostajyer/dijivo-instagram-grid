import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `feedback/[id]` (GET, PATCH) ve `feedback/read` (POST) rotaları (B9-C: rota düzeyinde test yoktu).
 * Mock: gerçek Supabase/ağ YOK. İş mantığı `feedback-center-server`da ayrıca test edilir; burada kimlik doğrulaması,
 * kullanıcı kimliğinin işleyiciye iletilmesi ve hata gizliliği sınanır.
 */
const mocks = vi.hoisted(() => ({
  auth: { ok: true as boolean, userId: "user-1", status: 401, error: "Bu işlem için giriş yapın." },
  detail: vi.fn(),
  workflow: vi.fn(),
  markRead: vi.fn(),
}));

vi.mock("@/lib/server-auth", () => ({
  authenticateRequest: async () => (mocks.auth.ok ? { ok: true, userId: mocks.auth.userId } : { ok: false, status: mocks.auth.status, error: mocks.auth.error }),
}));
vi.mock("@/lib/feedback-center-supabase", () => ({ SupabaseFeedbackCenterDriver: class {} }));
vi.mock("@/lib/feedback-center-server", () => ({
  getFeedbackCenterDetail: (...args: unknown[]) => mocks.detail(...args),
  handleWorkflowUpdate: (...args: unknown[]) => mocks.workflow(...args),
  handleMarkRead: (...args: unknown[]) => mocks.markRead(...args),
}));

import { GET as detailGet, PATCH as detailPatch } from "./[id]/route";
import { POST as readPost } from "./read/route";

const ctx = { params: Promise.resolve({ id: "fb-1" }) };
const req = (method: string, body?: unknown) => new Request("http://localhost/api/feedback/x", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

beforeEach(() => {
  mocks.auth = { ok: true, userId: "user-1", status: 401, error: "Bu işlem için giriş yapın." };
  mocks.detail.mockReset(); mocks.workflow.mockReset(); mocks.markRead.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("feedback/[id] ve feedback/read: kimlik doğrulaması", () => {
  it("oturum yoksa üç işleyici de 401 döner ve iş mantığına HİÇ gidilmez", async () => {
    mocks.auth = { ok: false, userId: "", status: 401, error: "Bu işlem için giriş yapın." };
    expect((await detailGet(req("GET"), ctx)).status).toBe(401);
    expect((await detailPatch(req("PATCH", {}), ctx)).status).toBe(401);
    expect((await readPost(req("POST", {}))).status).toBe(401);
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.workflow).not.toHaveBeenCalled();
    expect(mocks.markRead).not.toHaveBeenCalled();
  });

  it("sunucu yapılandırması eksikse (503) aynı durum kodu iletilir; iş mantığı çağrılmaz", async () => {
    mocks.auth = { ok: false, userId: "", status: 503, error: "Sunucu Supabase yapılandırması eksik." };
    expect((await detailGet(req("GET"), ctx)).status).toBe(503);
    expect(mocks.detail).not.toHaveBeenCalled();
  });
});

describe("feedback/[id] ve feedback/read: işleyici sözleşmesi", () => {
  it("GET: kullanıcı kimliği ve id işleyiciye iletilir; bulunamazsa 404; bulunursa no-store", async () => {
    mocks.detail.mockResolvedValueOnce(null);
    expect((await detailGet(req("GET"), ctx)).status).toBe(404);
    expect(mocks.detail).toHaveBeenCalledWith("user-1", "fb-1", expect.anything());
    mocks.detail.mockResolvedValueOnce({ id: "fb-1" });
    const found = await detailGet(req("GET"), ctx);
    expect(found.status).toBe(200);
    expect(found.headers.get("Cache-Control")).toBe("no-store");
  });

  it("PATCH ve read: gövde işleyiciye aynen iletilir, işleyicinin durum kodu döner (kullanıcı kimliği istemciden ALINMAZ)", async () => {
    mocks.workflow.mockResolvedValueOnce({ status: 200, body: { ok: true } });
    expect((await detailPatch(req("PATCH", { status: "done", userId: "user-9" }), ctx)).status).toBe(200);
    expect(mocks.workflow).toHaveBeenCalledWith("user-1", "fb-1", { status: "done", userId: "user-9" }, expect.anything());
    mocks.markRead.mockResolvedValueOnce({ status: 400, body: { error: "Geçersiz" } });
    expect((await readPost(req("POST", { ids: "x" }))).status).toBe(400);
    expect(mocks.markRead).toHaveBeenCalledWith("user-1", { ids: "x" }, expect.anything());
  });

  it("bozuk JSON gövde işleyiciye null olarak gider (çökme yok)", async () => {
    mocks.markRead.mockResolvedValueOnce({ status: 400, body: { error: "Geçersiz" } });
    const bad = new Request("http://localhost/api/feedback/read", { method: "POST", body: "{bozuk" });
    expect((await readPost(bad)).status).toBe(400);
    expect(mocks.markRead).toHaveBeenCalledWith("user-1", null, expect.anything());
  });

  it("işleyici istisna fırlatırsa 500 genel mesaj; iç hata ayrıntısı sızmaz", async () => {
    mocks.detail.mockRejectedValueOnce(new Error("postgres://gizli-host baglanti hatasi"));
    mocks.workflow.mockRejectedValueOnce(new Error("gizli-host"));
    mocks.markRead.mockRejectedValueOnce(new Error("gizli-host"));
    for (const response of [await detailGet(req("GET"), ctx), await detailPatch(req("PATCH", {}), ctx), await readPost(req("POST", {}))]) {
      expect(response.status).toBe(500);
      expect(JSON.stringify(await response.json())).not.toContain("gizli-host");
    }
  });
});
