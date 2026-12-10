import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * B5: clear-all yalnız workspace owner'ına açıktır. Owner boş/tutarsız/okunamaz olduğunda HİÇBİR şey silinmez.
 * Gerçek Supabase/ağ yok.
 */
const state = vi.hoisted(() => ({
  log: [] as string[],
  user: "11111111-1111-4111-8111-111111111111" as string | null,
  owner: { data: { owner_id: "11111111-1111-4111-8111-111111111111" } as { owner_id: string | null } | null, error: null as { code?: string; message?: string } | null },
}));

function chain(table: string) {
  const b: Record<string, unknown> = {
    select: () => b, delete: () => { state.log.push(`delete:${table}`); return b; }, eq: () => b, in: () => b, not: () => b,
    maybeSingle: async () => { state.log.push(`select:${table}`); return state.owner; },
    then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
  };
  return b;
}

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: { getUser: async () => (state.user ? { data: { user: { id: state.user } }, error: null } : { data: { user: null }, error: { message: "invalid" } }) },
    storage: { from: () => ({ list: async () => ({ data: [], error: null }), remove: async () => ({ data: [], error: null }) }) },
    from: (table: string) => chain(table),
  }),
}));

import { POST } from "./route";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const call = (token: string | null = "t") =>
  POST(new Request("https://app.test/api/workspace/clear-all", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} }) as unknown as Parameters<typeof POST>[0]);
const deletes = () => state.log.filter((entry) => entry.startsWith("delete:"));

beforeEach(() => {
  state.log = [];
  state.user = OWNER;
  state.owner = { data: { owner_id: OWNER }, error: null };
  process.env.SUPABASE_URL = "https://proj.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("clear-all: owner yetkisi", () => {
  it("oturum yok → 401; hiçbir şey silinmez", async () => {
    state.user = null;
    expect((await call(null)).status).toBe(401);
    expect(deletes()).toEqual([]);
  });

  it("owner_id BOŞ (sahipsiz kurulum) → 403; silme yok", async () => {
    state.owner = { data: { owner_id: null }, error: null };
    expect((await call()).status).toBe(403);
    expect(deletes()).toEqual([]);
  });

  it("owner satırı yok → 403; silme yok", async () => {
    state.owner = { data: null, error: null };
    expect((await call()).status).toBe(403);
    expect(deletes()).toEqual([]);
  });

  it("owner başka kullanıcı (kimlik uyuşmuyor) → 403; silme yok", async () => {
    state.user = OTHER;
    expect((await call()).status).toBe(403);
    expect(deletes()).toEqual([]);
  });

  it("owner okunamadı (DB hatası) → 500; yetki verilmez ve silme yok; ayrıntı sızmaz", async () => {
    state.owner = { data: null, error: { code: "42501", message: "permission denied (gizli)" } };
    const response = await call();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("gizli");
    expect(deletes()).toEqual([]);
  });
});
