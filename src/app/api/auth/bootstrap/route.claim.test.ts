import { beforeEach, describe, expect, it, vi } from "vitest";

const STAGING_REF = "yprmrkvikhijxznwvjni";
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;

/**
 * B2 claim RPC'leri VAR iken bootstrap route'u. Sahte istemci: ağ yok; gerçek Supabase'e hiçbir istek gitmez.
 * `rpcImpl` RPC yanıtını, `auth` Auth Admin davranışını, `ownerRow` workspace_bootstrap.owner_id okumasını belirler.
 */
const world = vi.hoisted(() => ({
  calls: [] as string[],
  rpcImpl: (async () => ({ data: null, error: null })) as (name: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>,
  users: [] as Array<{ id: string; email: string }>,
  createUserImpl: null as null | ((input: { id: string; email: string }) => Promise<{ data: { user: { id: string } | null }; error: { code?: string; status?: number; message?: string } | null }>),
  getUserImpl: null as null | ((id: string) => Promise<{ data: { user: { id: string; email: string } | null }; error: { status?: number; code?: string } | null }>),
  ownerRow: { owner_id: null as string | null },
  listUsersError: false,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: async (name: string, args?: Record<string, unknown>) => {
      world.calls.push(`rpc:${name.replace("workspace_bootstrap_claim_", "")}`);
      return world.rpcImpl(name, args);
    },
    auth: {
      admin: {
        listUsers: async () => {
          world.calls.push("auth:listUsers");
          if (world.listUsersError) return { data: { users: [] }, error: { message: "sahte" } };
          return { data: { users: world.users.slice(0, 1) }, error: null };
        },
        getUserById: async (id: string) => {
          world.calls.push("auth:getUserById");
          if (world.getUserImpl) return world.getUserImpl(id);
          const user = world.users.find((u) => u.id === id);
          return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 404, code: "user_not_found" } };
        },
        createUser: async (input: { id: string; email: string }) => {
          world.calls.push("auth:createUser");
          if (world.createUserImpl) return world.createUserImpl(input);
          world.users.push({ id: input.id, email: input.email });
          return { data: { user: { id: input.id } }, error: null };
        },
        deleteUser: async () => {
          world.calls.push("auth:deleteUser");
          return { data: {}, error: null };
        },
      },
    },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: world.ownerRow, error: null }) }) }),
      insert: async () => { world.calls.push("legacy:insert"); return { error: null }; },
    }),
  }),
}));

import { GET, POST } from "./route";

function post(body: unknown = { email: "a@example.com", password: "secret1" }, raw?: string) {
  const request = new Request("http://localhost:3000/api/auth/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ?? JSON.stringify(body),
  });
  return POST(request as unknown as Parameters<typeof POST>[0]);
}

function configure() {
  process.env.EXPECTED_SUPABASE_PROJECT_REF = STAGING_REF;
  process.env.SUPABASE_URL = STAGING_URL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_URL;
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
}

const ok = (data: unknown) => ({ data, error: null });
/** Kısa bir akış: acquire → (verilen) record_pending → set_owner → release varsayılanları. */
function rpcScript(overrides: Record<string, unknown>) {
  world.rpcImpl = async (name) => {
    const key = name.replace("workspace_bootstrap_claim_", "");
    if (key in overrides) {
      const value = overrides[key];
      if (value instanceof Error) throw value;
      return value as { data: unknown; error: null };
    }
    if (key === "acquire") return ok({ status: "acquired", claim_id: "c1", claim_expires_at: "x", pending_user_id: null, recovered: false });
    if (key === "record_pending") return ok({ status: "recorded" });
    if (key === "set_owner") return ok({ status: "owner_set" });
    return ok({ status: "released" });
  };
}

beforeEach(() => {
  world.calls = [];
  world.users = [];
  world.createUserImpl = null;
  world.getUserImpl = null;
  world.ownerRow = { owner_id: null };
  world.listUsersError = false;
  rpcScript({});
  configure();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // Sunucu, Auth aramaları arasında kısa bekler (LOOKUP_DELAY_MS); testte beklemeyi atla.
  // Yalnız KISA beklemeleri (≤1 sn) atlar; sunucu çağrı süre sınırları (8-10 sn) gerçek zamanlayıcıda kalır.
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
    if ((ms ?? 0) <= 1000) { callback(); return 0; }
    return realSetTimeout(callback, ms);
  }) as unknown as typeof setTimeout);
});

describe("bootstrap route: claim akışı (B2 RPC'leri mevcut)", () => {
  it("başarılı kurulum: 201 {ok:true}; sıra acquire → record_pending → createUser → set_owner; eski tablo yolu kullanılmaz", async () => {
    const response = await post();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    expect(world.calls.filter((c) => c !== "auth:listUsers")).toEqual(["rpc:acquire", "rpc:record_pending", "auth:createUser", "rpc:set_owner"]);
    expect(world.calls).not.toContain("legacy:insert");
  });

  it("owner mevcut: 409 BOOTSTRAP_OWNER_EXISTS; Auth'a gidilmez", async () => {
    rpcScript({ acquire: ok({ status: "owner_exists" }) });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "İlk hesap zaten oluşturuldu.", code: "BOOTSTRAP_OWNER_EXISTS" });
    expect(world.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
  });

  it("claim aktif: 409 BOOTSTRAP_IN_PROGRESS + Retry-After + kalan saniye; sahibin claim'i sızmaz", async () => {
    rpcScript({ acquire: ok({ status: "claim_active", retry_after_seconds: 75, claim_id: "SIZMAMALI" }) });
    const response = await post();
    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBe("75");
    const body = await response.json();
    expect(body).toMatchObject({ code: "BOOTSTRAP_IN_PROGRESS", retryAfterSeconds: 75 });
    expect(body.error).toContain("75 saniye");
    expect(JSON.stringify(body)).not.toContain("SIZMAMALI");
  });

  it("bootstrap dışında açılmış kullanıcı varken: 409 owner_exists, hesap oluşturulmaz, claim bırakılır", async () => {
    world.users = [{ id: "u0", email: "eski@example.com" }];
    const response = await post();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("BOOTSTRAP_OWNER_EXISTS");
    expect(world.calls).not.toContain("auth:createUser");
    expect(world.calls).toContain("rpc:release");
  });

  it("geçersiz kimlik bilgisi (Auth 422): 400, sabit güvenli mesaj; claim bırakılır; sağlayıcı iletisi sızmaz", async () => {
    world.createUserImpl = async () => ({ data: { user: null }, error: { status: 422, code: "weak_password", message: "Password should contain special chars (hesap@ornek.com)" } });
    const response = await post();
    expect(response.status).toBe(400);
    const text = JSON.stringify(await response.json());
    expect(text).toContain("Hesap oluşturulamadı");
    expect(text).not.toContain("special chars");
    expect(text).not.toContain("hesap@ornek.com");
    expect(world.calls).toContain("rpc:release");
  });

  it("Auth 5xx ve kullanıcı oluşmadı: 503 BOOTSTRAP_UNCERTAIN + Retry-After; claim BIRAKILMAZ, kullanıcı silinmez", async () => {
    world.createUserImpl = async () => ({ data: { user: null }, error: { status: 500, code: "unexpected_failure", message: "postgres://gizli" } });
    const response = await post();
    expect(response.status).toBe(503);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = await response.json();
    expect(body.code).toBe("BOOTSTRAP_UNCERTAIN");
    expect(JSON.stringify(body)).not.toContain("gizli");
    expect(world.calls).not.toContain("rpc:release");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("zaman aşımı sonrası yeniden deneme: ilk istek kullanıcıyı oluşturup yanıtı kaybederse, aynı e-postayla tekrar 201 (ikinci kullanıcı yok)", async () => {
    world.createUserImpl = async (input) => {
      world.users.push({ id: input.id, email: input.email });
      return { data: { user: null }, error: { status: 504, message: "gateway timeout" } }; // yanıt kayboldu
    };
    const response = await post();
    expect(response.status).toBe(201);
    expect(world.users).toHaveLength(1);
  });

  it("set_owner başarısız: 500 BOOTSTRAP_OWNER_PENDING (başarı DÖNMEZ); kullanıcı silinmez; sağlayıcı ayrıntısı sızmaz", async () => {
    rpcScript({ set_owner: Object.assign(new Error("ag-kesildi postgres://gizli"), {}) });
    const response = await post();
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.code).toBe("BOOTSTRAP_OWNER_PENDING");
    expect(JSON.stringify(body)).not.toContain("gizli");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("claim devralınmış (set_owner not_current): 409 BOOTSTRAP_CONFLICT; kullanıcı silinmez", async () => {
    rpcScript({ set_owner: ok({ status: "not_current" }) });
    const response = await post();
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("BOOTSTRAP_CONFLICT");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("devralınan claim'de yetim kullanıcı + aynı e-posta: 201; farklı e-posta: 409 (yetim sahip olur, silinmez)", async () => {
    rpcScript({ acquire: ok({ status: "acquired", claim_id: "c2", pending_user_id: "u-yetim", recovered: true }) });
    world.users = [{ id: "u-yetim", email: "a@example.com" }];
    const same = await post({ email: "A@Example.com", password: "secret1" });
    expect(same.status).toBe(201);
    const other = await post({ email: "baska@example.com", password: "secret1" });
    expect(other.status).toBe(409);
    expect((await other.json()).code).toBe("BOOTSTRAP_OWNER_EXISTS");
    expect(world.calls).not.toContain("auth:deleteUser");
    expect(world.calls).not.toContain("auth:createUser");
  });

  it("sağlayıcı istenen kimliği yok sayarsa (farklı id döner): oluşan kullanıcı silinir, claim bırakılır, 500 genel mesaj, owner yazılmaz", async () => {
    world.createUserImpl = async () => ({ data: { user: { id: "baska-kimlik" } }, error: null });
    const response = await post();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "İlk hesap oluşturulamadı." });
    expect(world.calls).toContain("auth:deleteUser");
    expect(world.calls).toContain("rpc:release");
    expect(world.calls).not.toContain("rpc:set_owner");
  });

  it("getUserById 404 'yok' sayılır, 500 ise 'belirsiz' (tek hata 'kullanıcı yok' demek değildir)", async () => {
    rpcScript({ acquire: ok({ status: "acquired", claim_id: "c3", pending_user_id: "u-x", recovered: true }) });
    world.getUserImpl = async () => ({ data: { user: null }, error: { status: 500, code: "unexpected_failure" } });
    const uncertain = await post();
    expect(uncertain.status).toBe(503);
    expect(world.calls).not.toContain("auth:createUser");
  });
});

describe("bootstrap route: RPC hataları", () => {
  it("RPC mevcut ama hata veriyor (ör. yetki 42501): 503 BOOTSTRAP_UNAVAILABLE; eski doğrudan-tablo akışına DÜŞÜLMEZ", async () => {
    world.rpcImpl = async () => ({ data: null, error: { code: "42501", message: "permission denied for function (gizli)" } });
    const response = await post();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe("BOOTSTRAP_UNAVAILABLE");
    expect(JSON.stringify(body)).not.toContain("gizli");
    expect(world.calls).not.toContain("legacy:insert");
    expect(world.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
  });

  it("RPC istisnası: 503; bozuk RPC yanıtı: 500 genel mesaj", async () => {
    world.rpcImpl = async () => { throw new Error("ag"); };
    expect((await post()).status).toBe(503);
    world.rpcImpl = async () => ({ data: "bozuk", error: null });
    const broken = await post();
    expect(broken.status).toBe(500);
    expect(await broken.json()).toEqual({ error: "İlk hesap oluşturulamadı." });
  });

  it("RPC yok (PGRST202, B2 uygulanmamış): eski akışa düşer (geriye dönük uyum)", async () => {
    world.rpcImpl = async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } });
    const response = await post();
    expect(world.calls).toContain("legacy:insert");
    expect([201, 409, 500]).toContain(response.status);
  });
});

describe("bootstrap route: girdi ve koruma", () => {
  it("bozuk JSON / eksik alan / kısa şifre: 400; RPC ve Auth'a hiç gidilmez", async () => {
    for (const request of [post(undefined, "{bozuk"), post({}), post({ email: "a@example.com", password: "123" }), post({ email: "  ", password: "secret1" })]) {
      expect((await request).status).toBe(400);
    }
    expect(world.calls).toEqual([]);
  });

  it("yanlış proje ref'i: 503, hiçbir RPC/Auth çağrısı yok", async () => {
    process.env.SUPABASE_URL = "https://ydiwvebwqbftxqkxrtls.supabase.co";
    expect((await post()).status).toBe(503);
    expect(world.calls).toEqual([]);
  });

  it("GET davranışı korunur: kullanıcı yoksa canBootstrap true, varsa false; hata 500", async () => {
    expect(await (await GET()).json()).toEqual({ canBootstrap: true });
    world.users = [{ id: "u", email: "x@example.com" }];
    expect(await (await GET()).json()).toEqual({ canBootstrap: false });
    world.listUsersError = true;
    expect((await GET()).status).toBe(500);
  });
});
