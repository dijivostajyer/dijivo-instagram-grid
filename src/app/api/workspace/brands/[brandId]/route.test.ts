import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Marka silme rotası (B9-C: rota düzeyinde test yoktu; YIKICI işlem). Mock: gerçek Supabase/ağ YOK.
 * Doğrulananlar: kimlik doğrulaması, sahiplik kontrolü (başkasının markası → 404 ve HİÇBİR silme yok), silmelerin
 * kullanıcı kapsamı, depolama ön eki ve hata durumunda ayrıntı sızmaması.
 */
const state = vi.hoisted(() => ({
  log: [] as string[],
  eq: [] as string[],
  tokens: { good: "user-1", other: "user-2" } as Record<string, string>,
  brandOwner: "user-1" as string | null,
  failTable: null as string | null,
  storageFiles: ["f1.png"] as string[],
  removed: [] as string[][],
  listed: [] as string[],
}));

function table(name: string) {
  let op = "select";
  const scope: string[] = [];
  const b: Record<string, unknown> = {
    select: () => b,
    delete: () => { op = "delete"; return b; },
    eq: (column: string, value: unknown) => { scope.push(`${column}=${String(value)}`); return b; },
    maybeSingle: async () => {
      state.log.push(`select:${name}`);
      const owner = scope.find((s) => s.startsWith("user_id="))?.slice(8);
      return { data: state.brandOwner !== null && owner === state.brandOwner ? { id: "brand-1" } : null, error: null };
    },
    then: (resolve: (v: unknown) => unknown) => {
      state.log.push(`${op}:${name}`);
      state.eq.push(`${op}:${name}:${scope.join(",")}`);
      return Promise.resolve(state.failTable === name ? { data: null, error: { name: "PostgrestError", message: "sahte-gizli-ayrinti" } } : { data: null, error: null }).then(resolve);
    },
  };
  return b;
}

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: { getUser: async (token: string) => (state.tokens[token] ? { data: { user: { id: state.tokens[token] } }, error: null } : { data: { user: null }, error: { message: "bad" } }) },
    from: (name: string) => table(name),
    storage: {
      from: () => ({
        list: async (prefix: string) => { state.listed.push(prefix); return { data: state.storageFiles.map((n) => ({ name: n, id: "x" })), error: null }; },
        remove: async (paths: string[]) => { state.removed.push(paths); return { data: [], error: null }; },
      }),
    },
  }),
}));

import { DELETE } from "./route";

const call = (token: string | null = "good", brandId = "brand-1") =>
  DELETE(new Request("http://localhost/api/workspace/brands/x", { method: "DELETE", headers: token ? { authorization: `Bearer ${token}` } : {} }), { params: Promise.resolve({ brandId }) });
const deletes = () => state.log.filter((l) => l.startsWith("delete:"));

beforeEach(() => {
  state.log = []; state.eq = []; state.brandOwner = "user-1"; state.failTable = null; state.removed = []; state.listed = [];
  process.env.SUPABASE_URL = "https://proj.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("DELETE /api/workspace/brands/[brandId]", () => {
  it("oturum yok / geçersiz token → 401; hiçbir sorgu, silme veya depolama işlemi yok", async () => {
    for (const token of [null, "gecersiz"]) expect((await call(token)).status).toBe(401);
    expect(state.log).toEqual([]);
    expect(state.listed).toEqual([]);
  });

  it("başkasının markası → 404; HİÇBİR silme ve depolama silmesi yapılmaz", async () => {
    const response = await call("other"); // user-2, marka user-1'in
    expect(response.status).toBe(404);
    expect(deletes()).toEqual([]);
    expect(state.removed).toEqual([]);
  });

  it("sahip siler: depolama `<userId>/<brandId>` önekinden listelenip silinir; tüm tablo silmeleri kullanıcı kapsamlıdır (takvim yalnız sahiplik doğrulandıktan sonra)", async () => {
    const response = await call("good");
    expect(response.status).toBe(200);
    expect(state.listed[0]).toBe("user-1/brand-1");
    expect(state.removed).toEqual([["user-1/brand-1/f1.png"]]);
    const scoped = state.eq.filter((e) => e.startsWith("delete:") && !e.startsWith("delete:calendar_items"));
    expect(scoped.length).toBe(4);
    for (const entry of scoped) expect(entry).toContain("user_id=user-1");
    expect(state.log.indexOf("select:workspace_brands")).toBeLessThan(state.log.indexOf("delete:calendar_items")); // sahiplik ÖNCE
  });

  it("tablo silmesi hata verirse 500 genel mesaj; sağlayıcı ayrıntısı sızmaz", async () => {
    state.failTable = "workspace_posts";
    const response = await call("good");
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("sahte-gizli-ayrinti");
  });

  it("sunucu yapılandırması eksikse (SUPABASE_URL yok) 401/yetkisiz: silme yok", async () => {
    delete process.env.SUPABASE_URL;
    expect((await call("good")).status).toBe(401);
    expect(state.log).toEqual([]);
  });
});
