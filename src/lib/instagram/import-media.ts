/**
 * İçe aktarılan Instagram medyasının kalıcı hale getirilmesi.
 *
 * Instagram CDN bağlantıları imzalıdır ve süreleri dolar (`oe` parametresi; görsel ~4-5 gün,
 * video ~1-2 gün). Marka içe aktarıldıktan sonraki ilk kayıtta bu bağlantılar indirilir,
 * doğrulanır ve mevcut `workspace-media` mimarisine (`<userId>/<brandId>/<amaç>/...`)
 * kopyalanır; gönderi kaydında Storage referansı saklanır. Marka silme yalnız o markanın
 * önekini temizlediği için kopyalar markaya özeldir.
 *
 * - Yalnız Instagram/Facebook CDN ana makineleri kabul edilir (başka URL bu yoldan geçmez).
 * - Süresi dolmuş bağlantı ağa çıkmadan reddedilir.
 * - MIME türü hem başlıktan hem dosya imzasından (magic bytes) doğrulanır; boyut bucket
 *   sınırlarıyla (görsel 10 MB, video yapılandırılmış sınır) kontrol edilir.
 * - Nesne kimliği kaynak yolunun özetinden türetilir: aynı medya aynı markaya yeniden
 *   aktarıldığında yeni kopya oluşmaz.
 */
import { validateMediaUpload } from "../media-upload-policy";

export type InstagramMediaFailureReason =
  | "expired"
  | "not-instagram"
  | "http"
  | "timeout"
  | "network"
  | "type"
  | "size"
  | "empty"
  | "upload";

/** Kalıcı hatalar aynı oturumda yeniden denenmez (her otomatik kayıtta istek fırtınasını önler). */
const PERMANENT: ReadonlySet<InstagramMediaFailureReason> = new Set(["expired", "not-instagram", "type", "size", "empty"]);

export class InstagramMediaCopyError extends Error {
  readonly permanent: boolean;
  constructor(readonly reason: InstagramMediaFailureReason, readonly httpStatus?: number) {
    super(`Instagram medyası kopyalanamadı (${reason}${httpStatus ? ` ${httpStatus}` : ""}).`);
    this.name = "InstagramMediaCopyError";
    // 4xx (403/404/410: süresi dolmuş/silinmiş) kalıcıdır; 5xx/429 geçicidir.
    this.permanent = PERMANENT.has(reason) || (reason === "http" && httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429);
  }
}

const CDN_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Saat farkı payı: bitişine 1 dakikadan az kalan bağlantı süresi dolmuş sayılır. */
const EXPIRY_SKEW_MS = 60_000;

export function isInstagramCdnUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && CDN_HOST.test(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** `oe` (onaltılık Unix saniyesi) imza bitişi; yoksa veya okunamazsa undefined. */
export function instagramUrlExpiresAt(value: string): number | undefined {
  try {
    const oe = new URL(value).searchParams.get("oe");
    if (!oe || !/^[0-9a-f]{1,12}$/i.test(oe)) return undefined;
    return parseInt(oe, 16) * 1000;
  } catch {
    return undefined;
  }
}

export function isExpiredInstagramUrl(value: string, now = Date.now()): boolean {
  const expiresAt = instagramUrlExpiresAt(value);
  return expiresAt !== undefined && expiresAt - EXPIRY_SKEW_MS <= now;
}

/** Dosya imzasından gerçek tür; tanınmazsa undefined. */
export function sniffMediaMime(bytes: Uint8Array): string | undefined {
  const at = (index: number) => bytes[index];
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => at(index) === byte)) return "image/png";
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && ascii(4, 8) === "ftyp") return "video/mp4";
  if (bytes.length >= 4 && at(0) === 0x1a && at(1) === 0x45 && at(2) === 0xdf && at(3) === 0xa3) return "video/webm";
  return undefined;
}

/** Kaynak yolunun (imza parametreleri hariç) SHA-256 özetinden sabit nesne kimliği. */
export async function instagramMediaObjectId(value: string): Promise<string> {
  const url = new URL(value);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url.pathname));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `ig-${hex.slice(0, 32)}`;
}

export interface InstagramMediaCopyDeps {
  fetchImpl?: typeof fetch;
  /** Doğrulanmış içeriği Storage'a yazar ve `storage:workspace-media/...` referansı döner. */
  upload: (blob: Blob, mime: string, purpose: string, objectId: string) => Promise<string>;
  now?: () => number;
  timeoutMs?: number;
  maxVideoBytes?: number;
}

/**
 * Tek Instagram medyasını indirir, doğrular ve Storage'a kopyalar. Başarıda Storage
 * referansı döner; her hata `InstagramMediaCopyError` olarak fırlatılır (çağıran özgün
 * bağlantıyı koruyarak devam eder, kayıt bozulmaz).
 */
export async function copyInstagramMedia(value: string, purpose: string, deps: InstagramMediaCopyDeps): Promise<string> {
  if (!isInstagramCdnUrl(value)) throw new InstagramMediaCopyError("not-instagram");
  const now = deps.now?.() ?? Date.now();
  if (isExpiredInstagramUrl(value, now)) throw new InstagramMediaCopyError("expired");
  const expectVideo = purpose.endsWith("/video");
  const fetchImpl = deps.fetchImpl ?? fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new InstagramMediaCopyError("timeout"));
    }, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  });
  let blob: Blob;
  let headerMime = "";
  try {
    blob = await Promise.race([
      (async () => {
        let response: Response;
        try {
          // Yönlendirme izlenmez: imzalı CDN bağlantısı doğrudan içerik döner; başka
          // ana makineye yönlendirme kabul edilmez.
          response = await fetchImpl(value, { signal: controller.signal, redirect: "error", credentials: "omit" });
        } catch (error) {
          if (error instanceof InstagramMediaCopyError) throw error;
          throw new InstagramMediaCopyError(controller.signal.aborted ? "timeout" : "network");
        }
        if (!response.ok) throw new InstagramMediaCopyError("http", response.status);
        headerMime = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        const declared = Number(response.headers.get("content-length"));
        // Boyut başlıktan biliniyorsa sınır aşımı indirmeden reddedilir.
        if (Number.isFinite(declared) && declared > 0) {
          const precheck = validateMediaUpload({ size: declared, mime: headerMime || (expectVideo ? "video/mp4" : "image/jpeg") }, deps.maxVideoBytes);
          if (!precheck.ok && /en fazla/.test(precheck.error)) throw new InstagramMediaCopyError("size");
        }
        return await response.blob();
      })(),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (blob.size === 0) throw new InstagramMediaCopyError("empty");
  const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const sniffed = sniffMediaMime(head);
  // İmza ile başlık uyuşmalı (başlık yoksa imza esas alınır); tanınmayan içerik reddedilir.
  if (!sniffed || (headerMime && headerMime !== sniffed && !(headerMime === "image/jpg" && sniffed === "image/jpeg"))) {
    throw new InstagramMediaCopyError("type");
  }
  if (sniffed.startsWith("video/") !== expectVideo) throw new InstagramMediaCopyError("type");
  const validation = validateMediaUpload({ size: blob.size, mime: sniffed }, deps.maxVideoBytes);
  if (!validation.ok) throw new InstagramMediaCopyError(/en fazla/.test(validation.error) ? "size" : "type");
  const objectId = await instagramMediaObjectId(value);
  try {
    return await deps.upload(new Blob([blob], { type: validation.contentType }), validation.contentType, purpose, objectId);
  } catch {
    throw new InstagramMediaCopyError("upload");
  }
}
