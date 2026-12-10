// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Carousel kalıcılığı: hook → autosave → gerçek pushWorkspace → sahte Supabase
 * tabloları → yeni oturumda gerçek pullWorkspace. DB'de `extra_image_paths`
 * çıplak yol dizisidir (storage: öneki yok); uygulamada `extraImageUrls`.
 */
const fake = vi.hoisted(() => ({
  tables: {} as Record<string, Map<string, Record<string, unknown>>>,
  prefsWrites: 0,
  /** Migration uygulanmamış DB'yi taklit eder: extra_image_paths sütunu yok. */
  extraColumnMissing: false,
}));

vi.mock("../lib/image-store", () => ({
  isImageRef: (value: string) => value.startsWith("idb:"),
  loadImageAsObjectUrl: vi.fn(), persistObjectUrl: vi.fn(), clearStoredImages: vi.fn(), deleteStoredImage: vi.fn(),
}));
vi.mock("../lib/video-store", () => ({
  isVideoRef: (value: string) => value.startsWith("idb-video:"),
  loadVideoAsObjectUrl: vi.fn(), persistVideoObjectUrl: vi.fn(), clearStoredVideos: vi.fn(), deleteStoredVideo: vi.fn(),
}));
vi.mock("../lib/supabase-browser", () => {
  const table = (name: string) => (fake.tables[name] ??= new Map());
  const rows = (name: string) => [...table(name).values()];
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } } }) },
    from: (name: string) => ({
      select: () => ({
        eq: () => Object.assign(Promise.resolve({ data: rows(name), error: null }), {
          maybeSingle: async () => ({ data: rows(name)[0] ?? null, error: null }),
        }),
      }),
      upsert: (input: Record<string, unknown> | Array<Record<string, unknown>>) => {
        const list = Array.isArray(input) ? input : [input];
        if (name === "workspace_posts" && fake.extraColumnMissing && list.some((row) => "extra_image_paths" in row)) {
          const error = { code: "PGRST204", message: "Could not find the 'extra_image_paths' column of 'workspace_posts' in the schema cache" };
          return Object.assign(Promise.resolve({ error }), { select: async () => ({ data: null, error }) });
        }
        for (const row of list) {
          const key = String(row.id ?? row.user_id);
          table(name).set(key, { ...table(name).get(key), ...row });
        }
        if (name === "workspace_prefs") fake.prefsWrites += 1;
        return Object.assign(Promise.resolve({ error: null }), {
          select: async () => ({ data: list.map((row) => ({ id: row.id, project_id: row.project_id })), error: null }),
        });
      },
    }),
    storage: {
      from: () => ({
        createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://proj.supabase.co/storage/v1/object/sign/workspace-media/${path}?token=t` }, error: null }),
      }),
    },
  };
  return { getSupabaseBrowserClient: () => db };
});

import { usePersistedGrid } from "./use-persisted-grid";

const path = (n: string) => `user-1/brand-a/post/${n}.jpg`;
const REF = (n: string) => `storage:workspace-media/${path(n)}`;
const signed = (n: string) => `https://proj.supabase.co/storage/v1/object/sign/workspace-media/${path(n)}?token=t`;
const nine = Array.from({ length: 9 }, (_, i) => `e${i + 1}`);

const row = (id: string, recency: number, extra: Record<string, unknown> = {}) => ({
  id, user_id: "user-1", brand_id: "brand-a", project_id: "p-oct", source: "mevcut",
  image_path: path(id), recency_index: recency, pinned: false, ...extra,
});

function seed() {
  fake.tables = {
    workspace_brands: new Map([["brand-a", { id: "brand-a", user_id: "user-1", name: "Marka", username: "marka" }]]),
    workspace_projects: new Map([
      ["p-oct", { id: "p-oct", user_id: "user-1", brand_id: "brand-a", name: "Ekim", month: 10, year: 2026, created_at: "2026-10-01T00:00:00.000Z", updated_at: "2026-10-01T00:00:00.000Z" }],
    ]),
    workspace_posts: new Map<string, Record<string, unknown>>([
      // Tek fotoğraflı eski kayıt: extra_image_paths hiç yok (migration öncesi satır).
      ["S1", row("S1", 0, { post_type: "post" })],
      // Carousel 2 görsel (1 ek), carousel 10 görsel (9 ek; sıra e1..e9).
      ["C2", row("C2", 1, { post_type: "carousel", extra_image_paths: [path("c2b")] })],
      ["C10", row("C10", 2, { post_type: "carousel", extra_image_paths: nine.map(path) })],
      // Varsayılan '[]' (migration sonrası tek fotoğraflı satır).
      ["S2", row("S2", 3, { post_type: "post", extra_image_paths: [] })],
    ]),
    workspace_prefs: new Map([["user-1", { user_id: "user-1", active_brand_id: "brand-a", active_project_id: "p-oct" }]]),
  };
}

type Hook = { current: ReturnType<typeof usePersistedGrid> };
async function renderReady() {
  const hook = renderHook(() => usePersistedGrid());
  await waitFor(() => expect(hook.result.current.ready).toBe(true));
  return hook;
}
async function saveAfter(change: () => void) {
  const before = fake.prefsWrites;
  act(change);
  await waitFor(() => expect(fake.prefsWrites).toBeGreaterThan(before));
}
const find = (result: Hook, id: string) => result.current.existingPosts.find((post) => post.id === id);

beforeEach(() => {
  seed();
  fake.prefsWrites = 0;
  fake.extraColumnMissing = false;
  localStorage.clear();
});
afterEach(cleanup);

describe("carousel Supabase kalıcılığı", () => {
  it("DB'den okuma: 1, 2 ve 10 görsel sırayla gelir; eski/boş satır ek fotoğrafsız kalır", async () => {
    const { result } = await renderReady();
    expect(find(result, "S1")?.extraImageUrls).toBeUndefined();
    expect(find(result, "S2")?.extraImageUrls).toBeUndefined();
    expect(find(result, "C2")?.extraImageUrls).toEqual([signed("c2b")]);
    const c10 = find(result, "C10");
    expect(c10?.extraImageUrls).toEqual(nine.map(signed)); // sıra korunur
    expect(1 + (c10?.extraImageUrls?.length ?? 0)).toBe(10);
  });

  it("yazma: çıplak yol dizisi, sıra korunur; tek fotoğraflı gönderi '[]' yazar", async () => {
    const { result } = await renderReady();
    await saveAfter(() =>
      result.current.setExistingPosts((posts) =>
        posts.map((post) => (post.id === "S1" ? { ...post, postType: "carousel", extraImageUrls: [REF("z2"), REF("z3"), REF("z4")] } : post)),
      ),
    );
    expect(fake.tables.workspace_posts.get("S1")?.extra_image_paths).toEqual([path("z2"), path("z3"), path("z4")]); // storage: öneki yok
    expect(fake.tables.workspace_posts.get("S2")?.extra_image_paths).toEqual([]);
    expect(fake.tables.workspace_posts.get("S2")?.image_path).toBe(path("S2")); // tek fotoğraf davranışı aynı
  });

  it("sayfa yenileme: yeni oturum yalnız DB'den okur, carousel sırası aynı", async () => {
    const first = await renderReady();
    await saveAfter(() =>
      first.result.current.setExistingPosts((posts) =>
        posts.map((post) => (post.id === "S1" ? { ...post, postType: "carousel", extraImageUrls: [REF("z2"), REF("z3")] } : post)),
      ),
    );
    first.unmount();
    localStorage.clear();
    const second = await renderReady();
    expect(find(second.result, "S1")?.postType).toBe("carousel");
    expect(find(second.result, "S1")?.extraImageUrls).toEqual([signed("z2"), signed("z3")]);
    expect(find(second.result, "C10")?.extraImageUrls).toEqual(nine.map(signed));
  });

  it("istemci sınırı: 12 ek fotoğraf yazılırken en fazla 9'u (toplam 10) gönderilir", async () => {
    const { result } = await renderReady();
    const twelve = Array.from({ length: 12 }, (_, i) => REF(`m${i + 1}`));
    await saveAfter(() =>
      result.current.setExistingPosts((posts) => posts.map((post) => (post.id === "S1" ? { ...post, postType: "carousel", extraImageUrls: twelve } : post))),
    );
    const written = fake.tables.workspace_posts.get("S1")?.extra_image_paths as string[];
    expect(written).toHaveLength(9);
    expect(written).toEqual(Array.from({ length: 9 }, (_, i) => path(`m${i + 1}`)));
  });

  // Modül düzeyindeki "sütun yok" bayrağı kalıcı olduğu için en sonda.
  it("migration uygulanmamışsa (sütun yok) senkron durmaz; satırlar sütunsuz yazılır", async () => {
    fake.extraColumnMissing = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = await renderReady();
    await saveAfter(() => result.current.setExistingPosts((posts) => posts.map((post) => (post.id === "S1" ? { ...post, caption: "değişti" } : post))));
    expect(result.current.syncError).toBeNull();
    expect(fake.tables.workspace_posts.get("S1")?.caption).toBe("değişti");
    expect(fake.tables.workspace_posts.get("S1")).not.toHaveProperty("extra_image_paths");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("extra_image_paths"));
    warn.mockRestore();
  });
});
