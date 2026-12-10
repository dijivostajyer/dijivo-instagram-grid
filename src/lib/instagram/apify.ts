import type {
  InstagramImportState,
  InstagramPost,
  InstagramProfile,
  InstagramProviderResult,
  AsyncInstagramProvider,
} from "./types";
import { InstagramProviderError } from "./brightdata";
import { isInstagramPostUrl, isPlayableVideoUrl } from "../reel-media";
import { MAX_CAROUSEL_IMAGES } from "../carousel";

/**
 * Apify Instagram sağlayıcısı (varsayılan Actor: apify/instagram-profile-scraper).
 * Token yalnız `Authorization: Bearer` başlığında gider; URL'ye, loga veya
 * istemciye asla yazılmaz. Ham Apify yanıtı tarayıcıya dönmez; yalnız
 * normalize edilmiş profil döner.
 */
const API_BASE = "https://api.apify.com/v2";
export const DEFAULT_APIFY_ACTOR = "apify~instagram-profile-scraper";
/** Tek profil = tek ücretli sonuç; çalıştırma başına harcama üst sınırı (USD). */
const DEFAULT_MAX_CHARGE_USD = 0.02;
/** Actor çalıştırmasının Apify tarafındaki en uzun süresi (saniye). */
const DEFAULT_RUN_TIMEOUT_SECS = 180;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SYNC_TIMEOUT_MS = 150_000;
export const APIFY_JOB_PREFIX = "apify:";

const GENERIC_ERROR = "Instagram bilgileri şu anda alınamıyor. Lütfen tekrar deneyin.";
const NOT_FOUND_ERROR = "Instagram profili bulunamadı.";

type FetchLike = typeof fetch;
type RecordValue = Record<string, unknown>;
type Stage = "start" | "status" | "dataset" | "sync";

export interface ApifyProviderOptions {
  token: string;
  actorId?: string;
  fetchImpl?: FetchLike;
  maxChargeUsd?: number;
  runTimeoutSecs?: number;
  requestTimeoutMs?: number;
  syncTimeoutMs?: number;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Caption yazıldığı gibi korunur (satır sonları/boş satırlar dahil); yalnız tamamen boşsa düşer. */
function captionText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function httpUrl(...values: unknown[]): string | undefined {
  for (const value of values) {
    const candidate = text(value);
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
    } catch {
      // Geçersiz URL atlanır.
    }
  }
  return undefined;
}

/** Actor kimliği `sahip~ad` (veya `sahip/ad`) biçiminde olmalı; aksi halde null. */
export function normalizeActorId(value: string | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate) return DEFAULT_APIFY_ACTOR;
  const match = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,99})[~/]([A-Za-z0-9][A-Za-z0-9_.-]{0,99})$/.exec(candidate);
  return match ? `${match[1]}~${match[2]}` : null;
}

function postType(item: RecordValue, gallery: string[]): InstagramPost["type"] {
  const type = text(item.type)?.toLowerCase() ?? "";
  const product = text(item.productType)?.toLowerCase() ?? "";
  if (type === "sidecar" || type.includes("carousel") || type.includes("album") || gallery.length > 1) return "carousel";
  if (type === "video" || type.includes("reel") || product === "clips" || product === "igtv") return "reel";
  if (type === "image" || type.includes("photo")) return "post";
  return "unknown";
}

/** Carousel görselleri: önce childPosts[].displayUrl, yoksa images[]; sıralı, tekrarsız. */
function galleryUrls(item: RecordValue): string[] {
  const fromChildren = Array.isArray(item.childPosts)
    ? item.childPosts.flatMap((child) => (isRecord(child) ? [httpUrl(child.displayUrl, child.imageUrl)] : []))
    : [];
  const fromImages = Array.isArray(item.images) ? item.images.map((image) => httpUrl(image)) : [];
  const source = fromChildren.some(Boolean) ? fromChildren : fromImages;
  const unique: string[] = [];
  for (const candidate of source) {
    if (candidate && !unique.includes(candidate)) unique.push(candidate);
  }
  return unique.slice(0, MAX_CAROUSEL_IMAGES);
}

export function mapApifyPosts(value: unknown): InstagramPost[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (!isRecord(item)) return [];
    const gallery = galleryUrls(item);
    const type = postType(item, gallery);
    const isCarousel = type === "carousel" && gallery.length > 1;
    const thumbnailUrl = isCarousel ? gallery[0] : httpUrl(item.displayUrl, item.thumbnailUrl, gallery[0]);
    if (!thumbnailUrl) return [];
    const permalinkUrl = httpUrl(item.url);
    const explicitVideoUrl = httpUrl(item.videoUrl);
    const id = text(item.shortCode) ?? text(item.id) ?? `apify-post-${index}`;
    return [{
      id,
      type,
      thumbnailUrl,
      extraImageUrls: isCarousel ? gallery.slice(1) : undefined,
      videoUrl: type === "reel" && isPlayableVideoUrl(explicitVideoUrl) ? explicitVideoUrl : undefined,
      permalinkUrl: isInstagramPostUrl(permalinkUrl) ? permalinkUrl : undefined,
      caption: captionText(item.caption),
      postedAt: text(item.timestamp),
    }];
  });
}

export function mapApifyRecord(record: RecordValue, username: string): InstagramProviderResult {
  if (text(record.error)) throw new InstagramProviderError(NOT_FOUND_ERROR);
  const isPrivate = bool(record.private) === true;
  const profile: InstagramProfile = {
    username: text(record.username) ?? username,
    displayName: text(record.fullName),
    biography: text(record.biography),
    profileImageUrl: httpUrl(record.profilePicUrlHD, record.profilePicUrl),
    followersCount: count(record.followersCount),
    followingCount: count(record.followsCount),
    postsCount: count(record.postsCount),
    isPrivate,
    isVerified: bool(record.verified),
    recentPosts: mapApifyPosts(record.latestPosts),
    // Resmî Apify Actor'ları öne çıkan içeriklerini vermez (yalnız sayı); boş bırakılır.
    highlights: [],
  };
  return {
    ok: true,
    profile,
    warnings: isPrivate
      ? ["Bu hesap gizli olduğu için gönderiler alınamayabilir."]
      : undefined,
  };
}

/** Apify hata türü yalnız güvenli karakterlerle loglanır (ör. "not-enough-usage-to-run-paid-actor"). */
function errorType(body: unknown): string | undefined {
  const type = isRecord(body) && isRecord(body.error) ? text(body.error.type) : undefined;
  return type && /^[a-z0-9-]{1,80}$/i.test(type) ? type : undefined;
}

function errorForStatus(status: number, stage: Stage, body: unknown): InstagramProviderError {
  const diagnostics = { provider: "apify", stage, httpStatus: status, errorType: errorType(body) };
  console.error("[instagram/apify] İstek başarısız:", diagnostics);
  if (status === 401 || status === 403) return new InstagramProviderError("Instagram veri sağlayıcısı yetkilendirmesi başarısız oldu.");
  if (status === 402) return new InstagramProviderError("Instagram veri sağlayıcısı hesabında kullanım sınırına ulaşıldı. Lütfen yöneticiye bildirin.");
  if (status === 429) return new InstagramProviderError("Instagram verileri için geçici istek sınırına ulaşıldı. Lütfen biraz sonra tekrar deneyin.");
  return new InstagramProviderError(GENERIC_ERROR);
}

class ApifyTimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "ApifyTimeoutError";
  }
}

function runIdFromJobRef(jobRef: string): string | null {
  if (!jobRef.startsWith(APIFY_JOB_PREFIX)) return null;
  const id = jobRef.slice(APIFY_JOB_PREFIX.length);
  return /^[A-Za-z0-9]{1,64}$/.test(id) ? id : null;
}

export class ApifyInstagramProvider implements AsyncInstagramProvider {
  private readonly fetchImpl: FetchLike;
  private readonly actorId: string;
  private readonly maxChargeUsd: number;
  private readonly runTimeoutSecs: number;
  private readonly requestTimeoutMs: number;
  private readonly syncTimeoutMs: number;

  constructor(private readonly options: ApifyProviderOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.actorId = normalizeActorId(options.actorId) ?? DEFAULT_APIFY_ACTOR;
    this.maxChargeUsd = options.maxChargeUsd ?? DEFAULT_MAX_CHARGE_USD;
    this.runTimeoutSecs = options.runTimeoutSecs ?? DEFAULT_RUN_TIMEOUT_SECS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  }

  private runQuery(): URLSearchParams {
    return new URLSearchParams({
      maxItems: "1",
      maxTotalChargeUsd: String(this.maxChargeUsd),
      timeout: String(this.runTimeoutSecs),
    });
  }

  private input(username: string): string {
    return JSON.stringify({ usernames: [username] });
  }

  /** Actor çalıştırmasını başlatır; dönen iş referansı yalnız sunucuda saklanır. */
  async startProfileImport(username: string): Promise<string> {
    const response = await this.call(`${API_BASE}/actors/${this.actorId}/runs?${this.runQuery()}`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: this.input(username),
    }, this.requestTimeoutMs, "start");
    const body = response.body;
    if (!response.ok) throw errorForStatus(response.status, "start", body);
    const id = isRecord(body) && isRecord(body.data) ? text(body.data.id) : undefined;
    if (!id || !/^[A-Za-z0-9]{1,64}$/.test(id)) throw new InstagramProviderError(GENERIC_ERROR);
    return `${APIFY_JOB_PREFIX}${id}`;
  }

  /** Tek durum kontrolü; çalıştırma bittiyse veri kümesindeki tek kaydı normalize eder. */
  async getProfileImport(jobRef: string, username: string): Promise<InstagramImportState> {
    const runId = runIdFromJobRef(jobRef);
    if (!runId) throw new InstagramProviderError(GENERIC_ERROR);
    const response = await this.call(`${API_BASE}/actor-runs/${runId}`, { headers: this.headers() }, this.requestTimeoutMs, "status");
    const body = response.body;
    if (!response.ok) throw errorForStatus(response.status, "status", body);
    const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
    const status = text(data?.status)?.toUpperCase();
    if (status === "READY" || status === "RUNNING") return { status: "preparing" };
    if (status !== "SUCCEEDED") {
      console.error("[instagram/apify] Çalıştırma başarısız:", { provider: "apify", stage: "status", runStatus: status && /^[A-Z-]{1,20}$/.test(status) ? status : "UNKNOWN" });
      throw new InstagramProviderError(GENERIC_ERROR);
    }
    const datasetId = text(data?.defaultDatasetId);
    if (!datasetId || !/^[A-Za-z0-9]{1,64}$/.test(datasetId)) throw new InstagramProviderError(GENERIC_ERROR);
    const items = await this.call(`${API_BASE}/datasets/${datasetId}/items?format=json&clean=true&limit=1`, { headers: this.headers() }, this.requestTimeoutMs, "dataset");
    const itemsBody = items.body;
    if (!items.ok) throw errorForStatus(items.status, "dataset", itemsBody);
    const record = Array.isArray(itemsBody) ? itemsBody.find(isRecord) : undefined;
    if (!record) throw new InstagramProviderError(NOT_FOUND_ERROR);
    return { status: "ready", result: mapApifyRecord(record, username) };
  }

  ownsJobRef(jobRef: string): boolean {
    return runIdFromJobRef(jobRef) !== null;
  }

  /** Senkron yol (asenkron akış kullanılamadığında): çalıştır ve sonucu tek istekte al. */
  async fetchProfile(username: string): Promise<InstagramProviderResult> {
    const response = await this.call(`${API_BASE}/actors/${this.actorId}/run-sync-get-dataset-items?${this.runQuery()}&format=json&clean=true`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: this.input(username),
    }, this.syncTimeoutMs, "sync");
    const body = response.body;
    if (!response.ok) throw errorForStatus(response.status, "sync", body);
    const record = Array.isArray(body) ? body.find(isRecord) : undefined;
    if (!record) throw new InstagramProviderError(NOT_FOUND_ERROR);
    return mapApifyRecord(record, username);
  }

  /** Profil kaydı son gönderileri zaten içerir; ikinci ücretli istek yapılmaz. */
  async fetchRecentPosts(): Promise<InstagramPost[]> {
    return [];
  }

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.options.token}`, ...extra };
  }

  /**
   * İstek + yanıt gövdesinin okunması TEK zaman aşımı içinde yapılır. Yalnız fetch'i
   * kapsayan bir zamanlayıcı, başlıklar geldikten sonra gövdesi takılan bağlantıda
   * sonsuz beklemeye yol açar (`response.json()` iptal sinyaline bağlı değildir).
   */
  private async call(input: string, init: RequestInit, timeoutMs: number, stage: Stage): Promise<{ ok: boolean; status: number; body: unknown }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ApifyTimeoutError());
      }, timeoutMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await this.fetchImpl(input, { ...init, signal: controller.signal });
          let body: unknown = null;
          try {
            body = await response.json();
          } catch (error) {
            if (controller.signal.aborted) throw error;
            body = null;
          }
          return { ok: response.ok, status: response.status, body };
        })(),
        deadline,
      ]);
    } catch (error) {
      const timedOut = error instanceof ApifyTimeoutError || (error instanceof Error && error.name === "AbortError");
      console.error("[instagram/apify] Bağlantı hatası:", { provider: "apify", stage, reason: timedOut ? "timeout" : "network" });
      throw new InstagramProviderError(GENERIC_ERROR);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
