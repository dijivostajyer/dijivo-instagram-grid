import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B7 Auth test matrisi (mock). Gerçek Supabase/ağ YOK. Bu testler uygulamanın Auth çağrılarını ve kimlik
 * tutarlılığını sınar; gerçek GoTrue davranışının KANITI DEĞİLDİR (bkz. route.sdk-contract.test.ts ve B7 raporu).
 */
const STAGING_REF = "yprmrkvikhijxznwvjni";
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PENDING = "11111111-1111-4111-8111-111111111111";

type RpcReply = { data: unknown; error: { code?: string; message?: string } | null };
type AuthReply = { data: { user: { id: string; email?: string } | null }; error: { code?: string; status?: number; message?: string } | null };

const world = vi.hoisted(() => ({
  calls: [] as string[],
  rpcArgs: [] as Array<{ name: string; args: Record<string, unknown> | undefined }>,
  createInputs: [] as Array<Record<string, unknown>>,
  rpc: (async () => ({ data: null, error: null })) as (name: string, args?: Record<string, unknown>) => Promise<RpcReply> | RpcReply,
  users: [] as Array<{ id: string; email: string }>,
  create: null as null | ((input: Record<string, unknown>) => Promise<AuthReply> | AuthReply),
  getUser: null as null | ((id: string) => Promise<unknown> | unknown),
  ownerRow: { owner_id: null as string | null },
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: async (name: string, args?: Record<string, unknown>) => {
      world.calls.push(`rpc:${name.replace("workspace_bootstrap_claim_", "")}`);
      world.rpcArgs.push({ name: name.replace("workspace_bootstrap_claim_", ""), args });
      return world.rpc(name, args);
    },
    auth: {
      admin: {
        listUsers: async () => { world.calls.push("auth:listUsers"); return { data: { users: world.users.slice(0, 1) }, error: null }; },
        getUserById: async (id: string) => {
          world.calls.push("auth:getUserById");
          if (world.getUser) return world.getUser(id);
          const user = world.users.find((u) => u.id === id);
          return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 404, code: "user_not_found" } };
        },
        createUser: async (input: Record<string, unknown>) => {
          world.calls.push("auth:createUser");
          world.createInputs.push(input);
          if (world.create) return world.create(input);
          const user = { id: String(input.id), email: String(input.email) };
          world.users.push(user);
          return { data: { user }, error: null };
        },
        deleteUser: async () => { world.calls.push("auth:deleteUser"); return { data: {}, error: null }; },
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: world.ownerRow, error: null }) }) }) }),
  }),
}));

import { AUTH_DEADLINE_MS, RPC_DEADLINE_MS } from "@/lib/bootstrap-claim";
import { POST } from "./route";

const ok = (data: unknown): RpcReply => ({ data, error: null });
function post(body: unknown = { email: "a@example.com", password: "secret1" }) {
  return POST(new Request("http://localhost:3000/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as unknown as Parameters<typeof POST>[0]);
}
const happyRpc = (overrides: Record<string, unknown> = {}) => {
  world.rpc = async (name) => {
    const key = name.replace("workspace_bootstrap_claim_", "");
    if (key in overrides) { const v = overrides[key]; if (v instanceof Error) throw v; return v as RpcReply; }
    if (key === "acquire") return ok({ status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: null, recovered: false });
    if (key === "record_pending") return ok({ status: "recorded" });
    if (key === "set_owner") return ok({ status: "owner_set" });
    return ok({ status: "released" });
  };
};

beforeEach(() => {
  world.calls = []; world.rpcArgs = []; world.createInputs = []; world.users = []; world.create = null; world.getUser = null; world.ownerRow = { owner_id: null };
  happyRpc();
  process.env.EXPECTED_SUPABASE_PROJECT_REF = STAGING_REF;
  process.env.SUPABASE_URL = STAGING_URL;
  process.env.NEXT_PUBLIC_SUPABASE_URL = STAGING_URL;
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // Kısa bekleme (≤1 sn) atlanır; süre sınırı testleri kendi sahte zamanlayıcısını kurar.
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
    if ((ms ?? 0) <= 1000) { callback(); return 0; }
    return realSetTimeout(callback, ms);
  }) as unknown as typeof setTimeout);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("Auth matrisi 1-3: kimlik (UUID) üretimi, tutarlılığı ve yeniden kullanımı", () => {
  it("1) geçerli UUID: createUser kimliği v4 UUID'dir ve record_pending ile set_owner'a verilen kimlikle AYNIDIR", async () => {
    expect((await post()).status).toBe(201);
    const [create] = world.createInputs;
    expect(String(create.id)).toMatch(UUID_V4);
    const pending = world.rpcArgs.find((r) => r.name === "record_pending")!;
    const owner = world.rpcArgs.find((r) => r.name === "set_owner")!;
    expect(pending.args).toEqual({ p_claim_id: "22222222-2222-4222-8222-222222222222", p_user_id: create.id });
    expect(owner.args).toEqual({ p_claim_id: "22222222-2222-4222-8222-222222222222", p_user_id: create.id });
    // sıra: kimlik createUser'dan ÖNCE kaydedilir
    expect(world.calls.indexOf("rpc:record_pending")).toBeLessThan(world.calls.indexOf("auth:createUser"));
  });

  it("2) geçersiz/bozuk UUID (DB'den gelen pending): arama hata verir → belirsiz; createUser ÇAĞRILMAZ, claim bırakılmaz, 503", async () => {
    happyRpc({ acquire: ok({ status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: "bozuk-kimlik", recovered: true }) });
    // Gerçek SDK getUserById(bozuk) çağrısında yerelde İSTİSNA fırlatır (validateUUID): sahte de aynısını yapar.
    world.getUser = () => { throw new Error("@supabase/auth-js: Expected parameter to be UUID but is not"); };
    const response = await post();
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("BOOTSTRAP_UNCERTAIN");
    expect(world.calls).not.toContain("auth:createUser");
    expect(world.calls).not.toContain("rpc:release");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("3) aynı kimliğin yeniden kullanımı: devralınan pending bulunamazsa createUser AYNI kimlikle çağrılır (yeni kimlik üretilmez)", async () => {
    happyRpc({ acquire: ok({ status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: PENDING, recovered: true }) });
    expect((await post()).status).toBe(201);
    expect(world.createInputs[0].id).toBe(PENDING);
    expect(world.rpcArgs.find((r) => r.name === "record_pending")!.args).toMatchObject({ p_user_id: PENDING });
  });
});

describe("Auth matrisi 4-8: mevcut kullanıcı, belirsizlik, yeniden deneme", () => {
  it("4) aynı kimlik Auth'ta zaten var (yinelenen kimlik hatası): bulunur, sahip yapılır (silinmez); e-posta eşleşirse 201", async () => {
    happyRpc({ acquire: ok({ status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: null, recovered: false }) });
    world.create = async (input) => {
      world.users.push({ id: String(input.id), email: String(input.email) }); // kullanıcı oluştu ama yanıt hatalı
      return { data: { user: null }, error: { status: 422, code: "user_already_exists", message: "x" } };
    };
    // user_already_exists → email_exists sınıfı; ama kimlikle arama kullanıcıyı BULUR → sahiplik tamamlanır
    expect((await post()).status).toBe(201);
    expect(world.calls).toContain("rpc:set_owner");
    expect(world.calls).not.toContain("auth:deleteUser");
    expect(world.users).toHaveLength(1);
  });

  it("5) createUser'ın askıda kalması (Auth deadline): belirsiz → 503; claim bırakılmaz, kullanıcı silinmez", async () => {
    vi.useFakeTimers();
    world.create = () => new Promise(() => undefined); // asla dönmez
    const promise = post();
    await vi.advanceTimersByTimeAsync(AUTH_DEADLINE_MS + 100); // createUser süre sınırı
    await vi.advanceTimersByTimeAsync(3 * 1000); // arama beklemeleri
    const response = await promise;
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("BOOTSTRAP_UNCERTAIN");
    expect(world.calls).not.toContain("rpc:release");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("6) RPC'nin askıda kalması (RPC deadline): acquire askıdaysa 503 UNAVAILABLE, Auth'a gidilmez", async () => {
    vi.useFakeTimers();
    world.rpc = () => new Promise(() => undefined);
    const promise = post();
    await vi.advanceTimersByTimeAsync(RPC_DEADLINE_MS + 100);
    const response = await promise;
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("BOOTSTRAP_UNAVAILABLE");
    expect(world.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
  });

  it("7) set_owner askıda (süre sınırı) ve sonra devam: kullanıcı silinmez; sahiplik beklemede (500 OWNER_PENDING)", async () => {
    vi.useFakeTimers();
    happyRpc({ set_owner: undefined });
    world.rpc = (name) => {
      if (name.endsWith("set_owner")) return new Promise(() => undefined);
      return ok(name.endsWith("acquire") ? { status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: null, recovered: false } : { status: "recorded" });
    };
    const promise = post();
    await vi.advanceTimersByTimeAsync(3 * (RPC_DEADLINE_MS + 600));
    const response = await promise;
    expect(response.status).toBe(500);
    expect((await response.json()).code).toBe("BOOTSTRAP_OWNER_PENDING");
    expect(world.users).toHaveLength(1);
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("8) yanıtı kaybolan istek ve yeniden deneme: ilk istek kullanıcıyı oluşturur ama set_owner kesilir; ikincisi AYNI kullanıcıyı sahip yapar (2. kullanıcı/createUser YOK)", async () => {
    let pendingId: string | null = null;
    let owner: string | null = null;
    let attempt = 0;
    world.rpc = (name, args) => {
      if (name.endsWith("acquire")) {
        attempt += 1;
        return ok(attempt === 1
          ? { status: "acquired", claim_id: "22222222-2222-4222-8222-222222222222", pending_user_id: null, recovered: false }
          : { status: "acquired", claim_id: "33333333-3333-4333-8333-333333333333", pending_user_id: pendingId, recovered: true });
      }
      if (name.endsWith("record_pending")) { pendingId = String(args?.p_user_id); return ok({ status: "recorded" }); }
      if (name.endsWith("set_owner")) {
        if (attempt === 1) throw new Error("bağlantı koptu"); // 1. istekte hep kesilir
        owner = String(args?.p_user_id);
        return ok({ status: "owner_set" });
      }
      return ok({ status: "released" });
    };
    expect((await post()).status).toBe(500); // OWNER_PENDING
    expect(world.users).toHaveLength(1);
    world.calls = [];
    expect((await post()).status).toBe(201);
    expect(world.users).toHaveLength(1); // mükerrer kullanıcı yok
    expect(owner).toBe(pendingId);
    expect(world.calls).not.toContain("auth:createUser");
  });
});

describe("Auth matrisi 9: yetkisiz kimlik/ayrıcalık manipülasyonu", () => {
  it("9) istek gövdesindeki id/userId/owner_id/claim_id/role/app_metadata alanları YOK SAYILIR; createUser yalnız {id, email, password, email_confirm} alır; RPC argümanlarına kullanıcı girdisi sızmaz", async () => {
    const attacker = "99999999-9999-4999-8999-999999999999";
    const response = await post({
      email: "a@example.com", password: "secret1",
      id: attacker, userId: attacker, user_id: attacker, owner_id: attacker, claim_id: attacker, pending_user_id: attacker, p_user_id: attacker,
      role: "service_role", app_metadata: { role: "admin" }, user_metadata: { admin: true }, email_confirm: false,
    });
    expect(response.status).toBe(201);
    expect(Object.keys(world.createInputs[0]).sort()).toEqual(["email", "email_confirm", "id", "password"]);
    expect(world.createInputs[0].id).not.toBe(attacker);
    expect(world.createInputs[0].email_confirm).toBe(true);
    for (const call of world.rpcArgs) {
      expect(JSON.stringify(call.args ?? {})).not.toContain(attacker);
    }
  });

  it("9b) e-posta alanı dizi/nesne/sayı ise reddedilir (400); Auth/RPC çağrılmaz", async () => {
    for (const email of [["a@example.com"], { x: 1 }, 5, null]) {
      expect((await post({ email, password: "secret1" })).status).toBe(400);
    }
    expect(world.calls).toEqual([]);
  });
});
