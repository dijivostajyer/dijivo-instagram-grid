import { afterEach, describe, expect, it, vi } from "vitest";

import { ApifyInstagramProvider, mapApifyRecord, normalizeActorId } from "./apify";
import { InstagramProviderError } from "./brightdata";

const TOKEN = "apify_api_test-secret-must-never-leak";
const CDN = "https://scontent.cdninstagram.com/v/t51/";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function provider(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next ?? json({}, 500);
  }) as unknown as typeof fetch;
  return { instance: new ApifyInstagramProvider({ token: TOKEN, fetchImpl }), calls };
}

/** apify/instagram-profile-scraper README örneğinin alan adlarıyla kurulmuş kayıt. */
const RECORD = {
  username: "dijivocom",
  fullName: "Dijivo",
  biography: "Ajans",
  profilePicUrl: `${CDN}pp.jpg`,
  profilePicUrlHD: `${CDN}pp-hd.jpg`,
  followersCount: 1200,
  followsCount: 80,
  postsCount: 45,
  private: false,
  verified: true,
  highlightReelCount: 3,
  latestPosts: [
    {
      type: "Sidecar",
      shortCode: "CAR1",
      caption: "Satır 1\n\nSatır 3",
      url: "https://www.instagram.com/p/CAR1/",
      timestamp: "2026-11-30T10:00:00.000Z",
      displayUrl: `${CDN}car-cover.jpg`,
      images: [`${CDN}c1.jpg`, `${CDN}c2.jpg`, `${CDN}c3.jpg`],
      childPosts: [
        { type: "Image", displayUrl: `${CDN}c1.jpg` },
        { type: "Image", displayUrl: `${CDN}c2.jpg` },
        { type: "Video", displayUrl: `${CDN}c3.jpg`, videoUrl: `${CDN}c3.mp4` },
      ],
    },
    {
      type: "Video",
      productType: "clips",
      shortCode: "REEL1",
      url: "https://www.instagram.com/reel/REEL1/",
      displayUrl: `${CDN}reel.jpg`,
      videoUrl: `${CDN}reel.mp4`,
    },
    { type: "Image", shortCode: "IMG1", url: "https://www.instagram.com/p/IMG1/", displayUrl: `${CDN}img.jpg` },
    { type: "Image", shortCode: "NOIMG" },
  ],
};

afterEach(() => vi.restoreAllMocks());

describe("Apify kayıt eşlemesi", () => {
  it("profil alanlarını uygulama modeline çevirir; öne çıkanlar boş kalır", () => {
    const { profile } = mapApifyRecord(RECORD, "dijivocom");
    expect(profile).toMatchObject({
      username: "dijivocom",
      displayName: "Dijivo",
      biography: "Ajans",
      profileImageUrl: `${CDN}pp-hd.jpg`,
      followersCount: 1200,
      followingCount: 80,
      postsCount: 45,
      isPrivate: false,
      isVerified: true,
      highlights: [],
    });
  });

  it("carousel'i sıralı görselleriyle, reel'i videosuyla eşler; görselsiz gönderiyi atlar", () => {
    const posts = mapApifyRecord(RECORD, "dijivocom").profile!.recentPosts!;
    expect(posts.map((post) => post.id)).toEqual(["CAR1", "REEL1", "IMG1"]);
    expect(posts[0]).toMatchObject({
      type: "carousel",
      thumbnailUrl: `${CDN}c1.jpg`,
      extraImageUrls: [`${CDN}c2.jpg`, `${CDN}c3.jpg`],
      caption: "Satır 1\n\nSatır 3",
      permalinkUrl: "https://www.instagram.com/p/CAR1/",
      postedAt: "2026-11-30T10:00:00.000Z",
    });
    expect(posts[0].videoUrl).toBeUndefined();
    expect(posts[1]).toMatchObject({ type: "reel", thumbnailUrl: `${CDN}reel.jpg`, videoUrl: `${CDN}reel.mp4` });
    expect(posts[2]).toMatchObject({ type: "post", thumbnailUrl: `${CDN}img.jpg` });
    expect(posts[2].extraImageUrls).toBeUndefined();
  });

  it("carousel en fazla 10 görselle sınırlanır", () => {
    const images = Array.from({ length: 14 }, (_, index) => `${CDN}x${index}.jpg`);
    const posts = mapApifyRecord({ latestPosts: [{ type: "Sidecar", shortCode: "BIG", images }] }, "u").profile!.recentPosts!;
    expect(1 + posts[0].extraImageUrls!.length).toBe(10);
  });

  it("gizli hesapta uyarı döner", () => {
    expect(mapApifyRecord({ ...RECORD, private: true }, "u").warnings?.[0]).toMatch(/gizli/);
  });

  it("Actor'ın hata kaydı (ör. not_found) profil bulunamadı olur", () => {
    expect(() => mapApifyRecord({ username: "yok", error: "not_found" }, "yok")).toThrow("Instagram profili bulunamadı.");
  });
});

describe("Actor kimliği", () => {
  it("varsayılanı ve sahip/ad biçimini kabul eder, URL'yi reddeder", () => {
    expect(normalizeActorId(undefined)).toBe("apify~instagram-profile-scraper");
    expect(normalizeActorId("apify/instagram-scraper")).toBe("apify~instagram-scraper");
    expect(normalizeActorId("https://evil.example/x")).toBeNull();
    expect(normalizeActorId("../../x")).toBeNull();
  });
});

describe("ApifyInstagramProvider akışı", () => {
  it("başlatma: token yalnız Authorization başlığında, harcama sınırı sorguda, tek kullanıcı girdisi", async () => {
    const { instance, calls } = provider([json({ data: { id: "RUN123", status: "READY" } }, 201)]);
    await expect(instance.startProfileImport("dijivocom")).resolves.toBe("apify:RUN123");
    const { url, init } = calls[0];
    expect(url).toContain("https://api.apify.com/v2/actors/apify~instagram-profile-scraper/runs?");
    expect(url).toContain("maxItems=1");
    expect(url).toContain("maxTotalChargeUsd=0.02");
    expect(url).not.toContain(TOKEN);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(init.body))).toEqual({ usernames: ["dijivocom"] });
  });

  it("çalışırken preparing, bitince veri kümesinden normalize profil döner", async () => {
    const { instance, calls } = provider([
      json({ data: { status: "RUNNING" } }),
      json({ data: { status: "SUCCEEDED", defaultDatasetId: "DS1" } }),
      json([RECORD]),
    ]);
    await expect(instance.getProfileImport("apify:RUN123", "dijivocom")).resolves.toEqual({ status: "preparing" });
    const ready = await instance.getProfileImport("apify:RUN123", "dijivocom");
    expect(ready.status).toBe("ready");
    expect(calls[0].url).toBe("https://api.apify.com/v2/actor-runs/RUN123");
    expect(calls[2].url).toContain("https://api.apify.com/v2/datasets/DS1/items?");
  });

  it("başka sağlayıcının iş referansını ağa çıkmadan reddeder", async () => {
    const { instance, calls } = provider([]);
    await expect(instance.getProfileImport("sd_brightdata123", "u")).rejects.toBeInstanceOf(InstagramProviderError);
    await expect(instance.getProfileImport("apify:../x", "u")).rejects.toBeInstanceOf(InstagramProviderError);
    expect(calls).toHaveLength(0);
  });

  it("başarısız çalıştırma ve boş veri kümesi kontrollü hata verir", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = provider([json({ data: { status: "FAILED" } })]);
    await expect(failed.instance.getProfileImport("apify:R1", "u")).rejects.toThrow("Instagram bilgileri şu anda alınamıyor");
    const empty = provider([json({ data: { status: "SUCCEEDED", defaultDatasetId: "DS1" } }), json([])]);
    await expect(empty.instance.getProfileImport("apify:R1", "u")).rejects.toThrow("Instagram profili bulunamadı.");
  });

  it.each([
    [401, "yetkilendirmesi başarısız"],
    [402, "kullanım sınırına ulaşıldı"],
    [429, "geçici istek sınırına"],
    [500, "şu anda alınamıyor"],
  ])("HTTP %i kullanıcıya uygun mesaj olur; log yalnız durum ve hata türünü içerir", async (status, message) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { instance } = provider([json({ error: { type: "not-enough-usage-to-run-paid-actor", message: `secret ${TOKEN}` } }, status)]);
    await expect(instance.startProfileImport("u")).rejects.toThrow(message);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain(`"httpStatus":${status}`);
    expect(logged).toContain("not-enough-usage-to-run-paid-actor");
    expect(logged).not.toContain(TOKEN);
  });

  it("ağ hatası/zaman aşımı token sızdırmadan genel hataya döner", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { instance } = provider([new TypeError(`fetch failed ${TOKEN}`)]);
    await expect(instance.startProfileImport("u")).rejects.toBeInstanceOf(InstagramProviderError);
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });

  it("başlıklar gelip gövdesi takılan yanıt sonsuza kadar beklemez (zaman aşımı gövdeyi de kapsar)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stalled = new Response(new ReadableStream({ start() { /* veri gelmez */ } }), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchImpl = vi.fn(async () => stalled) as unknown as typeof fetch;
    const instance = new ApifyInstagramProvider({ token: TOKEN, fetchImpl, requestTimeoutMs: 20 });
    await expect(instance.getProfileImport("apify:RUN1", "u")).rejects.toThrow("Instagram bilgileri şu anda alınamıyor");
  });

  it("ikinci ücretli gönderi isteği yapmaz", async () => {
    const { instance, calls } = provider([]);
    await expect(instance.fetchRecentPosts()).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
