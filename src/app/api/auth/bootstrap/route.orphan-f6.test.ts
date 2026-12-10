import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F6 KARAKTERİZASYON testleri (bilinen sınırlama; çözüm ÜRÜN KARARI bekliyor — B9-C raporu).
 * Durum: Auth'ta yetim kullanıcı var (createUser tamam, set_owner tamamlanamadı), owner_id boş, claim süresi dolmuş.
 * Bu testler MEVCUT davranışı kilitler; çözüm seçildiğinde bilinçli olarak güncellenecektir. Mock; gerçek Supabase yok.
 */
const REF = "yprmrkvikhijxznwvjni";
const URL_ = `https://${REF}.supabase.co`;
const ORPHAN = "11111111-1111-4111-8111-111111111111";
const CLAIM = "22222222-2222-4222-8222-222222222222";

const world = vi.hoisted(() => ({
  calls: [] as string[],
  users: [] as Array<{ id: string; email: string }>,
  claimExpired: false,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    rpc: async (name: string) => {
      const key = name.replace("workspace_bootstrap_claim_", "");
      world.calls.push(`rpc:${key}`);
      if (key === "acquire") {
        return world.claimExpired
          ? { data: { status: "acquired", claim_id: CLAIM, pending_user_id: ORPHAN, recovered: true }, error: null }
          : { data: { status: "claim_active", retry_after_seconds: 90 }, error: null };
      }
      if (key === "set_owner") return { data: { status: "owner_set" }, error: null };
      return { data: { status: "recorded" }, error: null };
    },
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: world.users.slice(0, 1) }, error: null }),
        getUserById: async (id: string) => {
          const user = world.users.find((u) => u.id === id);
          return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 404, code: "user_not_found" } };
        },
        createUser: async () => { world.calls.push("auth:createUser"); return { data: { user: null }, error: { status: 500 } }; },
        deleteUser: async () => { world.calls.push("auth:deleteUser"); return { data: {}, error: null }; },
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { owner_id: null }, error: null }) }) }) }),
  }),
}));

import { GET, POST } from "./route";

const post = (email: string) => POST(new Request("http://localhost:3000/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "secret1" }) }) as unknown as Parameters<typeof POST>[0]);

beforeEach(() => {
  world.calls = [];
  world.users = [{ id: ORPHAN, email: "yetim@example.com" }];
  world.claimExpired = false;
  process.env.EXPECTED_SUPABASE_PROJECT_REF = REF;
  process.env.SUPABASE_URL = URL_;
  process.env.NEXT_PUBLIC_SUPABASE_URL = URL_;
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number) => { if ((ms ?? 0) <= 1000) { cb(); return 0; } return real(cb, ms); }) as unknown as typeof setTimeout);
});
afterEach(() => vi.restoreAllMocks());

describe("F6: yetim kullanıcı (owner boş) — mevcut davranış", () => {
  it("1) GET canBootstrap:false döner → arayüz kurtarma formunu HİÇ sunmaz (F6'nın kendisi); yalnız giriş formu görünür", async () => {
    const response = await GET();
    expect(await response.json()).toEqual({ canBootstrap: false });
  });

  it("2) kurtarma YALNIZ API'den mümkün: claim süresi dolunca herhangi bir iyi biçimli POST yetimi owner yapar; yeni kullanıcı OLUŞMAZ, yetim SİLİNMEZ", async () => {
    world.claimExpired = true;
    const response = await post("baska@example.com"); // yetimin e-postası değil
    expect(response.status).toBe(409); // sahip yetim oldu; bu istek hesap sahibi değil
    expect(world.calls).toContain("rpc:set_owner");
    expect(world.calls).not.toContain("auth:createUser");
    expect(world.calls).not.toContain("auth:deleteUser");
  });

  it("3) yetimin kendi e-postasıyla aynı POST 201 döner (owner yetim olur)", async () => {
    world.claimExpired = true;
    expect((await post("YETIM@example.com")).status).toBe(201);
    expect(world.calls).toContain("rpc:set_owner");
    expect(world.calls).not.toContain("auth:createUser");
  });

  it("4) claim süresi dolmadan kurtarma YOK: 409 BOOTSTRAP_IN_PROGRESS, hiçbir yazma yapılmaz", async () => {
    const response = await post("yetim@example.com");
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("BOOTSTRAP_IN_PROGRESS");
    expect(world.calls).toEqual(["rpc:acquire"]);
  });
});
