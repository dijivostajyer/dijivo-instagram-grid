"use client";

/**
 * Supabase Storage için TUS (resumable) yükleme.
 *
 * - Uç nokta: `<proje-url>/storage/v1/upload/resumable` (yalnız NEXT_PUBLIC_SUPABASE_URL'in gösterdiği proje).
 * - Kimlik: kullanıcının oturum belirteci (Bearer) + herkese açık anon anahtarı. Service-role ASLA kullanılmaz.
 * - Parça boyutu Supabase gereği 6 MB; kesintide tus-js-client belirlenen gecikmelerle yeniden dener, hepsi
 *   tükenirse hata verir. Aynı kaynak için tekrar denemede önceki oturumdan (localStorage'daki upload URL'si)
 *   kaldığı yerden devam eder.
 * - Yükleme tamamlanmadan nesne oluşmaz; çağıran yalnız `promise` çözülünce kaydı tamamlanmış sayar.
 */
import * as tus from "tus-js-client";

import { RESUMABLE_CHUNK_BYTES } from "./media-upload-policy";

export const RESUMABLE_RETRY_DELAYS_MS = [0, 3000, 5000, 10000, 20000, 30000];

export class MediaUploadCancelledError extends Error {
  constructor() {
    super("Yükleme iptal edildi.");
    this.name = "MediaUploadCancelledError";
  }
}

export interface ResumableUploadOptions {
  endpoint: string;
  bucket: string;
  objectName: string;
  contentType: string;
  blob: Blob;
  anonKey: string;
  /** Her istekte güncel (gerekirse yenilenmiş) oturum belirtecini döndürür. */
  getAccessToken: () => Promise<string>;
  /** Aynı kaynağın yeniden denemesinde kaldığı yerden devam için kararlı anahtar. */
  fingerprintKey: string;
  onProgress: (loaded: number, total: number) => void;
  onRetrying?: (attempt: number) => void;
}

export interface ResumableUploadHandle {
  promise: Promise<void>;
  /** Sürmekte olan yüklemeyi durdurur ve sunucudaki yarım yüklemeyi sonlandırır. */
  abort: () => void;
}

type HttpLikeError = Error & { originalResponse?: { getStatus(): number; getBody(): string } | null };

function statusOf(error: unknown): number | undefined {
  return (error as HttpLikeError | null)?.originalResponse?.getStatus();
}

function bodyOf(error: unknown): string {
  try {
    return (error as HttpLikeError | null)?.originalResponse?.getBody() ?? "";
  } catch {
    return "";
  }
}

/**
 * Storage "nesne zaten var" yanıtı (x-upsert=false iken aynı yolda tamamlanmış nesne). Sabit yollu
 * yüklemede bu bir hata değil, içeriğin daha önce (ör. başka sekmede) yüklendiğinin işaretidir.
 * tus'ın 409'u ayrıca "offset uyuşmazlığı" için de kullanılır; o yüzden gövde de eşleşmelidir.
 */
export function isDuplicateObjectError(error: unknown): boolean {
  return statusOf(error) === 409 && /already exists|duplicate/i.test(bodyOf(error));
}

/** tus varsayılanına benzer: ağ hatası ve 5xx/408/409/423/429 yeniden denenir; diğer 4xx (401/403/413/…) denenmez. */
export function shouldRetryUpload(error: unknown): boolean {
  const status = statusOf(error);
  if (status === undefined) return true; // yanıt yok: ağ kesintisi
  if (isDuplicateObjectError(error)) return false; // yeniden denemek sonucu değiştirmez
  return status >= 500 || [408, 409, 423, 429].includes(status);
}

/** Yükleme hatasını kullanıcıya anlaşılır Türkçe mesaja çevirir (ham gövde/anahtar sızdırmaz). */
export function describeUploadError(error: unknown): string {
  if (error instanceof MediaUploadCancelledError) return "Yükleme iptal edildi.";
  const status = statusOf(error);
  const body = bodyOf(error).toLowerCase();
  if (status === 413 || body.includes("exceeded the maximum allowed size") || body.includes("maximum allowed size")) {
    return "Dosya, depolama hizmetinin (Supabase Storage) kabul ettiği boyut sınırını aşıyor. Daha küçük bir video seçin veya sistem yöneticisinden depolama limitini kontrol etmesini isteyin.";
  }
  if (status === 401 || status === 403) return "Yükleme yetkisi reddedildi. Oturumunuzu yenileyip tekrar deneyin.";
  if (status === 415 || body.includes("mime type") || body.includes("invalid_mime_type")) return "Bu dosya türü depolama tarafından kabul edilmiyor.";
  if (status === undefined) return "Bağlantı kesildi veya sunucuya ulaşılamadı. İnternetinizi kontrol edip tekrar deneyin; yükleme kaldığı yerden devam eder.";
  return `Yükleme tamamlanamadı (HTTP ${status}). Tekrar deneyin.`;
}

export function startResumableUpload(options: ResumableUploadOptions): ResumableUploadHandle {
  let upload: tus.Upload | null = null;
  let aborted = false;
  let rejectOuter: ((reason: unknown) => void) | null = null;

  const promise = new Promise<void>((resolve, reject) => {
    rejectOuter = reject;
    void (async () => {
      try {
        await options.getAccessToken(); // oturum yoksa tus başlamadan açık hata ver
        if (aborted) return reject(new MediaUploadCancelledError());
        upload = new tus.Upload(options.blob, {
          endpoint: options.endpoint,
          retryDelays: RESUMABLE_RETRY_DELAYS_MS,
          chunkSize: RESUMABLE_CHUNK_BYTES,
          uploadDataDuringCreation: true,
          removeFingerprintOnSuccess: true,
          // authorization YALNIZ onBeforeRequest'te ayarlanır: XHR aynı başlığı iki kez ayarlayınca değerleri
          // "Bearer X, Bearer X" diye birleştirir ve Storage "Invalid Compact JWS" döner.
          headers: { apikey: options.anonKey, "x-upsert": "false" },
          metadata: {
            bucketName: options.bucket,
            objectName: options.objectName,
            contentType: options.contentType,
            cacheControl: "3600",
          },
          fingerprint: async () => `dijivo-tus:${options.fingerprintKey}`,
          onBeforeRequest: async (request) => {
            request.setHeader("authorization", `Bearer ${await options.getAccessToken()}`);
          },
          onShouldRetry: (error, retryAttempt) => {
            const retry = shouldRetryUpload(error) && retryAttempt < RESUMABLE_RETRY_DELAYS_MS.length;
            if (retry) options.onRetrying?.(retryAttempt + 1);
            return retry;
          },
          onProgress: (loaded, total) => options.onProgress(loaded, total),
          onError: (error) => reject(error),
          onSuccess: () => resolve(),
        });
        const previous = await upload.findPreviousUploads();
        if (previous.length > 0) upload.resumeFromPreviousUpload(previous[0]);
        if (aborted) return reject(new MediaUploadCancelledError());
        upload.start();
      } catch (error) {
        reject(error);
      }
    })();
  });

  return {
    promise,
    abort: () => {
      aborted = true;
      rejectOuter?.(new MediaUploadCancelledError());
      // true: sunucudaki yarım yüklemeyi de sonlandır (parçalar yetim kalmasın).
      void upload?.abort(true).catch(() => undefined);
    },
  };
}
