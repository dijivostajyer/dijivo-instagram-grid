import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B5: owner (workspace_bootstrap.owner_id) yetkisi ile Auth `authenticated` rolü AYRI kavramlardır.
 * `authorizeBackupOwner` matrisi: giriş yapmış herhangi bir kullanıcı owner DEĞİLDİR. Gerçek Supabase/ağ yok.
 */
const state = vi.hoisted(() => ({
  user: "11111111-1111-4111-8111-111111111111" as string | null,
  authError: false,
  owner: { data: { owner_id: "11111111-1111-4111-8111-111111111111" } as { owner_id: string | null } | null, error: null as { code?: string; message?: string } | null },
  calls: [] as string[],
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      getUser: async () => {
        state.calls.push("getUser");
        if (state.authError || !state.user) return { data: { user: null }, error: { message: "JWT expired" } };
        return { data: { user: { id: state.user } }, error: null };
      },
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            state.calls.push(`select:${table}`);
            return state.owner;
          },
        }),
      }),
    }),
  }),
}));

import { authorizeBackupOwner } from "./server";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const env = { SUPABASE_URL: "https://proj.supabase.co", SUPABASE_SECRET_KEY: "test-key" } as unknown as NodeJS.ProcessEnv;
const req = (token: string | null = "t") => new Request("https://app.test/api/backups", { headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeEach(() => {
  state.user = OWNER;
  state.authError = false;
  state.owner = { data: { owner_id: OWNER }, error: null };
  state.calls = [];
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("authorizeBackupOwner: owner ≠ authenticated", () => {
  it("owner eşleşirse izin verir", async () => {
    const result = await authorizeBackupOwner(req(), env);
    expect(result).toEqual({ ok: true, userId: OWNER });
  });

  it("Authorization yok → 401; owner tablosuna hiç bakılmaz", async () => {
    const result = await authorizeBackupOwner(req(null), env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
    expect(state.calls).not.toContain("select:workspace_bootstrap");
  });

  it("geçersiz/süresi dolmuş token → 401", async () => {
    state.authError = true;
    const result = await authorizeBackupOwner(req(), env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(401);
  });

  it("giriş yapmış ama owner DEĞİL → 403", async () => {
    state.user = OTHER;
    const result = await authorizeBackupOwner(req(), env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("owner_id BOŞ (yarım kalmış/sahipsiz kurulum) → kimse owner sayılmaz: 403 (sessizce yanlış owner atanmaz)", async () => {
    state.owner = { data: { owner_id: null }, error: null };
    const result = await authorizeBackupOwner(req(), env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("workspace_bootstrap satırı yok → 403", async () => {
    state.owner = { data: null, error: null };
    const result = await authorizeBackupOwner(req(), env);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(403);
  });

  it("owner sorgusu hata verirse → 500 genel mesaj; ham hata/ayrıntı sızmaz ve yetki VERİLMEZ", async () => {
    state.owner = { data: null, error: { code: "42501", message: "permission denied for table (gizli)" } };
    const result = await authorizeBackupOwner(req(), env);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(500);
      expect(JSON.stringify(await result.response.json())).not.toContain("gizli");
    }
  });

  it("sunucu yapılandırması eksik → 503; hiçbir sorgu yapılmaz", async () => {
    const result = await authorizeBackupOwner(req(), {} as unknown as NodeJS.ProcessEnv);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(503);
    expect(state.calls).toEqual([]);
  });
});
