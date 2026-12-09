import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Instagram içe aktarma rotası (B9-C: rota düzeyinde test yoktu). Mock: gerçek Supabase, Bright Data veya ağ YOK.
 * Doğrulananlar: kimlik doğrulaması, girdi doğrulaması, sağlayıcı yapılandırması, işin yalnız sahibine görünmesi ve
 * FATURALI dış çağrının (startProfileImport) kimlik doğrulaması olmadan ASLA yapılmaması.
 */
const state = vi.hoisted(() => ({
  users: { good: "user-1", other: "user-2" } as Record<string, string>,
  inserted: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  eqCalls: [] as Array<[string, unknown]>,
  job: null as null | Record<string, unknown>,
  insertError: false,
  provider: null as unknown,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: {
      getUser: async (token: string) => (state.users[token] ? { data: { user: { id: state.users[token] } }, error: null } : { data: { user: null }, error: { message: "bad" } }),
    },
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        state.inserted.push(row);
        return { select: () => ({ single: async () => (state.insertError ? { data: null, error: { name: "E", code: "23505" } } : { data: { id: "3c2f6a5e-0000-4000-8000-000000000001" }, error: null }) }) };
      },
      select: () => {
        const chain = {
          eq: (column: string, value: unknown) => { state.eqCalls.push([column, value]); return chain; },
          gt: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: async () => ({ data: state.job && state.eqCalls.some(([c, v]) => c === "user_id" && v === state.job!.owner) ? state.job : null, error: null }),
        };
        return chain;
      },
      update: (patch: Record<string, unknown>) => { state.updates.push(patch); return { eq: async () => ({ error: null }) }; },
    }),
  }),
}));
vi.mock("@/lib/instagram/provider", () => ({ createInstagramProvider: () => state.provider }));

import { BrightDataInstagramProvider } from "@/lib/instagram/brightdata";
import { GET, POST } from "./route";

const NO_NETWORK = async () => { throw new Error("ağ çağrısı yapılmamalı"); };
const makeProvider = () => {
  const provider = new BrightDataInstagramProvider({ apiKey: "k", datasetId: "d", fetchImpl: NO_NETWORK as never });
  const start = vi.spyOn(provider, "startProfileImport").mockResolvedValue("snapshot-1");
  const poll = vi.spyOn(provider, "getProfileImport").mockResolvedValue({ status: "preparing" });
  return { provider, start, poll };
};
const post = (body: unknown, token: string | null = "good") =>
  POST(new Request("http://localhost/api/instagram/profile-import", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }) as never);
const get = (jobId: string, token: string | null = "good") =>
  GET(new Request(`http://localhost/api/instagram/profile-import?jobId=${jobId}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }) as never);

beforeEach(() => {
  state.inserted = []; state.updates = []; state.eqCalls = []; state.job = null; state.insertError = false; state.provider = null;
  process.env.SUPABASE_URL = "https://proj.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("POST /api/instagram/profile-import", () => {
  it("URL yok → 400; kimlik doğrulaması ve sağlayıcıya gidilmez", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    expect((await post({})).status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("oturum yok / geçersiz token → 401; FATURALI sağlayıcı çağrısı YAPILMAZ, iş kaydı oluşmaz", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    for (const token of [null, "gecersiz"]) {
      expect((await post({ url: "https://www.instagram.com/dijivo/" }, token)).status).toBe(401);
    }
    expect(start).not.toHaveBeenCalled();
    expect(state.inserted).toEqual([]);
  });

  it("geçersiz Instagram bağlantısı → 400; sağlayıcı çağrılmaz", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    expect((await post({ url: "https://example.com/dijivo" })).status).toBe(400);
    expect(start).not.toHaveBeenCalled();
  });

  it("sağlayıcı yapılandırılmamış (INSTAGRAM_* boş) → 503 INSTAGRAM_PROVIDER_NOT_CONFIGURED; dış çağrı yok", async () => {
    state.provider = null;
    const response = await post({ url: "https://www.instagram.com/dijivo/" });
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("INSTAGRAM_PROVIDER_NOT_CONFIGURED");
  });

  it("aynı kullanıcı + profil için süren iş varsa yeniden kullanılır; ikinci FATURALI çalıştırma başlatılmaz", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    state.job = { id: "3c2f6a5e-0000-4000-8000-0000000000aa", snapshot_id: "sd_inflight", owner: "user-1" };
    const response = await post({ url: "https://www.instagram.com/dijivo/" });
    expect(response.status).toBe(202);
    expect((await response.json()).jobId).toBe("3c2f6a5e-0000-4000-8000-0000000000aa");
    expect(start).not.toHaveBeenCalled();
    expect(state.inserted).toEqual([]);
  });

  it("süren iş başka sağlayıcıya aitse yeniden kullanılmaz; yeni iş başlatılır", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    state.job = { id: "3c2f6a5e-0000-4000-8000-0000000000bb", snapshot_id: "apify:RUN1", owner: "user-1" };
    expect((await post({ url: "https://www.instagram.com/dijivo/" })).status).toBe(202);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("geçerli istek: kullanıcı kimliğiyle iş kaydı (user_id = oturum sahibi), 202 + jobId; sağlayıcı yalnız kullanıcı adıyla çağrılır", async () => {
    const { provider, start } = makeProvider(); state.provider = provider;
    const response = await post({ url: "https://www.instagram.com/dijivo/", user_id: "user-2" /* istemci kimliği YOK SAYILMALI */ });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, status: "preparing", jobId: "3c2f6a5e-0000-4000-8000-000000000001" });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith("dijivo");
    expect(state.inserted).toEqual([{ user_id: "user-1", username: "dijivo", snapshot_id: "snapshot-1" }]);
  });

  it("iş kaydı yazılamazsa 500 genel mesaj (ayrıntı sızmaz)", async () => {
    const { provider } = makeProvider(); state.provider = provider; state.insertError = true;
    const response = await post({ url: "https://www.instagram.com/dijivo/" });
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("23505");
  });
});

describe("GET /api/instagram/profile-import", () => {
  const JOB = "3c2f6a5e-0000-4000-8000-000000000001";
  it("oturum yok → 401", async () => { expect((await get(JOB, null)).status).toBe(401); });
  it("jobId biçimi geçersiz → 400 (sorgu yapılmaz)", async () => {
    expect((await get("../../etc")).status).toBe(400);
    expect(state.eqCalls).toEqual([]);
  });
  it("başkasının işi → 404 (sorgu user_id ile kapsamlanır, iş sızmaz)", async () => {
    state.job = { id: JOB, owner: "user-2", username: "dijivo", snapshot_id: "s", status: "ready", attempt_count: 0, profile: { gizli: true }, warnings: [], expires_at: new Date(Date.now() + 60_000).toISOString() };
    const response = await get(JOB, "good"); // user-1 isteği
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain("gizli");
    expect(state.eqCalls).toContainEqual(["user_id", "user-1"]);
  });
  it("hazır iş yalnız sahibine döner", async () => {
    state.job = { id: JOB, owner: "user-1", username: "dijivo", snapshot_id: "s", status: "ready", attempt_count: 0, profile: { username: "dijivo" }, warnings: [], expires_at: new Date(Date.now() + 60_000).toISOString() };
    const response = await get(JOB, "good");
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("ready");
  });
  it("süresi dolmuş iş → 504 ve iş 'failed' işaretlenir; sağlayıcıya gidilmez", async () => {
    const { provider, poll } = makeProvider(); state.provider = provider;
    state.job = { id: JOB, owner: "user-1", username: "dijivo", snapshot_id: "s", status: "preparing", attempt_count: 1, profile: null, warnings: [], expires_at: new Date(Date.now() - 1000).toISOString() };
    expect((await get(JOB)).status).toBe(504);
    expect(poll).not.toHaveBeenCalled();
    expect(state.updates).toContainEqual(expect.objectContaining({ status: "failed" }));
  });
  it("hazırlanıyor → 202; deneme sayacı artar", async () => {
    const { provider } = makeProvider(); state.provider = provider;
    state.job = { id: JOB, owner: "user-1", username: "dijivo", snapshot_id: "s", status: "preparing", attempt_count: 2, profile: null, warnings: [], expires_at: new Date(Date.now() + 60_000).toISOString() };
    expect((await get(JOB)).status).toBe(202);
    expect(state.updates).toContainEqual({ attempt_count: 3 });
  });
});
