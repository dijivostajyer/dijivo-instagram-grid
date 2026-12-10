import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Sentetik değerler; gerçek token/anahtar değildir.
const TOKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SIGNED = "sgn9fixture7value";
const BEARER = "bearerfixture7value";
const TOKEN_PARTS = [TOKEN, TOKEN.slice(0, 8), TOKEN.slice(-12), SIGNED, BEARER];

const fake = vi.hoisted(() => ({ message: "" }));

/** Storage/DB her çağrıda hassas içerikli bir hata döndürür (gerçek Supabase mesajlarını taklit eder). */
vi.mock("@supabase/supabase-js", () => {
  const failure = () => ({ name: "StorageApiError", code: "404", message: fake.message });
  const bucket = {
    upload: async () => ({ error: failure() }),
    download: async () => ({ data: null, error: failure() }),
    remove: async () => ({ error: failure() }),
    createSignedUrl: async () => ({ data: null, error: failure() }),
  };
  const table = () => {
    const builder: Record<string, unknown> = {};
    for (const name of ["select", "eq", "gt", "is", "update", "insert", "order", "limit"]) builder[name] = () => builder;
    builder.maybeSingle = async () => ({ data: null, error: failure() });
    builder.then = (resolve: (value: unknown) => unknown) => resolve({ data: null, error: failure() });
    return builder;
  };
  return { createClient: () => ({ storage: { from: () => bucket }, from: table, auth: { getUser: async () => ({ data: { user: { id: "u" } }, error: null }) } }) };
});

import { createSupabaseShareDriver } from "./supabase-share-store";

const config = { url: "https://proj.supabase.co", secretKey: "test-service-key", bucket: "share-images", mediaBucket: "share-media", workspaceBucket: "workspace-media", ttlDays: 30 } as never;

let logged: string[] = [];
function capture() {
  logged = [];
  const sink = (...args: unknown[]) => { logged.push(JSON.stringify(args, (_k, v) => (v instanceof Error ? { name: v.name, message: v.message, stack: v.stack } : v))); };
  vi.spyOn(console, "error").mockImplementation(sink);
  vi.spyOn(console, "warn").mockImplementation(sink);
  vi.spyOn(console, "info").mockImplementation(sink);
}
function expectNoSecrets() {
  const all = logged.join("\n");
  expect(all.length).toBeGreaterThan(0);
  for (const part of TOKEN_PARTS) expect(all).not.toContain(part);
}

beforeEach(() => {
  process.env.SUPABASE_URL = "https://proj.supabase.co";
  process.env.SUPABASE_SECRET_KEY = "test-service-key";
  fake.message = `Object not found: shares/${TOKEN}/0-a.png | https://proj.supabase.co/storage/v1/object/sign/share-images/shares/${TOKEN}/0-a.png?token=${SIGNED} | /share/${TOKEN} | Authorization: Bearer ${BEARER}`;
  capture();
});
afterEach(() => vi.restoreAllMocks());

describe("Supabase Storage/DB hata logları ham token, signed URL ve bearer içermez", () => {
  it.each([
    ["upload", (d: ReturnType<typeof createSupabaseShareDriver>) => d.upload(`shares/${TOKEN}/0-a.png`, new Uint8Array(1), "image/png")],
    ["uploadMedia", (d: ReturnType<typeof createSupabaseShareDriver>) => d.uploadMedia(`media/${TOKEN}/0-a.mp4`, new Uint8Array(1), "video/mp4")],
    ["remove", (d: ReturnType<typeof createSupabaseShareDriver>) => d.remove([`shares/${TOKEN}/0-a.png`])],
    ["removeMedia", (d: ReturnType<typeof createSupabaseShareDriver>) => d.removeMedia([`media/${TOKEN}/0-a.mp4`])],
    ["sign", (d: ReturnType<typeof createSupabaseShareDriver>) => d.sign(`shares/${TOKEN}/0-a.png`, 60)],
    ["signMedia", (d: ReturnType<typeof createSupabaseShareDriver>) => d.signMedia(`media/${TOKEN}/0-a.mp4`, 60)],
    ["find", (d: ReturnType<typeof createSupabaseShareDriver>) => d.find(TOKEN)],
    ["insert", (d: ReturnType<typeof createSupabaseShareDriver>) => d.insert({ token: TOKEN, version: 1, created_at: "x", payload: {}, expires_at: "y", revoked_at: null })],
    ["revoke", (d: ReturnType<typeof createSupabaseShareDriver>) => d.revoke(TOKEN, "2026-12-01T00:00:00.000Z")],
  ])("%s", async (_name, run) => {
    const driver = createSupabaseShareDriver(config);
    await expect(run(driver)).rejects.toBeDefined();
    expectNoSecrets();
    // Teşhis bilgisi korunur: adım, hata adı ve maskelenmiş mesaj.
    const all = logged.join("\n");
    expect(all).toContain("[share-api]");
    expect(all).toContain("StorageApiError");
    expect(all).toContain("[REDACTED]");
    expect(all).toContain("Object not found");
  });
});

describe("route logları", () => {
  it("DELETE /api/shares/[token]: store hatası loglanırken token ve sorgu maskelenir; kullanıcıya genel hata döner", async () => {
    vi.resetModules();
    vi.doMock("@/lib/share-store", () => ({
      getShareStore: () => ({ peek: async () => { throw new Error(fake.message); }, revoke: async () => undefined }),
    }));
    vi.doMock("@/lib/server-auth", () => ({ authenticateRequest: async () => ({ ok: true, userId: "u1" }) }));
    const { DELETE } = await import("@/app/api/shares/[token]/route");
    const response = await DELETE(new Request(`https://app.test/api/shares/${TOKEN}`, { method: "DELETE", headers: { authorization: `Bearer ${BEARER}` } }), { params: Promise.resolve({ token: TOKEN }) });
    expect(response.status).toBe(500);
    const body = JSON.stringify(await response.json());
    expect(body).not.toContain(TOKEN); // kullanıcıya ham hata da dönmez
    expectNoSecrets();
    expect(logged.join("\n")).toContain("revoke_snapshot");
  });

  it("POST /api/shares: oluşturma hatası loglanırken maskelenir ve requestId korunur", async () => {
    vi.resetModules();
    vi.doMock("@/lib/share-store", () => ({
      getShareStore: () => ({ create: async () => { throw new Error(fake.message); } }),
    }));
    vi.doMock("@/lib/server-auth", () => ({ authenticateRequest: async () => ({ ok: true, userId: "u1" }) }));
    const { POST } = await import("@/app/api/shares/route");
    const input = { brand: { name: "B", username: "b" }, cells: [{ id: "c", source: "mevcut", imageUrl: "data:image/png;base64,iVBORw0KGgo=", position: 0, row: 0, column: 0, pinned: false }] };
    const response = await POST(new Request("https://app.test/api/shares", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${BEARER}` }, body: JSON.stringify(input) }));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await response.json())).not.toContain(TOKEN);
    const all = logged.join("\n");
    expect(all).toContain("Snapshot oluşturulamadı");
    expect(all).toContain("requestId");
    for (const part of TOKEN_PARTS) expect(all).not.toContain(part);
  });
});
