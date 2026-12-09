import type { Brand, GridResult, PostSource, PostType, Highlight, Story } from "./types";
import { isValidShareToken } from "./share-token";
import { MAX_CAROUSEL_IMAGES } from "./carousel";
import { isHttpUrl, isInstagramPostUrl, isPlayableVideoUrl } from "./reel-media";

export const SHARE_SNAPSHOT_VERSION = 1;
export const MAX_SHARE_CELLS = 60;
export const MAX_SHARE_IMAGE_BYTES = 10 * 1024 * 1024;
/**
 * Paylaşımdaki tüm görsellerin toplam sınırı. Görseller artık istek gövdesinde
 * değil, Storage'dan Storage'a kopyalanır (tek tek, bellekte yalnız bir dosya);
 * bu yüzden eski 20 MB gövde sınırına bağlı değildir.
 */
export const MAX_SHARE_TOTAL_BYTES = 250 * 1024 * 1024;
/** `/api/shares` JSON gövdesi (referanslar + küçük data URL'ler) için üst sınır. */
export const MAX_SHARE_REQUEST_BYTES = 40 * 1024 * 1024;
/** Phase 2 (§5/§9): reel video boyut sınırı (dosya başına). */
export const MAX_SHARE_VIDEO_BYTES = 100 * 1024 * 1024;
/** Phase 2 (§5/§9): paylaşım başına toplam video sınırı. */
export const MAX_SHARE_TOTAL_VIDEO_BYTES = 200 * 1024 * 1024;

export interface ShareBrand {
  name: string;
  username: string;
  bio?: string;
  profileImageUrl?: string;
  postCount?: number;
  followersCount?: number;
  followingCount?: number;
  highlights?: Highlight[];
}

export interface ShareGridCell {
  id: string;
  source: PostSource;
  imageUrl: string;
  alt?: string;
  position: number;
  row: number;
  column: number;
  pinned: boolean;
  postType?: PostType;
  /** Gönderi açıklaması (Phase 2, §3); eski paylaşımlarda yok olabilir. */
  caption?: string;
  /** Medya türü (Phase 2, §4); tanımsız = görsel gönderi. */
  mediaType?: "image" | "video";
  /** Reel videosu için paylaşılabilir URL (data URL veya storage referansı). */
  videoUrl?: string;
  /** Reel kapak görseli URL'si (grid'de video yerine gösterilir). */
  coverImageUrl?: string;
  /** Oynatıcı kullanılamazsa açılacak özgün Reel permalink'i. */
  externalUrl?: string;
  /** Carousel ek fotoğrafları (imageUrl'den sonra, sıralı); eski paylaşımlarda yok. */
  extraImageUrls?: string[];
}

/** Paylaşılan aylık planın Story'si (9:16). Medya taşınabilir URL olmalı. */
export interface ShareStory {
  id: string;
  mediaType: "image" | "video";
  mediaUrl: string;
  sortOrder: number;
  createdAt?: string;
  expiresAt?: string;
}

/**
 * Paylaşımın ait olduğu marka/aylık plan. Server, snapshot oluştururken
 * bunların oturumdaki kullanıcıya ait olduğunu doğrular; geri bildirim
 * kayıtları buradan ilişkilendirilir. İstemci tarafına gösterilmez.
 */
export interface ShareContext {
  brandId?: string;
  projectId?: string;
}

export const MAX_SHARE_STORIES = 30;
const MAX_SHARE_ID_LENGTH = 200;

export interface ShareSnapshotInput {
  brand: ShareBrand;
  cells: ShareGridCell[];
  /** Faz 3: Story geri bildirimi için; eski paylaşımlarda yok. */
  stories?: ShareStory[];
  /** Faz 3: geri bildirimin marka/plan ilişkisi; eski paylaşımlarda yok. */
  context?: ShareContext;
}

export interface ShareSnapshot extends ShareSnapshotInput {
  version: number;
  token: string;
  createdAt: string;
}

export class ShareSnapshotError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

/** Yalnızca başka tarayıcıda da çözülebilen görsel URL'leri kabul edilir. */
export function isWorkspaceMediaShareRef(value: string): boolean {
  return /^storage:workspace-media\/[0-9a-f-]{36}\/.+/i.test(value);
}

export function isShareableImageUrl(value: string, allowWorkspaceMedia = false): boolean {
  if (value.startsWith("blob:") || value.startsWith("idb:")) return false;
  if (allowWorkspaceMedia && isWorkspaceMediaShareRef(value)) return true;
  if (/^storage:shares\/[0-9a-f-]+\/[a-z0-9-]+\.(?:jpg|png|webp)$/i.test(value)) return true;
  if (/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(value)) {
    return true;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Yalnızca taşınabilir reel video URL'leri kabul edilir
 * (Phase 2, §4/§9): data URL (mp4/webm), private share-media
 * storage referansı (`storage:media/…`) veya doğrudan http(s)
 * akışı. blob:/idb:/idb-video: referansları reddedilir.
 */
export function isShareableVideoUrl(value: string, allowWorkspaceMedia = false): boolean {
  if (value.startsWith("blob:") || value.startsWith("idb:") || value.startsWith("idb-video:")) return false;
  if (allowWorkspaceMedia && isWorkspaceMediaShareRef(value)) return true;
  if (/^storage:media\/[0-9a-f-]+\/[a-z0-9-]+\.(?:mp4|webm)$/i.test(value)) return true;
  if (/^data:video\/(?:mp4|webm);base64,[a-z0-9+/=]+$/i.test(value)) {
    return true;
  }
  return isPlayableVideoUrl(value);
}

function isShareBrand(value: unknown, allowWorkspaceMedia: boolean): value is ShareBrand {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.username === "string" &&
    isOptionalString(value.bio) &&
    isOptionalString(value.profileImageUrl) &&
    (value.postCount === undefined || typeof value.postCount === "number") &&
    (value.followersCount === undefined || typeof value.followersCount === "number") &&
    (value.followingCount === undefined || typeof value.followingCount === "number") &&
    (value.highlights === undefined || (Array.isArray(value.highlights) && value.highlights.every((highlight) => isRecord(highlight) && typeof highlight.id === "string" && typeof highlight.title === "string" && isOptionalString(highlight.imageUrl)))) &&
    (value.profileImageUrl === undefined || isShareableImageUrl(value.profileImageUrl, allowWorkspaceMedia))
  );
}

function isShareGridCell(value: unknown, allowWorkspaceMedia: boolean): value is ShareGridCell {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (value.source === "mevcut" || value.source === "planlanan") &&
    typeof value.imageUrl === "string" &&
    isShareableImageUrl(value.imageUrl, allowWorkspaceMedia) &&
    isOptionalString(value.alt) &&
    typeof value.position === "number" &&
    typeof value.row === "number" &&
    typeof value.column === "number" &&
    typeof value.pinned === "boolean" &&
    (value.postType === undefined || value.postType === "post" || value.postType === "reel" || value.postType === "carousel") &&
    isOptionalString(value.caption) &&
    (value.mediaType === undefined || value.mediaType === "image" || value.mediaType === "video") &&
    (value.videoUrl === undefined || (typeof value.videoUrl === "string" && isShareableVideoUrl(value.videoUrl, allowWorkspaceMedia))) &&
    (value.coverImageUrl === undefined || (typeof value.coverImageUrl === "string" && isShareableImageUrl(value.coverImageUrl, allowWorkspaceMedia)))
    && (value.externalUrl === undefined || (typeof value.externalUrl === "string" && isHttpUrl(value.externalUrl)))
    && (value.extraImageUrls === undefined || (Array.isArray(value.extraImageUrls) && value.extraImageUrls.length < MAX_CAROUSEL_IMAGES && value.extraImageUrls.every((url) => typeof url === "string" && isShareableImageUrl(url, allowWorkspaceMedia))))
  );
}

function isShareId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SHARE_ID_LENGTH;
}

function isShareStory(value: unknown, allowWorkspaceMedia: boolean): value is ShareStory {
  if (!isRecord(value) || !isShareId(value.id) || typeof value.mediaUrl !== "string") return false;
  const mediaOk = value.mediaType === "video"
    ? isShareableVideoUrl(value.mediaUrl, allowWorkspaceMedia)
    : value.mediaType === "image" && isShareableImageUrl(value.mediaUrl, allowWorkspaceMedia);
  return (
    mediaOk &&
    typeof value.sortOrder === "number" && Number.isFinite(value.sortOrder) &&
    isOptionalString(value.createdAt) &&
    isOptionalString(value.expiresAt)
  );
}

function parseShareContext(value: unknown): ShareContext | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (value.brandId !== undefined && !isShareId(value.brandId)) return null;
  if (value.projectId !== undefined && !isShareId(value.projectId)) return null;
  const context: ShareContext = {};
  if (typeof value.brandId === "string") context.brandId = value.brandId;
  if (typeof value.projectId === "string") context.projectId = value.projectId;
  return context;
}

function validateShareInput(value: unknown, allowWorkspaceMedia: boolean): ShareSnapshotInput | null {
  if (!isRecord(value) || !isShareBrand(value.brand, allowWorkspaceMedia) || !Array.isArray(value.cells)) {
    return null;
  }
  const cells: ShareGridCell[] = [];
  for (const cell of value.cells) {
    if (!isShareGridCell(cell, allowWorkspaceMedia)) return null;
    cells.push({ ...cell, postType: cell.postType ?? "post" });
  }
  if (cells.length === 0 || cells.length > MAX_SHARE_CELLS) return null;
  const input: ShareSnapshotInput = { brand: { ...value.brand }, cells };
  if (value.stories !== undefined) {
    if (!Array.isArray(value.stories) || value.stories.length > MAX_SHARE_STORIES) return null;
    const stories: ShareStory[] = [];
    for (const story of value.stories) {
      if (!isShareStory(story, allowWorkspaceMedia)) return null;
      stories.push({
        id: story.id,
        mediaType: story.mediaType,
        mediaUrl: story.mediaUrl,
        sortOrder: story.sortOrder,
        ...(story.createdAt !== undefined ? { createdAt: story.createdAt } : {}),
        ...(story.expiresAt !== undefined ? { expiresAt: story.expiresAt } : {}),
      });
    }
    if (stories.length > 0) input.stories = stories;
  }
  const context = parseShareContext(value.context);
  if (context === null) return null;
  if (context && (context.brandId || context.projectId)) input.context = context;
  return input;
}

/** İstemciden gelen taslak, server kopyalamadan önce workspace-media ref içerebilir. */
export function validateShareCreateInput(value: unknown): ShareSnapshotInput | null {
  return validateShareInput(value, true);
}

/** Snapshot'a yalnız taşınabilir share URL'leri/data URL'leri yazılabilir. */
export function validateShareSnapshotInput(value: unknown): ShareSnapshotInput | null {
  return validateShareInput(value, false);
}

/** Gizli veri/medya baytı yazmadan validation'ın ilk başarısız alanını raporlar. */
export function describeInvalidShareInput(value: unknown): string {
  if (!isRecord(value)) return "payload object değil";
  if (!isRecord(value.brand)) return "brand object değil";
  if (typeof value.brand.name !== "string") return "brand.name string değil";
  if (typeof value.brand.username !== "string") return "brand.username string değil";
  for (const field of ["bio", "profileImageUrl"] as const) {
    if (!isOptionalString(value.brand[field])) return `brand.${field} string|undefined değil`;
  }
  for (const field of ["postCount", "followersCount", "followingCount"] as const) {
    if (value.brand[field] !== undefined && typeof value.brand[field] !== "number") return `brand.${field} number|undefined değil`;
  }
  if (!Array.isArray(value.cells)) return "cells array değil";
  if (value.cells.length === 0 || value.cells.length > MAX_SHARE_CELLS) return "cells sayısı geçersiz";
  for (let index = 0; index < value.cells.length; index += 1) {
    const cell = value.cells[index];
    if (!isRecord(cell)) return `cells[${index}] object değil`;
    for (const field of ["id", "imageUrl"] as const) if (typeof cell[field] !== "string") return `cells[${index}].${field} string değil`;
    if (cell.source !== "mevcut" && cell.source !== "planlanan") return `cells[${index}].source geçersiz`;
    for (const field of ["position", "row", "column"] as const) if (typeof cell[field] !== "number") return `cells[${index}].${field} number değil`;
    if (typeof cell.pinned !== "boolean") return `cells[${index}].pinned boolean değil`;
    for (const field of ["alt", "caption", "videoUrl", "coverImageUrl", "externalUrl"] as const) if (!isOptionalString(cell[field])) return `cells[${index}].${field} string|undefined değil`;
    if (cell.mediaType !== undefined && cell.mediaType !== "image" && cell.mediaType !== "video") return `cells[${index}].mediaType geçersiz`;
    if (cell.extraImageUrls !== undefined && (!Array.isArray(cell.extraImageUrls) || cell.extraImageUrls.some((url) => typeof url !== "string"))) return `cells[${index}].extraImageUrls string[]|undefined değil`;
  }
  return "görsel/video URL şeması veya highlight alanı geçersiz";
}

export function createShareSnapshot(
  input: ShareSnapshotInput,
  token: string,
  createdAt: string,
): ShareSnapshot {
  const validated = validateShareSnapshotInput(input);
  if (!validated) throw new ShareSnapshotError("Paylaşılabilir grid bulunamadı.");
  if (!isValidShareToken(token) || Number.isNaN(Date.parse(createdAt))) {
    throw new ShareSnapshotError("Paylaşım kaydı geçersiz.");
  }
  return {
    version: SHARE_SNAPSHOT_VERSION,
    token,
    createdAt,
    ...validated,
  };
}

export function serializeShareSnapshot(snapshot: ShareSnapshot): string {
  return JSON.stringify(snapshot);
}

/** Bozuk, eski sürümlü veya güvenli olmayan snapshot'ları reddeder. */
export function deserializeShareSnapshot(json: string | null | undefined): ShareSnapshot | null {
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== SHARE_SNAPSHOT_VERSION) return null;
  if (typeof value.token !== "string" || !isValidShareToken(value.token)) return null;
  if (typeof value.createdAt !== "string" || Number.isNaN(Date.parse(value.createdAt))) {
    return null;
  }
  const input = validateShareSnapshotInput(value);
  if (!input) return null;
  return {
    version: SHARE_SNAPSHOT_VERSION,
    token: value.token,
    createdAt: value.createdAt,
    ...input,
  };
}

/** Editörde görülen, hesaplanmış grid sırasını snapshot girdisine dönüştürür. */
export function shareInputFromGrid(
  brand: Brand,
  result: GridResult,
  extras: { stories?: Story[]; brandId?: string; projectId?: string } = {},
): ShareSnapshotInput {
  const stories = (extras.stories ?? [])
    .filter((story) => !story.expiresAt || Date.parse(story.expiresAt) > Date.now())
    .slice(0, MAX_SHARE_STORIES)
    .map((story): ShareStory => ({
      id: story.id,
      mediaType: story.mediaType,
      mediaUrl: story.mediaUrl,
      sortOrder: story.sortOrder,
      createdAt: story.createdAt,
      ...(story.expiresAt ? { expiresAt: story.expiresAt } : {}),
    }));
  const context: ShareContext = {
    ...(extras.brandId ? { brandId: extras.brandId } : {}),
    ...(extras.projectId ? { projectId: extras.projectId } : {}),
  };
  return {
    ...(stories.length ? { stories } : {}),
    ...(context.brandId || context.projectId ? { context } : {}),
    brand: {
      name: brand.name,
      username: brand.username,
      bio: typeof brand.bio === "string" ? brand.bio : undefined,
      profileImageUrl: brand.profileImageUrl,
      postCount: typeof brand.postCount === "number" ? brand.postCount : undefined,
      followersCount: typeof brand.followersCount === "number" ? brand.followersCount : undefined,
      followingCount: typeof brand.followingCount === "number" ? brand.followingCount : undefined,
      highlights: brand.highlights?.map((highlight) => ({ ...highlight, imageUrl: typeof highlight.imageUrl === "string" ? highlight.imageUrl : undefined })),
    },
    cells: result.cells.map((cell) => {
      const rawVideoUrl = cell.post.videoUrl;
      const fallbackUrl = cell.post.externalUrl ?? (isInstagramPostUrl(rawVideoUrl) ? rawVideoUrl : undefined);
      // Yerel blob/idb video referansları `prepareShareInput` tarafından
      // data URL veya workspace-media ref'e dönüştürülür. Burada yalnızca
      // Instagram permalink'ini video yuvasından çıkarıyoruz.
      const videoUrl = isInstagramPostUrl(rawVideoUrl) ? undefined : rawVideoUrl;
      return {
      id: cell.post.id,
      source: cell.post.source,
      imageUrl: cell.post.imageUrl,
      alt: typeof cell.post.alt === "string" ? cell.post.alt : undefined,
      position: cell.position,
      row: cell.row,
      column: cell.column,
      pinned: cell.pinned,
      postType: cell.post.postType ?? "post",
      caption: typeof cell.post.caption === "string" ? cell.post.caption : undefined,
      mediaType: cell.post.mediaType === "image" || cell.post.mediaType === "video" ? cell.post.mediaType : undefined,
      videoUrl,
      coverImageUrl: typeof cell.post.coverImageUrl === "string" ? cell.post.coverImageUrl : undefined,
      externalUrl: fallbackUrl,
      ...(cell.post.postType === "carousel" && cell.post.extraImageUrls?.length ? { extraImageUrls: cell.post.extraImageUrls.slice(0, MAX_CAROUSEL_IMAGES - 1) } : {}),
    };
    }),
  };
}
