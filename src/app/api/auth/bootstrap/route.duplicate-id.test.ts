import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B8: yinelenen kimlik (aynı `id` ile ikinci createUser) için GoTrue'un GERÇEK hata kodu canlıda ÖLÇÜLMEDİ
 * (B7: yalnız tek başarılı çağrı doğrulandı; ikinci kullanıcı oluşturmak yasaktı). Bu dosya, OLASI yanıt
 * biçimlerinin her biri için uygulamanın DAVRANIŞININ güvenli kaldığını gösterir. Gerçek SDK + SAHTE fetch:
 * SDK'nın hata yorumu gerçektir, SUNUCU yanıtları varsayımdır (gerçek entegrasyon kanıtı DEĞİL).
 */
const STAGING_REF = "yprmrkvikhijxznwvjni";
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const CLAIM = "22222222-2222-4222-8222-222222222222";
const PENDING = "11111111-1111-4111-8111-111111111111";

type Rec = { method: string; path: string; body: string | null };
const net = { requests: [] as Rec[], existing: false, createReply: null as null | (() => Response), lookupStatus: 200 };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const userJson = (id: string, email: string) => ({ id, aud: "authenticated", role: "authenticated", email, email_confirmed_at: "2026-01-01T00:00:00Z", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });

beforeEach(() => {
  net.requests = [];
  net.existing = false;
  net.lookupStatus = 200;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : String((input as Request).url ?? input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : null;
    net.requests.push({ method, path: url.pathname, body });
    const p = url.pathname;
    if (p.endsWith("/rpc/workspace_bootstrap_claim_acquire")) return json({ status: "acquired", claim_id: CLAIM, pending_user_id: PENDING, recovered: true });
    if (p.endsWith("/rpc/workspace_bootstrap_claim_record_pending")) return json({ status: "recorded" });
    if (p.endsWith("/rpc/workspace_bootstrap_claim_set_owner")) return json({ status: "owner_set" });
    if (p.endsWith("/rpc/workspace_bootstrap_claim_release")) return json({ status: "released" });
    if (method === "GET" && p === "/auth/v1/admin/users") return json({ users: [] });
    if (method === "GET" && p === `/auth/v1/admin/users/${PENDING}`) {
      // 1. çağrı (devralınan pending arama): kullanıcı YOK → akış aynı kimlikle createUser'a gider. Sonraki aramalar `existing` ile.
      return net.existing ? json(userJson(PENDING, "a@example.com")) : json({ code: 404, error_code: "user_not_found", msg: "nf" }, 404);
    }
    if (method === "POST" && p === "/auth/v1/admin/users") { net.existing = net.lookupStatus === 200; return net.createReply!(); }
    return json({ error: "beklenmeyen" }, 500);
  }));
  process.env.EXPECTED_SUPABASE_PROJECT_REF = STAGING_REF;
  process.env.SUPABASE_URL = STAGING_URL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_URL;
  process.env.SUPABASE_SECRET_KEY = "sb_secret_testonly_0123456789abcdef0123456789";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number) => { if ((ms ?? 0) <= 1000) { cb(); return 0; } return realSetTimeout(cb, ms); }) as unknown as typeof setTimeout);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

import { POST } from "./route";
const post = (email = "a@example.com") => POST(new Request("http://localhost:3000/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret1" }) }) as unknown as Parameters<typeof POST>[0]);
const sigs = () => net.requests.map((r) => `${r.method} ${r.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<uuid>")}`);

const DUPLICATE_ID_SHAPES: Array<[string, () => Response]> = [
  ["422 user_already_exists", () => json({ code: 422, error_code: "user_already_exists", msg: "x" }, 422)],
  ["422 email_exists", () => json({ code: 422, error_code: "email_exists", msg: "x" }, 422)],
  ["500 unexpected_failure", () => json({ code: 500, error_code: "unexpected_failure", msg: "x" }, 500)],
  ["409 conflict", () => json({ code: 409, error_code: "conflict", msg: "x" }, 409)],
  ["400 validation_failed", () => json({ code: 400, error_code: "validation_failed", msg: "x" }, 400)],
];

describe("yinelenen kimlik: kullanıcı KİMLİKLE bulunuyorsa her hata biçiminde güvenli sonuç", () => {
  for (const [name, reply] of DUPLICATE_ID_SHAPES) {
    it(`${name}: kullanıcı sahip yapılır (201, aynı e-posta), SİLİNMEZ, ikinci createUser/kullanıcı YOK`, async () => {
      net.createReply = reply; // kullanıcı zaten var (existing=true) ama createUser hata döndü
      const response = await post();
      expect(response.status).toBe(201);
      const all = sigs();
      expect(all.filter((s) => s === "POST /auth/v1/admin/users")).toHaveLength(1);
      expect(all.some((s) => s.startsWith("DELETE"))).toBe(false);
      expect(all).toContain("POST /rest/v1/rpc/workspace_bootstrap_claim_set_owner");
    });
  }

  it("başka e-postayla gelen istekte (kullanıcı kimlikle bulunur, e-posta farklı): 409 owner_exists; kullanıcı silinmez, yeni hesap oluşmaz", async () => {
    net.createReply = DUPLICATE_ID_SHAPES[0][1];
    const response = await post("baska@example.com");
    expect(response.status).toBe(409);
    expect(sigs().some((s) => s.startsWith("DELETE"))).toBe(false);
  });
});

describe("yinelenen kimlik: kullanıcı kimlikle BULUNMUYORSA (404) hata sınıfına göre güvenli sonuç", () => {
  beforeEach(() => { net.lookupStatus = 404; });
  it("user_already_exists / email_exists: 409 (hesap var), claim bırakılır", async () => {
    for (const idx of [0, 1]) {
      net.requests = [];
      net.createReply = DUPLICATE_ID_SHAPES[idx][1];
      const response = await post();
      expect(response.status).toBe(409);
      expect(sigs()).toContain("POST /rest/v1/rpc/workspace_bootstrap_claim_release");
    }
  });
  it("500 / 409: belirsiz → 503, claim BIRAKILMAZ, silme YOK", async () => {
    for (const idx of [2, 3]) {
      net.requests = [];
      net.createReply = DUPLICATE_ID_SHAPES[idx][1];
      const response = await post();
      expect(response.status).toBe(503);
      const all = sigs();
      expect(all).not.toContain("POST /rest/v1/rpc/workspace_bootstrap_claim_release");
      expect(all.some((s) => s.startsWith("DELETE"))).toBe(false);
    }
  });
});
