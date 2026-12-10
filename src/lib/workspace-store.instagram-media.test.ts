import type { User } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * İçe aktarılan Instagram medyasının kayıt sırasında Storage'a kopyalanması (materializeMedia).
 * Ağ ve Supabase yok: CDN `fetch` ve Storage yükleyicisi taklit edilir.
 */
const uploads = vi.hoisted(() => ({ blob: [] as Array<{ purpose: string; objectId?: string; mime: string }>, failBlob: false }));

vi.mock("./workspace-media-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace-media-store")>();
  return {
    ...actual,
    uploadWorkspaceMedia: vi.fn(async () => {
      throw new Error("Instagram medyası genel yükleyiciye gitmemeli");
    }),
    uploadWorkspaceMediaBlob: vi.fn(async (_blob: Blob, mime: string, purpose: string, objectId?: string) => {
      if (uploads.failBlob) throw new Error("Storage kapalı");
      uploads.blob.push({ purpose, objectId, mime });
      return `storage:workspace-media/user-1/${purpose}/${objectId}.${mime === "video/mp4" ? "mp4" : "jpg"}`;
    }),
  };
});

import { createBrandState, getDefaultAppState } from "./brand-ops";
import { isAlreadyExistsError } from "./workspace-media-store";
import { materializeMedia, mediaRefFromColumn, resetInstagramMediaFailures } from "./workspace-store";

const NOW = Date.now();
const oe = (offsetMs: number) => Math.floor((NOW + offsetMs) / 1000).toString(16);
const cdn = (file: string, expiresIn = 3 * 24 * 3600 * 1000) => `https://scontent-man2-1.cdninstagram.com/v/t51/${file}?oh=sig&oe=${oe(expiresIn)}`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const USER = { id: "user-1" } as User;

let cdnStatus: Record<string, number> = {};
let fetchCalls: string[] = [];

beforeEach(() => {
  uploads.blob = [];
  uploads.failBlob = false;
  cdnStatus = {};
  fetchCalls = [];
  resetInstagramMediaFailures();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    fetchCalls.push(input);
    const status = cdnStatus[new URL(input).pathname] ?? 200;
    if (status !== 200) return new Response("forbidden", { status });
    const video = input.includes(".mp4");
    const bytes = video ? MP4 : JPEG;
    return new Response(bytes as BodyInit, { headers: { "content-type": video ? "video/mp4" : "image/jpeg", "content-length": String(bytes.byteLength) } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function importedState(overrides: { profile?: string; posts?: Parameters<typeof createBrandState>[1]["importedPosts"] } = {}) {
  const result = createBrandState(getDefaultAppState(), {
    name: "Dijivo",
    username: "dijivocom",
    profileImageUrl: overrides.profile ?? cdn("profile.jpg"),
    importedPosts: overrides.posts ?? [
      { id: "IMG1", thumbnailUrl: cdn("img.jpg"), type: "post", caption: "Satır 1\nSatır 2" },
      { id: "REEL1", thumbnailUrl: cdn("reel.jpg"), videoUrl: cdn("reel.mp4"), permalinkUrl: "https://www.instagram.com/p/REEL1/", type: "reel" },
      { id: "CAR1", thumbnailUrl: cdn("c1.jpg"), extraImageUrls: [cdn("c2.jpg"), cdn("c3.jpg")], type: "carousel" },
    ],
  }, new Date(NOW))!;
  return { state: result.state, brandId: result.brand.id };
}

const posts = (state: Awaited<ReturnType<typeof materializeMedia>>) => state.projects![0].existingPosts;

describe("İçe aktarılan Instagram medyasının kalıcılığı", () => {
  it("profil, normal gönderi, reel (görsel + video) ve carousel'in tüm görselleri markanın önekine kopyalanır", async () => {
    const { state, brandId } = importedState();
    const result = await materializeMedia(state, USER, new Map());
    expect(result.brands![0].profileImageUrl).toMatch(new RegExp(`^storage:workspace-media/user-1/${brandId}/profile/ig-`));
    const [image, reel, carousel] = posts(result);
    expect(image.imageUrl).toMatch(new RegExp(`/${brandId}/post/ig-[0-9a-f]+\\.jpg$`));
    expect(image.caption).toBe("Satır 1\nSatır 2");
    expect(reel.imageUrl).toMatch(/\/post\/ig-/);
    expect(reel.videoUrl).toMatch(new RegExp(`/${brandId}/video/ig-[0-9a-f]+\\.mp4$`));
    expect(reel.mediaType).toBe("video");
    expect(carousel.postType).toBe("carousel");
    expect(carousel.imageUrl).toMatch(/\/post\/ig-/);
    expect(carousel.extraImageUrls).toHaveLength(2);
    expect(carousel.extraImageUrls!.every((url) => url.startsWith(`storage:workspace-media/user-1/${brandId}/post/ig-`))).toBe(true);
    // Sıra korunur: ek görseller farklı nesnelerdir.
    expect(new Set(carousel.extraImageUrls).size).toBe(2);
  });

  it("aynı medya tekrar kaydedildiğinde/yeniden aktarıldığında aynı nesne kimliği kullanılır (yeni kopya yok)", async () => {
    const { state } = importedState();
    await materializeMedia(state, USER, new Map());
    // Yüklemeler paralel olduğundan sıra değil küme karşılaştırılır.
    const first = uploads.blob.map((upload) => `${upload.purpose}|${upload.objectId}`).sort();
    uploads.blob = [];
    // Yeni oturum (boş önbellek) ve yeniden imzalanmış bağlantılar: kimlikler aynı kalır.
    const resigned = JSON.parse(JSON.stringify(state).replaceAll("oh=sig", "oh=resigned"));
    await materializeMedia(resigned, USER, new Map());
    expect(uploads.blob.map((upload) => `${upload.purpose}|${upload.objectId}`).sort()).toEqual(first);
  });

  it("süresi dolmuş görsel: ağa çıkılmaz, özgün bağlantı korunur, kayıt bozulmaz", async () => {
    const expired = cdn("old.jpg", -3600 * 1000);
    const { state } = importedState({ posts: [{ id: "OLD", thumbnailUrl: expired, type: "post", caption: "korunur" }] });
    const result = await materializeMedia(state, USER, new Map());
    expect(posts(result)[0]).toMatchObject({ imageUrl: expired, caption: "korunur" });
    expect(fetchCalls.some((url) => url.includes("old.jpg"))).toBe(false);
  });

  it("CDN 403: görsel özgün bağlantıyla kalır ve aynı oturumda tekrar indirilmez", async () => {
    const url = cdn("gone.jpg");
    cdnStatus[new URL(url).pathname] = 403;
    const { state } = importedState({ posts: [{ id: "GONE", thumbnailUrl: url, type: "post" }] });
    const cache = new Map();
    expect(posts(await materializeMedia(state, USER, cache))[0].imageUrl).toBe(url);
    expect(posts(await materializeMedia(state, USER, cache))[0].imageUrl).toBe(url);
    expect(fetchCalls.filter((call) => call.includes("gone.jpg"))).toHaveLength(1);
  });

  it("geçici hata (Storage kapalı) önbelleğe alınmaz; sonraki kayıt yeniden dener", async () => {
    const { state } = importedState({ posts: [{ id: "IMG1", thumbnailUrl: cdn("img.jpg"), type: "post" }] });
    const cache = new Map();
    uploads.failBlob = true;
    expect(posts(await materializeMedia(state, USER, cache))[0].imageUrl).toBe(cdn("img.jpg"));
    uploads.failBlob = false;
    expect(posts(await materializeMedia(state, USER, cache))[0].imageUrl).toMatch(/^storage:workspace-media\//);
  });

  it("reel videosu indirilemezse kapak + Instagram bağlantısı yedeği kullanılır; kayıt sürer", async () => {
    const video = cdn("dead.mp4");
    cdnStatus[new URL(video).pathname] = 410;
    const { state } = importedState({ posts: [{ id: "R", thumbnailUrl: cdn("cover.jpg"), videoUrl: video, permalinkUrl: "https://www.instagram.com/p/R/", type: "reel" }] });
    const [reel] = posts(await materializeMedia(state, USER, new Map()));
    expect(reel.videoUrl).toBeUndefined();
    expect(reel.mediaType).toBe("image");
    expect(reel.externalUrl).toBe("https://www.instagram.com/p/R/");
    expect(reel.imageUrl).toMatch(/^storage:workspace-media\//);
  });

  it("carousel'de tek görsel başarısız olursa diğerleri kopyalanır, sıra ve sayı korunur", async () => {
    const broken = cdn("c2.jpg");
    cdnStatus[new URL(broken).pathname] = 404;
    const { state } = importedState({ posts: [{ id: "C", thumbnailUrl: cdn("c1.jpg"), extraImageUrls: [broken, cdn("c3.jpg")], type: "carousel" }] });
    const [carousel] = posts(await materializeMedia(state, USER, new Map()));
    expect(carousel.extraImageUrls).toHaveLength(2);
    expect(carousel.extraImageUrls![0]).toBe(broken);
    expect(carousel.extraImageUrls![1]).toMatch(/^storage:workspace-media\//);
  });
});

describe("DB sütunu okuma ve Storage çakışması", () => {
  it("http(s) bağlantısı Storage yolu sanılmaz; çıplak yol referansa çevrilir", () => {
    expect(mediaRefFromColumn("https://scontent.cdninstagram.com/v/a.jpg?oe=1")).toBe("https://scontent.cdninstagram.com/v/a.jpg?oe=1");
    expect(mediaRefFromColumn("user-1/brand/post/x.jpg")).toBe("storage:workspace-media/user-1/brand/post/x.jpg");
    expect(mediaRefFromColumn(null)).toBeUndefined();
  });

  it("'nesne zaten var' yanıtı tekrar kopya yerine mevcut nesnenin kullanılması olarak tanınır", () => {
    expect(isAlreadyExistsError({ statusCode: "409", message: "x" })).toBe(true);
    expect(isAlreadyExistsError({ error: "Duplicate", message: "The resource already exists" })).toBe(true);
    expect(isAlreadyExistsError({ statusCode: "403", message: "new row violates row-level security policy" })).toBe(false);
    expect(isAlreadyExistsError(null)).toBe(false);
  });
});
