/**
 * Workspace medya yükleme politikası: İSTEMCİ ve SUNUCU aynı kuralları kullanır.
 *
 * - Sunucu (`/api/media/upload-intent`) bildirilen boyut/MIME/uzantıyı ve nesne yolunu doğrular; yol her zaman
 *   oturum sahibinin kimliğiyle başlar (RLS ile aynı kural).
 * - Gerçek bayt düzeyindeki zorlama Supabase tarafındadır: bucket `file_size_limit` / `allowed_mime_types` ve
 *   proje genel dosya limiti. Bu modül onları DEĞİŞTİRMEZ ve aşamaz.
 * - MOV (video/quicktime) istemcide kabul edilir; `workspace-media` bucket'ı yalnız mp4/webm kabul ettiği için
 *   H.264 MOV içeriği `video/mp4` olarak saklanır (oynatılamayan MOV istemcide yüklemeden önce reddedilir).
 */
export const RESUMABLE_THRESHOLD_BYTES = 6 * 1024 * 1024;
export const RESUMABLE_CHUNK_BYTES = 6 * 1024 * 1024; // Supabase TUS: parça boyutu tam 6 MB olmalı
export const BUCKET_MAX_VIDEO_BYTES = 100 * 1024 * 1024; // workspace-media bucket üst sınırı (migration)
export const BUCKET_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Varsayılan video sınırı 50 MB: staging/ücretsiz Supabase planında proje genel dosya limiti sabit 50 MB'dır
 * (bucket 100 MB olsa da genel limit geçerlidir). Pro plana geçilip genel limit yükseltilirse derleme zamanında
 * NEXT_PUBLIC_MAX_VIDEO_MB=100 verilir. 100 MB'ın üstüne çıkamaz (bucket sınırı).
 */
export const DEFAULT_MAX_VIDEO_MB = 50;
export function resolveMaxVideoMb(raw: string | undefined): number {
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value < 1) return DEFAULT_MAX_VIDEO_MB;
  return Math.min(Math.floor(value), BUCKET_MAX_VIDEO_BYTES / (1024 * 1024));
}
export const CONFIGURED_MAX_VIDEO_BYTES = resolveMaxVideoMb(process.env.NEXT_PUBLIC_MAX_VIDEO_MB) * 1024 * 1024;

const VIDEO_MIME = new Set(["video/mp4", "video/webm"]);
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const EXTENSION_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

/** Tarayıcının bildirdiği MIME'ı bucket'ın kabul ettiği türe çevirir (MOV → mp4). */
export function normalizeUploadMime(mime: string): string {
  return mime === "video/quicktime" ? "video/mp4" : mime;
}

export type MediaUploadValidation =
  | { ok: true; contentType: string; extension: string; kind: "video" | "image" }
  | { ok: false; error: string };

export function validateMediaUpload(input: { size: unknown; mime: unknown }, maxVideoBytes = CONFIGURED_MAX_VIDEO_BYTES): MediaUploadValidation {
  const size = input.size;
  if (typeof size !== "number" || !Number.isFinite(size) || !Number.isInteger(size) || size <= 0) {
    return { ok: false, error: "Dosya boyutu geçersiz." };
  }
  if (typeof input.mime !== "string" || !input.mime) return { ok: false, error: "Dosya türü belirtilmemiş." };
  const contentType = normalizeUploadMime(input.mime);
  const extension = EXTENSION_BY_MIME[contentType];
  if (VIDEO_MIME.has(contentType)) {
    const limit = Math.min(maxVideoBytes, BUCKET_MAX_VIDEO_BYTES);
    if (size > limit) return { ok: false, error: `Video en fazla ${Math.floor(limit / (1024 * 1024))} MB olabilir.` };
    return { ok: true, contentType, extension, kind: "video" };
  }
  if (IMAGE_MIME.has(contentType)) {
    if (size > BUCKET_MAX_IMAGE_BYTES) return { ok: false, error: `Görsel en fazla ${BUCKET_MAX_IMAGE_BYTES / (1024 * 1024)} MB olabilir.` };
    return { ok: true, contentType, extension, kind: "image" };
  }
  return { ok: false, error: "Desteklenmeyen dosya türü. MP4, WebM, JPG, PNG veya WebP yükleyin." };
}

const PURPOSE_PATTERN = /^[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+){0,3}$/;

/** `purpose` (ör. `<brandId>/video`) yalnız güvenli segmentler içermeli; `..` ve mutlak yol yok. */
export function isSafePurpose(purpose: unknown): purpose is string {
  return (
    typeof purpose === "string" &&
    purpose.length <= 200 &&
    PURPOSE_PATTERN.test(purpose) &&
    !purpose.split("/").some((segment) => segment === "." || segment === "..")
  );
}

const INSTAGRAM_OBJECT_ID_PATTERN = /^ig-[0-9a-f]{32}$/;

/**
 * İçe aktarılan Instagram medyasının sabit nesne kimliği: `ig-` + kaynak yolunun SHA-256
 * özetinin ilk 32 onaltılık hanesi (bkz. `instagramMediaObjectId`). İstemcinin nesne adını
 * belirleyebildiği TEK biçim budur; başka her değer (yol ayracı, nokta, büyük harf, farklı
 * uzunluk) reddedilir.
 */
export function isInstagramObjectId(value: unknown): value is string {
  return typeof value === "string" && INSTAGRAM_OBJECT_ID_PATTERN.test(value);
}

/** Nesne yolu: `<userId>/<purpose>/<uuid | ig-kimlik>.<ext>` — ilk segment her zaman oturum sahibidir. */
export function buildMediaObjectPath(userId: string, purpose: string, extension: string, id: string): string {
  return `${userId}/${purpose}/${id}.${extension}`;
}
