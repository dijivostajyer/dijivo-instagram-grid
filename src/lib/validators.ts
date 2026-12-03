import { CONFIGURED_MAX_VIDEO_BYTES } from "./media-upload-policy";
/**
 * Görsel dosyası doğrulama kuralları (MVP).
 * Tüm mesajlar son kullanıcıya gösterilecek Türkçe mesajlardır.
 */

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB
/** Instagram'ın desteklediği ve aracın kabul ettiği türler */
export const SUPPORTED_IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export type ImageValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export function validateImageFile(file: File): ImageValidationResult {
  if (!SUPPORTED_IMAGE_TYPES.includes(file.type as never)) {
    return {
      ok: false,
      error:
        "Desteklenmeyen dosya türü. Lütfen JPG, PNG veya WebP biçiminde bir görsel yükleyin.",
    };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error:
        "Dosya çok büyük. En fazla 10 MB boyutunda bir görsel yükleyebilirsiniz.",
    };
  }
  if (file.size === 0) {
    return {
      ok: false,
      error: "Boş dosya yüklenemez. Lütfen geçerli bir görsel seçin.",
    };
  }
  return { ok: true };
}

/**
 * Reel video doğrulama (Phase 2, §5).
 * Minimum güvenli format: MP4 / WebM.
 */
/**
 * Video üst sınırı (varsayılan 50 MB: Supabase ücretsiz plan genel dosya limiti). Sınırı aşan dosya YÜKLEME
 * BAŞLAMADAN reddedilir. Plan yükseltilirse derleme zamanında NEXT_PUBLIC_MAX_VIDEO_MB (en çok 100) verilir.
 */
export const MAX_VIDEO_BYTES = CONFIGURED_MAX_VIDEO_BYTES;
const MAX_VIDEO_MB_LABEL = Math.round(MAX_VIDEO_BYTES / (1024 * 1024));
/** İnternette en yaygın, tarayıcı destekli video konteynerleri (MOV: H.264 içerik mp4 olarak saklanır). */
export const SUPPORTED_VIDEO_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
] as const;
/** Dosya seçici `accept` değeri (MIME + uzantı; bazı sistemler .mov için MIME bildirmez). */
export const VIDEO_ACCEPT = "video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov";

/** Reel kapak görseli için kabul edilen türler (JPG/PNG/WebP). */
export const SUPPORTED_COVER_TYPES = SUPPORTED_IMAGE_TYPES;

export type VideoValidationResult =
  | { ok: true }
  | { ok: false; error: string };

/** MP4: `ftyp` kutusu başlıkta (byte 4-8); 8 bayt yeterlidir. */
export function looksLikeMp4(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  return (
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70 // p
  );
}

/** Eski stil QuickTime: ilk atom `moov`, `mdat`, `wide`, `free` veya `skip`. */
export function looksLikeQuickTimeAtom(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return ["moov", "mdat", "wide", "free", "skip"].includes(type);
}

/** WebM: EBML başlık baytları 1A 45 DF A3. */
export function looksLikeWebm(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

/**
 * Reel video dosyasını doğrular: MIME + magic-byte eşleşmesi
 * ve boyut sınırı. Dosya içeriği hiçbir şekilde değiştirilmez.
 */
export function validateVideoFile(file: File): VideoValidationResult {
  // Bazı sistemler .mov için MIME bildirmez (boş type): uzantı + içerik kontrolü (verifyVideoBytes) devreye girer.
  const isMovByName = /\.mov$/i.test(file.name ?? "") && (file.type === "" || file.type === "video/quicktime");
  if (!SUPPORTED_VIDEO_TYPES.includes(file.type as never) && !isMovByName) {
    return {
      ok: false,
      error:
        "Desteklenmeyen dosya türü. Lütfen MP4, MOV veya WebM biçiminde bir video yükleyin.",
    };
  }
  if (file.size === 0) {
    return {
      ok: false,
      error: "Boş dosya yüklenemez. Lütfen geçerli bir video seçin.",
    };
  }
  if (file.size > MAX_VIDEO_BYTES) {
    return {
      ok: false,
      error:
        `Dosya çok büyük. En fazla ${MAX_VIDEO_MB_LABEL} MB boyutında bir video yükleyebilirsiniz.`,
    };
  }
  return { ok: true };
}

/**
 * Reel videosunun gerçek içeriğini magic-byte ile kontrol eder
 * (MIME'ten bağımsız, sahte uzantıya karşı). Blob okunabilir
 *sebepsiz reddedilirse `false` döner; hata mesajı üretmez.
 */
export async function verifyVideoBytes(
  blob: Blob,
): Promise<boolean> {
  if (blob.size === 0) return false;
  const head = await blob.slice(0, 12).arrayBuffer();
  const bytes = new Uint8Array(head);
  const mp4 = looksLikeMp4(bytes);
  const webm = looksLikeWebm(bytes);
  if (blob.type === "video/mp4") return mp4;
  if (blob.type === "video/webm") return webm;
  // MOV (QuickTime): ftyp'li dosyalar mp4 ile aynı; eski stil MOV'lar moov/mdat/wide/free/skip atomuyla başlar.
  if (blob.type === "video/quicktime" || blob.type === "") return mp4 || looksLikeQuickTimeAtom(bytes);
  return mp4 || webm;
}

/**
 * Reel videosunu doğrular, object URL'e çevirir.
 * Orijinal dosya hiçbir biçimde değiştirilmez; yalnızca
 * tarayıcıda önizlenir. Hata durumunda URL geri alınır.
 */
export async function loadVideoFile(file: File): Promise<{ url: string; width?: number; height?: number }> {
  const validation = validateVideoFile(file);
  if (!validation.ok) throw new Error(validation.error);
  const url = URL.createObjectURL(file);
  try {
    const valid = await verifyVideoBytes(file);
    if (!valid) {
      throw new Error(
        "Video dosyası bozuk veya desteklenmiyor. Lütfen geçerli bir MP4, MOV (H.264) veya WebM dosyası deneyin.",
      );
    }
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  // Çözünürlük yalnızca bilgilendirme içindir; okunamazsa yükleme yine devam eder.
  const size = await readVideoSize(url);
  return { url, ...size };
}

/** `loadedmetadata` ile videonun gerçek piksel boyutunu okur; zaman aşımında/hatada boş döner. */
function readVideoSize(url: string, timeoutMs = 5000): Promise<{ width?: number; height?: number }> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") return resolve({});
    const video = document.createElement("video");
    let settled = false;
    const finish = (size: { width?: number; height?: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      resolve(size);
    };
    const timer = setTimeout(() => finish({}), timeoutMs);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () => finish(video.videoWidth > 0 ? { width: video.videoWidth, height: video.videoHeight } : {});
    video.onerror = () => finish({});
    video.src = url;
  });
}

/** Reel kapak görselini doğrular ve object URL'e çevirir (JPG/PNG/WebP). */
export async function loadCoverFile(file: File): Promise<{ url: string; alt: string; width?: number; height?: number }> {
  const validation = validateImageFile(file);
  if (!validation.ok) throw new Error(validation.error);
  const url = URL.createObjectURL(file);
  try {
    await decodeImage(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  const size = await readImageSize(url);
  return { url, alt: file.name, ...size };
}

/** Önerilen medya boyutları (yalnızca bilgilendirme; dosya hiçbir zaman değiştirilmez). */
export const RECOMMENDED_POST_SIZE = { width: 1080, height: 1350, label: "1080 × 1350 px (4:5)" } as const;
export const RECOMMENDED_REEL_SIZE = { width: 1080, height: 1920, label: "1080 × 1920 px (9:16)" } as const;

/**
 * Önerilen oranla uyuşmayan medya için engellemeyen bir uyarı üretir; uyumluysa
 * veya boyut bilinmiyorsa `null`. Yüklemeyi reddetmez, kırpmaz, yeniden boyutlandırmaz.
 */
export function getMediaSizeAdvisory(
  width: number | undefined,
  height: number | undefined,
  kind: "post" | "reel",
): string | null {
  if (!width || !height) return null;
  const target = kind === "reel" ? RECOMMENDED_REEL_SIZE : RECOMMENDED_POST_SIZE;
  const ratio = width / height;
  const targetRatio = target.width / target.height;
  const name = kind === "reel" ? "Reel" : "Post";
  if (Math.abs(ratio - targetRatio) / targetRatio > 0.02) {
    return `${width}×${height} px; ${name} için önerilen boyut ${target.label}.`;
  }
  // Oran doğru ama gerçek piksel boyutu önerilenden küçük (düşük çözünürlük).
  if (width < target.width) {
    return `${width}×${height} px çözünürlük düşük; ${name} için önerilen boyut ${target.label}.`;
  }
  return null;
}

/** Yüklenen görselin tarayıcıda açılıp açılmadığını kontrol eder (decode testi). */
export function decodeImage(objectUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () =>
      reject(
        new Error(
          "Görsel yüklenemedi. Dosya bozuk olabilir; lütfen farklı bir görsel deneyin.",
        ),
      );
    img.src = objectUrl;
  });
}

/**
 * Dosyayı doğrular, object URL'e çevirir ve decode testinden geçirir.
 * Orijinal dosya hiçbir biçimde değiştirilmez; yalnızca tarayıcıda önizlenir.
 * Hata durumunda oluşturulan URL geri alınır (revoke).
 */
export async function loadImageFile(
  file: File,
): Promise<{ url: string; alt: string; aspectRatio: "1:1" | "3:4" | "4:3" | "16:9"; width?: number; height?: number }> {
  const validation = validateImageFile(file);
  if (!validation.ok) throw new Error(validation.error);
  const url = URL.createObjectURL(file);
  try {
    await decodeImage(url);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  const aspectRatio = await detectAspectRatio(url);
  const size = await readImageSize(url);
  return { url, alt: file.name, aspectRatio, ...size };
}

/** Kaynak oranını metadata olarak korur; grid önizlemesi Instagram gibi 1:1 kalır. */
function detectAspectRatio(url: string): Promise<"1:1" | "3:4" | "4:3" | "16:9"> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      const ratio = image.naturalWidth / image.naturalHeight;
      const candidates = [
        [1, "1:1"], [3 / 4, "3:4"], [4 / 3, "4:3"], [16 / 9, "16:9"],
      ] as const;
      resolve(candidates.reduce((best, candidate) => Math.abs(ratio - candidate[0]) < Math.abs(ratio - best[0]) ? candidate : best)[1]);
    };
    image.onerror = () => resolve("1:1");
    image.src = url;
  });
}

function readImageSize(url: string): Promise<{ width?: number; height?: number }> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => resolve({});
    image.src = url;
  });
}

/**
 * Videonun ilk okunabilir karesinden AYRI bir JPEG görsel (object URL) üretir.
 * Video dosyasına dokunulmaz; üretilen görsel yalnızca grid küçük görseli
 * olarak kullanılır (kapak değildir). Üretilemezse (zaman aşımı, kod çözme
 * hatası, CORS) `null` döner; çağıran taraf güvenli bir yedeğe düşer.
 */
export function createVideoPoster(
  videoUrl: string,
  timeoutMs = 8000,
): Promise<{ url: string; width: number; height: number } | null> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") return resolve(null);
    const video = document.createElement("video");
    let settled = false;
    const finish = (value: { url: string; width: number; height: number } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    // Uzak (imzalı) URL'de canvas kirlenmesin diye CORS istenir; blob:/data: için gerekmez.
    if (!videoUrl.startsWith("blob:") && !videoUrl.startsWith("data:")) video.crossOrigin = "anonymous";
    video.onerror = () => finish(null);
    video.onloadeddata = () => {
      video.currentTime = Math.min(0.1, (video.duration || 1) / 2);
    };
    video.onseeked = () => {
      try {
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (!width || !height) return finish(null);
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return finish(null);
        context.drawImage(video, 0, 0, width, height);
        canvas.toBlob(
          (blob) => finish(blob ? { url: URL.createObjectURL(blob), width, height } : null),
          "image/jpeg",
          0.9,
        );
      } catch {
        finish(null);
      }
    };
    video.src = videoUrl;
  });
}

/** Object URL'i güvenle serbest bırakır (blob: değilse veya ortam desteklemiyorsa sessizce geçer). */
export function safeRevokeObjectUrl(url: string | undefined): void {
  if (!url || !url.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    /* jsdom vb. ortamlarda desteklenmeyebilir */
  }
}
