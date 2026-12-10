import { describe, expect, it } from "vitest";

import {
  BUCKET_MAX_VIDEO_BYTES,
  DEFAULT_MAX_VIDEO_MB,
  buildMediaObjectPath,
  isInstagramObjectId,
  isSafePurpose,
  normalizeUploadMime,
  RESUMABLE_CHUNK_BYTES,
  RESUMABLE_THRESHOLD_BYTES,
  resolveMaxVideoMb,
  validateMediaUpload,
} from "./media-upload-policy";

const MB = 1024 * 1024;

describe("media-upload-policy", () => {
  it("TUS parça boyutu 6 MiB, eşik 6 MiB", () => {
    expect(RESUMABLE_CHUNK_BYTES).toBe(6 * MB);
    expect(RESUMABLE_THRESHOLD_BYTES).toBe(6 * MB);
  });

  it("varsayılan sınır 50 MB; 10/43/50 MB kabul, 51/87/99/100 MB reddedilir", () => {
    expect(DEFAULT_MAX_VIDEO_MB).toBe(50);
    for (const mb of [10, 43, 50]) expect(validateMediaUpload({ size: mb * MB, mime: "video/mp4" }).ok).toBe(true);
    for (const mb of [51, 87, 99, 100]) {
      expect(validateMediaUpload({ size: mb * MB, mime: "video/mp4" })).toEqual({ ok: false, error: "Video en fazla 50 MB olabilir." });
    }
  });

  it("yükseltilmiş plan: NEXT_PUBLIC_MAX_VIDEO_MB=100 ile 87/99/100 MB kabul, 100 MiB üstü reddedilir", () => {
    expect(resolveMaxVideoMb("100")).toBe(100);
    expect(resolveMaxVideoMb("500")).toBe(100);
    expect(resolveMaxVideoMb(undefined)).toBe(50);
    expect(resolveMaxVideoMb("abc")).toBe(50);
    for (const mb of [87, 99, 100]) expect(validateMediaUpload({ size: mb * MB, mime: "video/mp4" }, 100 * MB).ok).toBe(true);
    expect(validateMediaUpload({ size: BUCKET_MAX_VIDEO_BYTES + 1, mime: "video/mp4" }, 100 * MB).ok).toBe(false);
  });

  it("yapılandırılmış daha düşük limit uygulanır, bucket limitini aşamaz", () => {
    expect(validateMediaUpload({ size: 60 * MB, mime: "video/mp4" }, 50 * MB).ok).toBe(false);
    expect(validateMediaUpload({ size: 150 * MB, mime: "video/mp4" }, 500 * MB).ok).toBe(false);
  });

  it("MOV (quicktime) mp4 olarak saklanır", () => {
    expect(normalizeUploadMime("video/quicktime")).toBe("video/mp4");
    expect(validateMediaUpload({ size: 20 * MB, mime: "video/quicktime" })).toMatchObject({ ok: true, contentType: "video/mp4", extension: "mp4" });
  });

  it("geçersiz boyut/MIME reddedilir", () => {
    expect(validateMediaUpload({ size: 0, mime: "video/mp4" }).ok).toBe(false);
    expect(validateMediaUpload({ size: -1, mime: "video/mp4" }).ok).toBe(false);
    expect(validateMediaUpload({ size: 1.5, mime: "video/mp4" }).ok).toBe(false);
    expect(validateMediaUpload({ size: "10", mime: "video/mp4" }).ok).toBe(false);
    expect(validateMediaUpload({ size: 10, mime: "" }).ok).toBe(false);
    expect(validateMediaUpload({ size: 10, mime: "application/pdf" }).ok).toBe(false);
    expect(validateMediaUpload({ size: 11 * MB, mime: "image/webp" }).ok).toBe(false);
  });

  it("purpose yalnız güvenli segmentleri kabul eder", () => {
    expect(isSafePurpose("brand-1/video")).toBe(true);
    expect(isSafePurpose("../etc")).toBe(false);
    expect(isSafePurpose("a/../b")).toBe(false);
    expect(isSafePurpose("/abs")).toBe(false);
    expect(isSafePurpose("a b")).toBe(false);
    expect(isSafePurpose(42)).toBe(false);
  });

  it("nesne yolu her zaman kullanıcı kimliğiyle başlar", () => {
    expect(buildMediaObjectPath("u1", "b/video", "mp4", "id")).toBe("u1/b/video/id.mp4");
  });

  it("Instagram nesne kimliği yalnız `ig-` + 32 küçük onaltılık hanedir", () => {
    expect(isInstagramObjectId(`ig-${"0123456789abcdef".repeat(2)}`)).toBe(true);
    for (const value of [
      undefined, null, 1, {}, [], "", "ig-", `ig-${"a".repeat(31)}`, `ig-${"a".repeat(33)}`, `ig-${"A".repeat(32)}`,
      `ig-${"z".repeat(32)}`, `ig-${"a".repeat(32)}\n`, `ig-${"a".repeat(32)}.mp4`, `../ig-${"a".repeat(32)}`, `ig-${"a".repeat(16)}/${"a".repeat(15)}`,
    ]) {
      expect(isInstagramObjectId(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("gerçek instagramMediaObjectId çıktısı bu biçime uyar (istemci ve sunucu aynı kuralı paylaşır)", async () => {
    const { instagramMediaObjectId } = await import("./instagram/import-media");
    const id = await instagramMediaObjectId("https://scontent-ist1-1.cdninstagram.com/o1/v/t16/f2/m86/reel.mp4?oh=sig&oe=7fffffff");
    expect(isInstagramObjectId(id)).toBe(true);
    expect(await instagramMediaObjectId("https://scontent-fra3-2.cdninstagram.com/o1/v/t16/f2/m86/reel.mp4?oh=other&oe=6fffffff")).toBe(id);
  });
});
