import { beforeEach, describe, expect, it, vi } from "vitest";

/** F6 sahiplik tamamlama rotası (GET uygunluk + POST tamamlama). Mock: gerçek Supabase/ağ YOK. */
const REF = "yprmrkvikhijxznwvjni";
const URL_ = `https://${REF}.supabase.co`;
const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const CLAIM = "22222222-2222-4222-8222-222222222222";

const world = vi.hoisted(() => ({
  auth: { ok: true as boolean, userId: "11111111-1111-4111-8111-111111111111", status: 401, error: "Bu işlem için giriş yapın." },
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> | undefined }>,
  acquire: { status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: "11111111-1111-4111-8111-111111111111", recovered: true } as Record<string, unknown>,
  setOwner: { status: "owner_set" } as Record<string, unknown>,
  ownerRow: { owner_id: null as string | null },
  ownerError: false,
  users: [{ id: "11111111-1111-4111-8111-111111111111", created_at: "2026-11-26T08:28:50Z" }] as Array<{ id: string; created_at: string }>,
  listError: false,
  listCalls: 0,
  listPages: [] as number[],
  serverCap: 0, // >0: sunucu perPage degerini bu degere KISAR (gercek GoTrue davranisi dogrulanmadi; savunma testi)
  ignorePage: false, // true: sunucu `page` parametresini yok sayar
  headers: null as null | { nextPage: number | null; total: number }, // SDK link/x-total-count alanlari
  listErrorOnPage: 0, // >0: yalniz bu sayfada hata
  checkCalls: [] as Array<Record<string, unknown> | undefined>, // workspace_bootstrap_pending_check cagrilari (claim RPC'si DEGIL)
  check: { mode: "missing" } as { mode: "missing" | "ok" | "error" | "malformed" | "throw" | "missing42883"; data?: Record<string, unknown> },
}));

vi.mock("@/lib/server-auth", () => ({
  authenticateRequest: async () => (world.auth.ok ? { ok: true, userId: world.auth.userId } : { ok: false, status: world.auth.status, error: world.auth.error }),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: async (name: string, args?: Record<string, unknown>) => {
      if (name === "workspace_bootstrap_pending_check") {
        world.checkCalls.push(args);
        switch (world.check.mode) {
          case "ok": return { data: world.check.data, error: null };
          case "error": return { data: null, error: { code: "XX000", message: "gizli ayrinti" } };
          case "malformed": return { data: { yok: true }, error: null };
          case "throw": throw new Error("gizli-istisna");
          case "missing42883": return { data: null, error: { code: "42883", message: "function does not exist" } };
          default: return { data: null, error: { code: "PGRST202", message: "Could not find the function public.workspace_bootstrap_pending_check in the schema cache" } };
        }
      }
      const key = name.replace("workspace_bootstrap_claim_", "");
      world.rpcCalls.push({ name: key, args });
      if (key === "acquire") return { data: world.acquire, error: null };
      if (key === "set_owner") return { data: world.setOwner, error: null };
      return { data: { status: "released" }, error: null };
    },
    auth: { admin: { listUsers: async (params?: { page?: number; perPage?: number }) => {
      world.listCalls += 1;
      const page = params?.page ?? 1;
      world.listPages.push(page);
      if (world.listError || world.listErrorOnPage === page) return { data: { users: [] }, error: { message: "gizli" } };
      const per = world.serverCap > 0 ? Math.min(world.serverCap, params?.perPage ?? 50) : (params?.perPage ?? 50);
      const start = world.ignorePage ? 0 : (page - 1) * per;
      return { data: { users: world.users.slice(start, start + per), nextPage: world.headers?.nextPage ?? null, lastPage: 0, total: world.headers?.total ?? 0 }, error: null };
    } } },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => (world.ownerError ? { data: null, error: { code: "42501" } } : { data: world.ownerRow, error: null }) }) }) }),
  }),
}));

import { GET, POST } from "./route";

const req = (method: "GET" | "POST", body?: unknown) => new Request("http://localhost/api/auth/bootstrap/complete", { method, headers: { "content-type": "application/json", authorization: "Bearer t" }, body: body === undefined ? undefined : JSON.stringify(body) });
const names = () => world.rpcCalls.map((c) => c.name);

beforeEach(() => {
  world.auth = { ok: true, userId: ME, status: 401, error: "Bu işlem için giriş yapın." };
  world.rpcCalls = []; world.checkCalls = []; world.check = { mode: "missing" }; world.listCalls = 0; world.listPages = []; world.serverCap = 0; world.ignorePage = false; world.headers = null; world.listErrorOnPage = 0;
  world.acquire = { status: "acquired", claim_id: CLAIM, pending_user_id: ME, recovered: true };
  world.setOwner = { status: "owner_set" };
  world.ownerRow = { owner_id: null }; world.ownerError = false;
  world.users = [{ id: ME, created_at: "2026-11-26T08:28:50Z" }]; world.listError = false;
  process.env.EXPECTED_SUPABASE_PROJECT_REF = REF;
  process.env.SUPABASE_URL = URL_;
  process.env.NEXT_PUBLIC_SUPABASE_URL = URL_;
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("GET /api/auth/bootstrap/complete (salt okunur uygunluk)", () => {
  it("oturum yok → 401; hedef proje koruması → 503; hiçbir RPC çağrılmaz", async () => {
    world.auth = { ok: false, userId: "", status: 401, error: "Bu işlem için giriş yapın." };
    expect((await GET(req("GET"))).status).toBe(401);
    world.auth.ok = true; process.env.SUPABASE_URL = "https://ydiwvebwqbftxqkxrtls.supabase.co";
    expect((await GET(req("GET"))).status).toBe(503);
    expect(names()).toEqual([]);
  });

  it("owner boş ve oturum sahibi EN ESKİ kullanıcı → eligible:true; claim ALINMAZ (RPC çağrısı yok); no-store; kimlik sızmaz", async () => {
    const response = await GET(req("GET"));
    expect(await response.json()).toEqual({ ownerAssigned: false, eligible: true });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(names()).toEqual([]);
  });

  it("başka kullanıcı (en eski değil) → eligible:false", async () => {
    world.users = [{ id: OTHER, created_at: "2026-11-26T08:28:50Z" }, { id: ME, created_at: "2026-11-27T10:00:00Z" }];
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
  });

  it("owner atanmış → ownerAssigned:true, eligible:false; kullanıcı listesi bile çekilmez (hafif yol)", async () => {
    world.ownerRow = { owner_id: OTHER };
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: true, eligible: false });
    expect(world.listCalls).toBe(0);
  });

  it("hata durumlarında güvenli taraf: owner okunamadı / liste hatası / 1000+ kullanıcı / eşit zaman damgası → eligible:false", async () => {
    world.ownerError = true;
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
    world.ownerError = false; world.listError = true;
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
    world.listError = false; world.users = Array.from({ length: 1000 }, (_, i) => ({ id: i === 0 ? ME : `u${i}`, created_at: "2026-01-01T00:00:00Z" }));
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
    world.users = [{ id: ME, created_at: "2026-01-01T00:00:00Z" }, { id: OTHER, created_at: "2026-01-01T00:00:00Z" }];
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
  });
});

describe("POST /api/auth/bootstrap/complete", () => {
  it("oturum yok → 401; hedef proje koruması → 503; hiçbir RPC çağrılmaz", async () => {
    world.auth = { ok: false, userId: "", status: 401, error: "Bu işlem için giriş yapın." };
    expect((await POST(req("POST"))).status).toBe(401);
    world.auth.ok = true; process.env.SUPABASE_URL = "https://ydiwvebwqbftxqkxrtls.supabase.co";
    expect((await POST(req("POST"))).status).toBe(503);
    expect(names()).toEqual([]);
  });

  it("bekleyen kullanıcı = oturum sahibi → 200; claim EN KISA süreyle (30 sn) alınır; set_owner OTURUM kimliğiyle çağrılır", async () => {
    const response = await POST(req("POST"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(world.rpcCalls.find((c) => c.name === "acquire")!.args).toEqual({ p_ttl_seconds: 30 });
    expect(world.rpcCalls.find((c) => c.name === "set_owner")!.args).toEqual({ p_claim_id: CLAIM, p_user_id: ME });
  });

  it("F6-a: en eski kullanıcı OLMAYAN oturumlu kullanıcı → 403 ve claim HİÇ ALINMAZ (acquire çağrılmaz): gerçek kullanıcı bekletilemez", async () => {
    world.auth.userId = OTHER;
    world.users = [{ id: ME, created_at: "2026-11-26T08:28:50Z" }, { id: OTHER, created_at: "2026-11-27T10:00:00Z" }];
    const response = await POST(req("POST", { userId: ME, user_id: ME, p_user_id: ME }));
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("BOOTSTRAP_NOT_PENDING_USER");
    expect(names()).toEqual([]);
  });

  it("istemci kimliği YOK SAYILIR: gövdedeki kimlik alanları RPC argümanlarına girmez; owner oturum sahibine yazılır", async () => {
    await POST(req("POST", { userId: OTHER, user_id: OTHER, p_user_id: OTHER, owner_id: OTHER }));
    for (const call of world.rpcCalls) expect(JSON.stringify(call.args ?? {})).not.toContain(OTHER);
    expect(world.rpcCalls.find((c) => c.name === "set_owner")!.args).toMatchObject({ p_user_id: ME });
  });

  it("owner dolu: başkasıysa 409 owner_exists, bu kullanıcıysa idempotent 200; İKİ DURUMDA DA claim alınmaz", async () => {
    world.ownerRow = { owner_id: OTHER };
    const a = await POST(req("POST")); expect(a.status).toBe(409); expect((await a.json()).code).toBe("BOOTSTRAP_OWNER_EXISTS");
    world.ownerRow = { owner_id: ME };
    expect((await POST(req("POST"))).status).toBe(200);
    expect(names()).toEqual([]);
  });

  it("owner/liste okunamazsa 503 (claim alınmaz); sızıntı yok", async () => {
    world.ownerError = true;
    expect((await POST(req("POST"))).status).toBe(503);
    world.ownerError = false; world.listError = true;
    const response = await POST(req("POST"));
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("gizli");
    expect(names()).toEqual([]);
  });

  it("durum eşlemesi: in_progress (+Retry-After) / nothing_pending / conflict / bozuk RPC yanıtı", async () => {
    world.acquire = { status: "claim_active", retry_after_seconds: 25 };
    let r = await POST(req("POST")); expect(r.status).toBe(409); expect(r.headers.get("Retry-After")).toBe("25");
    world.acquire = { status: "acquired", claim_id: CLAIM, pending_user_id: null, recovered: false };
    r = await POST(req("POST")); expect(r.status).toBe(409); expect((await r.json()).code).toBe("BOOTSTRAP_NOTHING_PENDING");
    world.acquire = { status: "acquired", claim_id: CLAIM, pending_user_id: ME, recovered: true }; world.setOwner = { status: "not_current" };
    r = await POST(req("POST")); expect(r.status).toBe(409); expect((await r.json()).code).toBe("BOOTSTRAP_CONFLICT");
    world.acquire = { yok: true };
    r = await POST(req("POST")); expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toMatch(/postgres|sb_secret|service/i);
  });
});

describe("F6 uygunluk: listUsers sayfalama (B9-C5)", () => {
  const stamp = (i: number) => ({ id: i === 0 ? ME : `u${i}`, created_at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() });
  it("normal: tek sayfa + bos ikinci sayfa -> eligible; iki liste cagrisi (sayfa 1, 2)", async () => {
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: true });
    expect(world.listPages).toEqual([1, 2]);
  });
  it("sunucu perPage degerini KISARSA ve daha fazla kullanici varsa: ilk sayfadaki en eski ESKI sayilmaz -> eligible:false", async () => {
    world.users = [{ id: ME, created_at: "2026-02-01T00:00:00Z" }, { id: "u1", created_at: "2026-03-01T00:00:00Z" }, { id: "gizli-eski", created_at: "2026-01-01T00:00:00Z" }];
    world.serverCap = 2;
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
    const post = await POST(req("POST"));
    expect(post.status).toBe(403);
    expect(names()).toEqual([]); // claim alinmadi
  });
  it("SDK nextPage/total bildirirse (basliklar) -> eksik liste -> eligible:false", async () => {
    world.headers = { nextPage: 2, total: 1 };
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
    world.headers = { nextPage: null, total: 5 }; // total > donen kullanici sayisi
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
  });
  it("sunucu page parametresini yok sayarsa (ayni kullanicilar tekrar) -> sayfa 2 bos degil -> eligible:false", async () => {
    world.ignorePage = true;
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
  });
  it("tam dolu sayfa (perPage kadar kullanici) -> eligible:false; sayfa 2 hic istenmez", async () => {
    world.users = Array.from({ length: 1000 }, (_, i) => stamp(i));
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
    expect(world.listPages).toEqual([1]);
  });
  it("sayfa 2 okunamazsa -> 503 (POST) ve claim alinmaz; GET guvenli taraf", async () => {
    world.listErrorOnPage = 2;
    expect((await POST(req("POST"))).status).toBe(503);
    expect(names()).toEqual([]);
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false);
  });
});

describe("F6 uygunluk: salt okunur RPC (B9-C6)", () => {
  const ok = (owner_assigned: boolean, pending_is_user: boolean) => { world.check = { mode: "ok", data: { owner_assigned, pending_is_user } }; };

  it("pending_is_user:true -> eligible:true; kullanici listesi CEKILMEZ; claim ALINMAZ; RPC'ye OTURUM kimligi gider", async () => {
    ok(false, true);
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: true });
    expect(world.listCalls).toBe(0);
    expect(names()).toEqual([]);
    expect(world.checkCalls).toEqual([{ p_user_id: ME }]);
  });

  it("pending_is_user:false -> eligible:false ve YEDEGE DUSULMEZ (en eski kullanici olsa bile)", async () => {
    ok(false, false); // ME tek/en eski kullanici; yedek yol true verirdi
    expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
    expect(world.listCalls).toBe(0);
  });

  it("istemci kimligi YOK SAYILIR: gövdedeki kimlik RPC argumanina girmez", async () => {
    ok(false, true);
    await POST(req("POST", { userId: OTHER, p_user_id: OTHER }));
    for (const args of world.checkCalls) expect(JSON.stringify(args)).not.toContain(OTHER);
  });

  it("POST: pending_is_user:false -> 403 ve claim HIC ALINMAZ (acquire cagrilmaz)", async () => {
    ok(false, false);
    const r = await POST(req("POST"));
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("BOOTSTRAP_NOT_PENDING_USER");
    expect(names()).toEqual([]);
  });

  it("POST: pending_is_user:true -> mevcut tamamlama (acquire + set_owner OTURUM kimligiyle)", async () => {
    ok(false, true);
    const r = await POST(req("POST"));
    expect(r.status).toBe(200);
    expect(world.rpcCalls.find((c) => c.name === "set_owner")!.args).toEqual({ p_claim_id: CLAIM, p_user_id: ME });
  });

  it("RPC owner_assigned:true (okuma ile RPC arasinda atama): sahip yeniden okunur; ben ise idempotent 200, degilse 409; claim yok", async () => {
    ok(true, false);
    let reads = 0;
    // ilk okuma bos, ikinci okuma ME
    const original = world.ownerRow;
    Object.defineProperty(world, "ownerRow", { configurable: true, get() { reads += 1; return reads === 1 ? { owner_id: null } : { owner_id: ME }; }, set(v) { Object.defineProperty(world, "ownerRow", { configurable: true, writable: true, value: v }); } });
    try {
      const r = await POST(req("POST"));
      expect(r.status).toBe(200);
    } finally {
      Object.defineProperty(world, "ownerRow", { configurable: true, writable: true, value: original });
    }
    expect(names()).toEqual([]);
  });

  it("RPC YOK (PGRST202 veya 42883) -> eski en-eski-kullanici yoluna duser (liste cekilir)", async () => {
    for (const mode of ["missing", "missing42883"] as const) {
      world.check = { mode }; world.listCalls = 0; world.listPages = [];
      expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: true });
      expect(world.listCalls).toBeGreaterThan(0);
    }
    world.users = [{ id: OTHER, created_at: "2026-01-01T00:00:00Z" }, { id: ME, created_at: "2026-02-01T00:00:00Z" }];
    expect((await (await GET(req("GET"))).json()).eligible).toBe(false); // yedekte de en eski degil
  });

  it("RPC baska hata / bozuk yanit / istisna -> YEDEGE DUSULMEZ; GET eligible:false, POST 503; claim alinmaz; sizinti yok", async () => {
    for (const mode of ["error", "malformed", "throw"] as const) {
      world.check = { mode }; world.listCalls = 0; world.rpcCalls = [];
      expect(await (await GET(req("GET"))).json()).toEqual({ ownerAssigned: false, eligible: false });
      const r = await POST(req("POST"));
      expect(r.status, mode).toBe(503);
      expect(JSON.stringify(await r.json())).not.toMatch(/gizli/);
      expect(world.listCalls).toBe(0);
      expect(names()).toEqual([]);
    }
  });

  it("owner dolu: RPC hic cagrilmaz (hafif yol)", async () => {
    world.ownerRow = { owner_id: OTHER };
    ok(false, true);
    await GET(req("GET"));
    expect(world.checkCalls).toEqual([]);
  });
});
