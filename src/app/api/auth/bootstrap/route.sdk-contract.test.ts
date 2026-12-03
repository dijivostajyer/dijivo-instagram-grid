import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B7: GERÇEK @supabase/supabase-js (auth-js + postgrest-js) ile, ağ yerine SAHTE `fetch`.
 * Kanıtladığı: uygulamanın SDK üzerinden GERÇEKTE hangi HTTP isteklerini ürettiği (yöntem, yol, gövde, başlık adları,
 * host) ve SDK'nın hata yanıtlarını nasıl yorumladığı. Kanıtlamadığı: GoTrue/PostgREST SUNUCUSUNUN `createUser({id})`
 * gibi davranışları (sunucu yanıtlarını bu test uydurur). Canlı kanıt için bkz. B7 raporu, staging test planı.
 */
const STAGING_REF = "yprmrkvikhijxznwvjni";
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const KEY = "sb_secret_testonly_0123456789abcdef0123456789";
const CLAIM = "22222222-2222-4222-8222-222222222222";
const PENDING = "11111111-1111-4111-8111-111111111111";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Recorded = { method: string; url: URL; headers: string[]; body: string | null };
const net = { requests: [] as Recorded[], handler: (async () => new Response("{}", { status: 200 })) as (r: Recorded) => Promise<Response> | Response };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const userJson = (id: string, email = "a@example.com") => ({ id, aud: "authenticated", role: "authenticated", email, email_confirmed_at: "2026-01-01T00:00:00Z", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });

function defaultHandler(r: Recorded): Response {
  const p = r.url.pathname;
  if (p.endsWith("/rpc/workspace_bootstrap_claim_acquire")) return json({ status: "acquired", claim_id: CLAIM, claim_expires_at: "2099-01-01T00:00:00Z", pending_user_id: null, recovered: false });
  if (p.endsWith("/rpc/workspace_bootstrap_claim_record_pending")) return json({ status: "recorded" });
  if (p.endsWith("/rpc/workspace_bootstrap_claim_set_owner")) return json({ status: "owner_set" });
  if (p.endsWith("/rpc/workspace_bootstrap_claim_release")) return json({ status: "released" });
  if (r.method === "GET" && p === "/auth/v1/admin/users") return json({ users: [] });
  if (r.method === "POST" && p === "/auth/v1/admin/users") { const b = JSON.parse(r.body ?? "{}"); return json(userJson(b.id, b.email)); }
  return json({ error: "beklenmeyen istek" }, 500);
}

beforeEach(() => {
  net.requests = [];
  net.handler = defaultHandler;
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url ?? String(input));
    const headers = Object.keys((init?.headers ?? {}) as Record<string, string>).map((h) => h.toLowerCase());
    const rec: Recorded = { method: (init?.method ?? "GET").toUpperCase(), url, headers: headers.length ? headers : [...new Headers(init?.headers).keys()], body: typeof init?.body === "string" ? init.body : null };
    net.requests.push(rec);
    return net.handler(rec);
  }));
  process.env.EXPECTED_SUPABASE_PROJECT_REF = STAGING_REF;
  process.env.SUPABASE_URL = STAGING_URL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_URL;
  process.env.SUPABASE_SECRET_KEY = KEY;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
    if ((ms ?? 0) <= 1000) { callback(); return 0; }
    return realSetTimeout(callback, ms);
  }) as unknown as typeof setTimeout);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

import { POST } from "./route";

const post = (body: unknown = { email: "a@example.com", password: "secret1" }) =>
  POST(new Request("http://localhost:3000/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as unknown as Parameters<typeof POST>[0]);
const sig = (r: Recorded) => `${r.method} ${r.url.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<uuid>")}`;

describe("SDK sözleşmesi: üretilen HTTP istekleri", () => {
  it("başarılı kurulumda istek dizisi, yöntemler, yollar ve gövdeler beklenen sözleşmeyle uyumlu", async () => {
    expect((await post()).status).toBe(201);
    expect(net.requests.map(sig)).toEqual([
      "POST /rest/v1/rpc/workspace_bootstrap_claim_acquire",
      "GET /auth/v1/admin/users",
      "POST /rest/v1/rpc/workspace_bootstrap_claim_record_pending",
      "POST /auth/v1/admin/users",
      "POST /rest/v1/rpc/workspace_bootstrap_claim_set_owner",
    ]);
    const [acquire, list, pending, create, owner] = net.requests;
    expect(JSON.parse(acquire.body!)).toEqual({ p_ttl_seconds: 120 });
    expect(list.url.searchParams.get("per_page")).toBe("1");
    const created = JSON.parse(create.body!);
    expect(Object.keys(created).sort()).toEqual(["email", "email_confirm", "id", "password"]);
    expect(created.id).toMatch(UUID_V4);
    expect(created.email_confirm).toBe(true);
    expect(JSON.parse(pending.body!)).toEqual({ p_claim_id: CLAIM, p_user_id: created.id });
    expect(JSON.parse(owner.body!)).toEqual({ p_claim_id: CLAIM, p_user_id: created.id });
  });

  it("YALNIZ staging host'una gider; secret anahtar URL'de veya gövdede GEÇMEZ; her istekte apikey başlığı var", async () => {
    await post();
    expect(new Set(net.requests.map((r) => r.url.host))).toEqual(new Set([`${STAGING_REF}.supabase.co`]));
    for (const r of net.requests) {
      expect(r.url.toString()).not.toContain(KEY);
      expect(r.body ?? "").not.toContain(KEY);
      expect(r.headers).toContain("apikey");
    }
  });

  it("recovered claim: pending kimlik Auth'ta 404 user_not_found → SDK 'yok' olarak yorumlanır, createUser AYNI kimlikle gider", async () => {
    net.handler = (r) => {
      if (r.url.pathname.endsWith("/rpc/workspace_bootstrap_claim_acquire")) return json({ status: "acquired", claim_id: CLAIM, pending_user_id: PENDING, recovered: true });
      if (r.method === "GET" && r.url.pathname === `/auth/v1/admin/users/${PENDING}`) return json({ code: 404, error_code: "user_not_found", msg: "User not found" }, 404);
      return defaultHandler(r);
    };
    expect((await post()).status).toBe(201);
    expect(net.requests.map(sig)).toContain("GET /auth/v1/admin/users/<uuid>");
    expect(JSON.parse(net.requests.find((r) => r.method === "POST" && r.url.pathname === "/auth/v1/admin/users")!.body!).id).toBe(PENDING);
  });
});

describe("SDK sözleşmesi: hata yanıtlarının yorumlanması", () => {
  it("Auth 422 weak_password → 400 sabit güvenli mesaj; claim bırakılır (release isteği); sağlayıcı iletisi sızmaz", async () => {
    net.handler = (r) => {
      if (r.method === "POST" && r.url.pathname === "/auth/v1/admin/users") return json({ code: 422, error_code: "weak_password", msg: "Password is too weak (hesap@ornek.com)" }, 422);
      // Kimlikle arama: kullanıcı oluşmadı (404) → kesin başarısızlık sayılır (arama yanıtı alınamazsa sonuç "belirsiz" olurdu).
      if (r.method === "GET" && /\/auth\/v1\/admin\/users\/[0-9a-f-]{36}$/.test(r.url.pathname)) return json({ code: 404, error_code: "user_not_found", msg: "nf" }, 404);
      return defaultHandler(r);
    };
    const response = await post();
    expect(response.status).toBe(400);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain("too weak");
    expect(text).not.toContain("hesap@ornek.com");
    expect(net.requests.map(sig)).toContain("POST /rest/v1/rpc/workspace_bootstrap_claim_release");
  });

  it("Auth 500 (createUser) ve kullanıcı yok → 503 belirsiz; release YOK, silme YOK", async () => {
    net.handler = (r) => {
      if (r.method === "POST" && r.url.pathname === "/auth/v1/admin/users") return json({ code: 500, error_code: "unexpected_failure", msg: "boom" }, 500);
      if (r.method === "GET" && /\/auth\/v1\/admin\/users\/[0-9a-f-]{36}$/.test(r.url.pathname)) return json({ code: 404, error_code: "user_not_found", msg: "nf" }, 404);
      return defaultHandler(r);
    };
    const response = await post();
    expect(response.status).toBe(503);
    const all = net.requests.map(sig).join("\n");
    expect(all).not.toContain("claim_release");
    expect(all).not.toContain("DELETE");
  });

  it("ağ hatası (fetch reddeder): SDK hatayı döndürür/yönetir; route 503/500 verir, işlenmemiş istisna ve sızıntı yok", async () => {
    net.handler = (r) => {
      if (r.method === "POST" && r.url.pathname === "/auth/v1/admin/users") throw new TypeError("fetch failed https://gizli-host");
      return defaultHandler(r);
    };
    const response = await post();
    expect([500, 503]).toContain(response.status);
    expect(JSON.stringify(await response.json())).not.toContain("gizli-host");
  });

  it("Auth farklı kimlikli kullanıcı döndürürse (id yok sayıldı): oluşan kullanıcı DELETE ile silinir, claim bırakılır, 500", async () => {
    const OTHER = "99999999-9999-4999-8999-999999999999";
    net.handler = (r) => {
      if (r.method === "POST" && r.url.pathname === "/auth/v1/admin/users") return json(userJson(OTHER));
      if (r.method === "DELETE" && r.url.pathname === `/auth/v1/admin/users/${OTHER}`) return json({});
      return defaultHandler(r);
    };
    const response = await post();
    expect(response.status).toBe(500);
    const all = net.requests.map(sig).join("\n");
    expect(all).toContain("DELETE /auth/v1/admin/users/<uuid>");
    expect(all).toContain("claim_release");
    expect(all).not.toContain("claim_set_owner");
  });
});

describe("SDK davranışı (gerçek auth-js): UUID doğrulaması", () => {
  it("getUserById(UUID olmayan) ağa gitmeden YEREL istisna fırlatır; createUser({id: UUID olmayan}) ise İSTEMCİDE doğrulanmaz (karar sunucuya bırakılır)", async () => {
    const { createClient } = await import("@supabase/supabase-js");
    const client = createClient(STAGING_URL, KEY, { auth: { persistSession: false, autoRefreshToken: false } });
    await expect(client.auth.admin.getUserById("not-a-uuid")).rejects.toThrow(/UUID/);
    expect(net.requests).toEqual([]);
    net.handler = () => json({ code: 422, error_code: "validation_failed", msg: "id must be a UUID" }, 422);
    const result = await client.auth.admin.createUser({ id: "not-a-uuid", email: "a@example.com", password: "secret1" });
    expect(net.requests).toHaveLength(1); // istek GİTTİ: yerel doğrulama yok
    expect(JSON.parse(net.requests[0].body!).id).toBe("not-a-uuid");
    expect(result.error?.status).toBe(422);
  });
});
