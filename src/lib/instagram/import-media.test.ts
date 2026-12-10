import { describe, expect, it, vi } from "vitest";

import {
  InstagramMediaCopyError,
  copyInstagramMedia,
  instagramMediaObjectId,
  instagramUrlExpiresAt,
  isExpiredInstagramUrl,
  isInstagramCdnUrl,
  sniffMediaMime,
} from "./import-media";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const FUTURE_OE = Math.floor((NOW + 3 * 24 * 3600 * 1000) / 1000).toString(16);
const PAST_OE = Math.floor((NOW - 3600 * 1000) / 1000).toString(16);
const cdn = (file: string, oe = FUTURE_OE) => `https://scontent-man2-1.cdninstagram.com/v/t51.2885-15/${file}?stp=dst-jpg&_nc_ht=x&oh=sig&oe=${oe}`;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]);
const HTML = new TextEncoder().encode("<!doctype html><html>");

function media(bytes: Uint8Array, contentType: string, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(bytes as BodyInit, { status, headers: { "content-type": contentType, "content-length": String(bytes.byteLength), ...extraHeaders } });
}

function deps(response: Response | Error | (() => Promise<Response>), overrides: Partial<Omit<Parameters<typeof copyInstagramMedia>[2], "upload">> = {}) {
  const fetchImpl = vi.fn(async () => {
    if (typeof response === "function") return response();
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch;
  const upload = vi.fn(async (_blob: Blob, mime: string, purpose: string, objectId: string) => `storage:workspace-media/user-1/${purpose}/${objectId}.${mime === "video/mp4" ? "mp4" : "jpg"}`);
  return { fetchImpl, upload, now: () => NOW, ...overrides };
}

async function failure(promise: Promise<unknown>): Promise<InstagramMediaCopyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(InstagramMediaCopyError);
    return error as InstagramMediaCopyError;
  }
  throw new Error("hata bekleniyordu");
}

describe("Instagram CDN bağlantısı yardımcıları", () => {
  it("yalnız https Instagram/Facebook CDN ana makinelerini kabul eder", () => {
    expect(isInstagramCdnUrl(cdn("a.jpg"))).toBe(true);
    expect(isInstagramCdnUrl("https://scontent.xx.fbcdn.net/v/a.jpg")).toBe(true);
    expect(isInstagramCdnUrl("http://scontent.cdninstagram.com/a.jpg")).toBe(false);
    expect(isInstagramCdnUrl("https://cdninstagram.com.evil.example/a.jpg")).toBe(false);
    expect(isInstagramCdnUrl("https://evilcdninstagram.com/a.jpg")).toBe(false);
    expect(isInstagramCdnUrl("https://www.instagram.com/p/ABC/")).toBe(false);
    expect(isInstagramCdnUrl("storage:workspace-media/u/x.jpg")).toBe(false);
  });

  it("oe parametresinden bitişi okur; süresi dolmuşu tanır", () => {
    expect(instagramUrlExpiresAt(cdn("a.jpg"))).toBe(parseInt(FUTURE_OE, 16) * 1000);
    expect(isExpiredInstagramUrl(cdn("a.jpg"), NOW)).toBe(false);
    expect(isExpiredInstagramUrl(cdn("a.jpg", PAST_OE), NOW)).toBe(true);
    expect(isExpiredInstagramUrl("https://scontent.cdninstagram.com/a.jpg", NOW)).toBe(false);
  });

  it("dosya imzasından türü tanır", () => {
    expect(sniffMediaMime(JPEG)).toBe("image/jpeg");
    expect(sniffMediaMime(PNG)).toBe("image/png");
    expect(sniffMediaMime(MP4)).toBe("video/mp4");
    expect(sniffMediaMime(HTML)).toBeUndefined();
  });

  it("nesne kimliği imza parametrelerinden bağımsızdır (aynı medya = aynı kimlik)", async () => {
    const first = await instagramMediaObjectId(cdn("same.jpg"));
    const resigned = await instagramMediaObjectId(cdn("same.jpg").replace("oh=sig", "oh=other"));
    expect(first).toMatch(/^ig-[0-9a-f]{32}$/);
    expect(resigned).toBe(first);
    expect(await instagramMediaObjectId(cdn("other.jpg"))).not.toBe(first);
  });
});

describe("copyInstagramMedia", () => {
  it("profil görseli / normal gönderi: indirir, doğrular, sabit kimlikle Storage'a yükler", async () => {
    const d = deps(media(JPEG, "image/jpeg"));
    const ref = await copyInstagramMedia(cdn("post.jpg"), "brand-1/post", d);
    expect(ref).toBe(`storage:workspace-media/user-1/brand-1/post/${await instagramMediaObjectId(cdn("post.jpg"))}.jpg`);
    const [blob, mime, purpose] = d.upload.mock.calls[0];
    expect(mime).toBe("image/jpeg");
    expect(purpose).toBe("brand-1/post");
    expect((blob as Blob).size).toBe(JPEG.byteLength);
    const init = (d.fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
  });

  it("reel videosu: video amaçlı yolda mp4 kabul edilir", async () => {
    const d = deps(media(MP4, "video/mp4"));
    await expect(copyInstagramMedia(cdn("reel.mp4"), "brand-1/video", d)).resolves.toMatch(/\/brand-1\/video\/ig-[0-9a-f]+\.mp4$/);
  });

  it("carousel: her görsel ayrı kopyalanır, sıra çağıranda korunur", async () => {
    const urls = [cdn("c1.jpg"), cdn("c2.jpg"), cdn("c3.jpg")];
    const refs = await Promise.all(urls.map((url) => copyInstagramMedia(url, "brand-1/post", deps(media(JPEG, "image/jpeg")))));
    expect(new Set(refs).size).toBe(3);
    expect(refs[0]).toContain(await instagramMediaObjectId(urls[0]));
    expect(refs[2]).toContain(await instagramMediaObjectId(urls[2]));
  });

  it("süresi dolmuş bağlantı ağa çıkmadan kalıcı hata verir", async () => {
    const d = deps(media(JPEG, "image/jpeg"));
    const error = await failure(copyInstagramMedia(cdn("old.jpg", PAST_OE), "brand-1/post", d));
    expect(error.reason).toBe("expired");
    expect(error.permanent).toBe(true);
    expect(d.fetchImpl).not.toHaveBeenCalled();
    expect(d.upload).not.toHaveBeenCalled();
  });

  it("Instagram dışı bağlantı reddedilir", async () => {
    const d = deps(media(JPEG, "image/jpeg"));
    expect((await failure(copyInstagramMedia("https://example.com/a.jpg", "brand-1/post", d))).reason).toBe("not-instagram");
    expect(d.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [403, true],
    [404, true],
    [410, true],
    [429, false],
    [500, false],
  ])("HTTP %i → http hatası (kalıcı: %s), yükleme yapılmaz", async (status, permanent) => {
    const d = deps(media(new Uint8Array(), "text/plain", status));
    const error = await failure(copyInstagramMedia(cdn("x.jpg"), "brand-1/post", d));
    expect(error.reason).toBe("http");
    expect(error.httpStatus).toBe(status);
    expect(error.permanent).toBe(permanent);
    expect(d.upload).not.toHaveBeenCalled();
  });

  it("HTML/hata sayfası görsel gibi kaydedilmez (imza doğrulaması)", async () => {
    expect((await failure(copyInstagramMedia(cdn("x.jpg"), "brand-1/post", deps(media(HTML, "text/html"))))).reason).toBe("type");
    expect((await failure(copyInstagramMedia(cdn("x.jpg"), "brand-1/post", deps(media(HTML, "image/jpeg"))))).reason).toBe("type");
  });

  it("başlık ile dosya imzası uyuşmazsa veya amaç türü yanlışsa reddedilir", async () => {
    expect((await failure(copyInstagramMedia(cdn("x.jpg"), "brand-1/post", deps(media(JPEG, "image/png"))))).reason).toBe("type");
    expect((await failure(copyInstagramMedia(cdn("x.mp4"), "brand-1/post", deps(media(MP4, "video/mp4"))))).reason).toBe("type");
    expect((await failure(copyInstagramMedia(cdn("x.jpg"), "brand-1/video", deps(media(JPEG, "image/jpeg"))))).reason).toBe("type");
  });

  it("bildirilen boyut sınırı aşıyorsa indirmeden reddedilir; boş dosya reddedilir", async () => {
    const huge = deps(media(JPEG, "image/jpeg", 200, { "content-length": String(11 * 1024 * 1024) }));
    const error = await failure(copyInstagramMedia(cdn("big.jpg"), "brand-1/post", huge));
    expect(error.reason).toBe("size");
    expect(error.permanent).toBe(true);
    const bigVideo = deps(media(MP4, "video/mp4", 200, { "content-length": String(60 * 1024 * 1024) }), { maxVideoBytes: 50 * 1024 * 1024 });
    expect((await failure(copyInstagramMedia(cdn("big.mp4"), "brand-1/video", bigVideo))).reason).toBe("size");
    expect((await failure(copyInstagramMedia(cdn("e.jpg"), "brand-1/post", deps(media(new Uint8Array(), "image/jpeg"))))).reason).toBe("empty");
  });

  it("ağ hatası ve zaman aşımı geçici hatadır; takılan bağlantı sonsuza kadar beklemez", async () => {
    const network = await failure(copyInstagramMedia(cdn("n.jpg"), "brand-1/post", deps(new TypeError("fetch failed"))));
    expect(network.reason).toBe("network");
    expect(network.permanent).toBe(false);
    const hanging = deps(() => new Promise<Response>(() => undefined), { timeoutMs: 20 });
    const timeout = await failure(copyInstagramMedia(cdn("t.jpg"), "brand-1/post", hanging));
    expect(timeout.reason).toBe("timeout");
    expect(timeout.permanent).toBe(false);
  });

  it("başlıktan sonra gövdesi takılan yanıt da zaman aşımına uğrar", async () => {
    const stalled = new Response(new ReadableStream({ start() { /* hiç veri gelmez */ } }), { headers: { "content-type": "image/jpeg" } });
    const error = await failure(copyInstagramMedia(cdn("s.jpg"), "brand-1/post", deps(stalled, { timeoutMs: 20 })));
    expect(error.reason).toBe("timeout");
  });

  it("Storage yükleme hatası geçici 'upload' hatası olur", async () => {
    const d = deps(media(JPEG, "image/jpeg"));
    d.upload.mockRejectedValueOnce(new Error("Storage kapalı"));
    const error = await failure(copyInstagramMedia(cdn("u.jpg"), "brand-1/post", d));
    expect(error.reason).toBe("upload");
    expect(error.permanent).toBe(false);
  });
});
