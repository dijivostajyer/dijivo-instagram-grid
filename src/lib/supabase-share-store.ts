import { createClient } from "@supabase/supabase-js";

import {
  MAX_SHARE_IMAGE_BYTES,
  MAX_SHARE_TOTAL_BYTES,
  MAX_SHARE_TOTAL_VIDEO_BYTES,
  MAX_SHARE_VIDEO_BYTES,
  createShareSnapshot,
  deserializeShareSnapshot,
  isWorkspaceMediaShareRef,
  type ShareSnapshot,
  type ShareSnapshotInput,
} from "./share";
import { safeErrorDetails, safeErrorMessage } from "./log-redaction";
import { getShareStorageConfig, type ShareStorageConfig } from "./share-config";
import { generateShareToken, isValidShareToken } from "./share-token";
import type { ShareCreateOptions, ShareStore } from "./share-store";
import { detectImageMime, detectVideoMime, imageExtension, videoExtension } from "./share-media";

const WORKSPACE_REF_PREFIX = "storage:workspace-media/";

/**
 * Paylaşım oluştururken eşzamanlı medya (indir → yükle) sayısı. Görsel başına ~1–10 MB: 6 eşzamanlı ≤ ~60 MB bellek.
 * Videolar ≤100 MB olduğundan en çok 2 eşzamanlı (≤ ~200 MB). Ölçüm: seri 13 görsel ≈ 61 sn (staging).
 */
export const SHARE_IMAGE_CONCURRENCY = 6;
export const SHARE_VIDEO_CONCURRENCY = 2;

/** Aynı anda en çok `max` iş çalıştıran basit sınırlayıcı; işler çağrı sırasıyla başlar (FIFO). */
function createLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    if (active >= max) return;
    const start = queue.shift();
    if (start) start();
  };
  return <T>(task: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      queue.push(() => {
        active += 1;
        task().then(resolve, reject).finally(() => {
          active -= 1;
          next();
        });
      });
      next();
    });
}

export type SnapshotRow = { token: string; version: number; created_at: string; payload: unknown; expires_at: string; revoked_at: string | null };

export interface SupabaseShareDriver {
  /** share-images bucket'ına görsel yükler. */
  upload(path: string, body: Uint8Array, contentType: string): Promise<void>;
  /** share-media (private) bucket'ına reel videosu yükler (§9). */
  uploadMedia(path: string, body: Uint8Array, contentType: string): Promise<void>;
  /** share-images bucket'ından görselleri siler. */
  remove(paths: string[]): Promise<void>;
  /** share-media bucket'ından videoları siler (§10 cleanup). */
  removeMedia(paths: string[]): Promise<void>;
  insert(row: SnapshotRow): Promise<void>;
  find(token: string): Promise<SnapshotRow | null>;
  /**
   * Kullanıcının private workspace-media nesnesini okur. Bayt akışı yalnız
   * sunucu belleğinde, tek dosya olarak tutulur; JSON/base64'e çevrilmez.
   */
  downloadWorkspaceMedia?(path: string): Promise<Uint8Array>;
  /** share-images bucket'ında signed URL üretir. */
  sign(path: string, seconds: number): Promise<string>;
  /** share-media bucket'ında signed URL üretir (§9). */
  signMedia(path: string, seconds: number): Promise<string>;
  revoke(token: string, revokedAt: string): Promise<void>;
}

function dataImage(value: string): { mime: string; bytes: Uint8Array; extension: string } | null {
  const match = /^data:(image\/(jpeg|png|webp));base64,([a-z0-9+/=]+)$/i.exec(value);
  if (!match) return null;
  const bytes = new Uint8Array(Buffer.from(match[3], "base64"));
  const png = bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte);
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  if ((match[2] === "png" && !png) || (match[2] === "jpeg" && !jpeg) || (match[2] === "webp" && !webp)) return null;
  return { mime: match[1].toLowerCase(), bytes, extension: match[2] === "jpeg" ? "jpg" : match[2] };
}

/** MP4: `ftyp` kutusu başlığı byte 4-8'de; WebM: EBML başlığı 1A 45 DF A3. */
function dataVideo(value: string): { mime: string; bytes: Uint8Array; extension: string } | null {
  const match = /^data:video\/(mp4|webm);base64,([a-z0-9+/=]+)$/i.exec(value);
  if (!match) return null;
  const bytes = new Uint8Array(Buffer.from(match[2], "base64"));
  const mp4 = bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  const webm = bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  if ((match[1] === "mp4" && !mp4) || (match[1] === "webm" && !webm)) return null;
  return { mime: `video/${match[1].toLowerCase()}`, bytes, extension: match[1].toLowerCase() };
}

type DecodedMedia = { mime: string; bytes: Uint8Array; extension: string };

/**
 * `storage:workspace-media/<ownerId>/…` referansını bayta çözer. Sahiplik
 * yolun ilk bölümüyle doğrulanır; MIME tipi Storage'ın `Content-Type`'ına
 * değil içerik baytlarına göre belirlenir.
 */
async function workspaceMedia(
  driver: SupabaseShareDriver,
  value: string,
  ownerId: string | undefined,
  kind: "image" | "video",
): Promise<DecodedMedia> {
  const path = value.slice(WORKSPACE_REF_PREFIX.length);
  if (!ownerId || !path.startsWith(`${ownerId}/`) || path.split("/").includes("..")) {
    throw new Error("workspace-media sahipliği doğrulanamadı.");
  }
  if (!driver.downloadWorkspaceMedia) throw new Error("workspace-media okuma desteklenmiyor.");
  const bytes = await driver.downloadWorkspaceMedia(path);
  if (kind === "image") {
    const mime = detectImageMime(bytes);
    if (!mime) throw new Error("Paylaşım görseli geçersiz (PNG/JPG/WebP olmalı).");
    return { mime, bytes, extension: imageExtension(mime) };
  }
  const mime = detectVideoMime(bytes);
  if (!mime) throw new Error("Paylaşım videosu geçersiz (MP4/WebM olmalı).");
  return { mime, bytes, extension: videoExtension(mime) };
}

function storagePath(token: string, index: number, extension: string): string {
  return `shares/${token}/${index.toString(36)}-${generateShareToken().slice(0, 8)}.${extension}`;
}

/** Reel videoları ayrı private share-media bucket'ında `media/` ön ekiyle yaşar (§9). */
function mediaStoragePath(token: string, index: number, extension: string): string {
  return `media/${token}/${index.toString(36)}-${generateShareToken().slice(0, 8)}.${extension}`;
}

function addDays(now: Date, days: number): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

export class SupabaseShareStore implements ShareStore {
  constructor(
    private readonly driver: SupabaseShareDriver,
    private readonly ttlDays: number,
    private readonly createToken: () => string = generateShareToken,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(input: ShareSnapshotInput, options: ShareCreateOptions = {}): Promise<ShareSnapshot> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = this.createToken();
      const uploadedImages: string[] = [];
      const uploadedMedia: string[] = [];
      try {
        const converted = await this.uploadDataMedia(input, token, uploadedImages, uploadedMedia, options.ownerId);
        const createdAt = this.now();
        const snapshot = createShareSnapshot(converted, token, createdAt.toISOString());
        await this.driver.insert({ token, version: snapshot.version, created_at: snapshot.createdAt, payload: snapshot, expires_at: addDays(createdAt, this.ttlDays).toISOString(), revoked_at: null });
        return snapshot;
      } catch (error) {
        lastError = error;
        // §10: yarım share bırakılmaz — hem görsel hem video objeleri temizlenir.
        if (uploadedImages.length > 0) {
          try { await this.driver.remove(uploadedImages); } catch (cleanupError) { console.warn("[share] Orphan görseller temizlenemedi:", safeErrorDetails(cleanupError)); }
        }
        if (uploadedMedia.length > 0) {
          try { await this.driver.removeMedia(uploadedMedia); } catch (cleanupError) { console.warn("[share] Orphan videolar temizlenemedi:", safeErrorDetails(cleanupError)); }
        }
        if (!(error instanceof Error) || !error.message.includes("duplicate")) break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Paylaşım kaydedilemedi.");
  }

  async get(token: string): Promise<ShareSnapshot | null> {
    if (!isValidShareToken(token)) return null;
    const row = await this.driver.find(token);
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= this.now().getTime()) return null;
    const snapshot = deserializeShareSnapshot(JSON.stringify(row.payload));
    return snapshot ? this.resolveStorageImages(snapshot) : null;
  }

  /** Geçerli (süresi dolmamış, iptal edilmemiş) snapshot; medya imzalanmaz. */
  async peek(token: string): Promise<ShareSnapshot | null> {
    if (!isValidShareToken(token)) return null;
    const row = await this.driver.find(token);
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= this.now().getTime()) return null;
    return deserializeShareSnapshot(JSON.stringify(row.payload));
  }

  async revoke(token: string): Promise<void> {
    if (!isValidShareToken(token)) return;
    await this.driver.revoke(token, this.now().toISOString());
  }

  /**
   * Data URL görselleri share-images, reel videoları ise
   * share-media (private) bucket'ına yüklenir (§9/§10).
   * Yüklemeler sınırlı eşzamanlılıkla paralel çalışır (indeksler çağrı sırasıyla atanır, carousel sırası korunur);
   * hata anına kadar yüklenen path'ler `uploadedImages`/`uploadedMedia` toplanır ve temizlik, uçuştaki
   * tüm yüklemeler bittikten SONRA yapılır.
   */
  private async uploadDataMedia(
    input: ShareSnapshotInput,
    token: string,
    uploadedImages: string[],
    uploadedMedia: string[],
    ownerId?: string,
  ): Promise<ShareSnapshotInput> {
    let totalImages = 0;
    let totalVideos = 0;
    let imageIndex = 0;
    let mediaIndex = 0;
    // Reel hücresinde kapak hem `imageUrl` hem `coverImageUrl` alanında bulunur;
    // aynı bayt iki kez yüklenmesin diye HÜCRE içinde data URL → storage eşlemesi tutulur.
    // Farklı hücreler ayrı yüklenir (her hücre kendi paylaşım nesnesidir).
    // Her medya kendi işini (indir → yükle) bağımsız yapar; sıra hücre/alan sırasıyla çağrıldığı için
    // yol indeksi ÇAĞRI anında (senkron) atanır, tamamlanma sırasından etkilenmez. Eşzamanlılık sınırlıdır:
    // görseller en çok SHARE_IMAGE_CONCURRENCY, videolar en çok SHARE_VIDEO_CONCURRENCY (bellek: video ≤100 MB).
    const limitImage = createLimiter(SHARE_IMAGE_CONCURRENCY);
    const limitVideo = createLimiter(SHARE_VIDEO_CONCURRENCY);
    // Hızlı hata: ilk gerçek hatadan sonra henüz BAŞLAMAMIŞ işler başlamaz ve AYNI kök hatayı taşır
    // (uçuştakiler biter ve temizlenir); böylece fazladan indirme/yükleme olmaz, hata mesajı değişmez.
    let failure: unknown = null;
    const guarded = async <T>(task: () => Promise<T>): Promise<T> => {
      if (failure !== null) throw failure;
      try {
        return await task();
      } catch (error) {
        if (failure === null) failure = error;
        throw error;
      }
    };
    const imageLimit = <T>(task: () => Promise<T>) => limitImage(() => guarded(task));
    const videoLimit = <T>(task: () => Promise<T>) => limitVideo(() => guarded(task));
    const makeConverters = (cache: Map<string, Promise<string>>) => {
    const convertImage = (url: string): Promise<string> => {
      const cached = cache.get(url);
      if (cached) return cached;
      const isRef = isWorkspaceMediaShareRef(url);
      const isData = url.startsWith("data:image/");
      if (!isRef && !isData) return Promise.resolve(url);
      const index = imageIndex;
      imageIndex += 1;
      const work = imageLimit(async () => {
        const image = isRef ? await workspaceMedia(this.driver, url, ownerId, "image") : dataImage(url);
        if (!image) throw new Error("Paylaşım görseli geçersiz.");
        if (image.bytes.byteLength > MAX_SHARE_IMAGE_BYTES) throw new Error("Paylaşım için yüklenen görseller çok büyük.");
        totalImages += image.bytes.byteLength;
        if (totalImages > MAX_SHARE_TOTAL_BYTES) throw new Error("Paylaşım için yüklenen görseller çok büyük.");
        const path = storagePath(token, index, image.extension);
        await this.driver.upload(path, image.bytes, image.mime);
        uploadedImages.push(path);
        return `storage:${path}`;
      });
      cache.set(url, work);
      return work;
    };
    const convertVideo = (url: string): Promise<string> => {
      const cached = cache.get(url);
      if (cached) return cached;
      const isRef = isWorkspaceMediaShareRef(url);
      const isData = url.startsWith("data:video/");
      if (!isRef && !isData) return Promise.resolve(url);
      const index = mediaIndex;
      mediaIndex += 1;
      const work = videoLimit(async () => {
        const video = isRef ? await workspaceMedia(this.driver, url, ownerId, "video") : dataVideo(url);
        if (!video) throw new Error("Paylaşım videosu geçersiz.");
        if (video.bytes.byteLength > MAX_SHARE_VIDEO_BYTES) throw new Error("Paylaşım için yüklenen videolar çok büyük.");
        totalVideos += video.bytes.byteLength;
        if (totalVideos > MAX_SHARE_TOTAL_VIDEO_BYTES) throw new Error("Paylaşım için yüklenen videolar çok büyük.");
        const path = mediaStoragePath(token, index, video.extension);
        await this.driver.uploadMedia(path, video.bytes, video.mime);
        uploadedMedia.push(path);
        return `storage:${path}`;
      });
      cache.set(url, work);
      return work;
    };
    return { convertImage, convertVideo };
    };
    // Faz 1: tüm dönüştürmeleri ESKİ SERİ SIRAYLA başlat (indeksler sabit), bekleme sınırlı eşzamanlılıkla paralel.
    const cellConverters = input.cells.map(() => makeConverters(new Map<string, Promise<string>>()));
    const brandConverters = makeConverters(new Map<string, Promise<string>>());
    const storyConverters = (input.stories ?? []).map(() => makeConverters(new Map<string, Promise<string>>()));
    const pending: Promise<unknown>[] = [];
    const start = (promise: Promise<string>) => { promise.catch(() => undefined); pending.push(promise); };
    try {
      input.cells.forEach((cell, i) => {
        const { convertImage, convertVideo } = cellConverters[i];
        if (cell.videoUrl) start(convertVideo(cell.videoUrl));
        if (cell.coverImageUrl) start(convertImage(cell.coverImageUrl));
        const gridImageIsVideo = cell.videoUrl !== undefined && cell.imageUrl === cell.videoUrl;
        if (!gridImageIsVideo) start(convertImage(cell.imageUrl));
        for (const extra of cell.extraImageUrls ?? []) start(convertImage(extra));
      });
      for (const highlight of input.brand.highlights ?? []) if (highlight.imageUrl) start(brandConverters.convertImage(highlight.imageUrl));
      (input.stories ?? []).forEach((story, i) => {
        start(story.mediaType === "video" ? storyConverters[i].convertVideo(story.mediaUrl) : storyConverters[i].convertImage(story.mediaUrl));
      });
      if (input.brand.profileImageUrl) start(brandConverters.convertImage(input.brand.profileImageUrl));
    } finally {
      // Hata olsa da uçuştaki yüklemeler bitmeden temizliğe geçilmez (yarım/yetim nesne kalmasın).
      await Promise.allSettled(pending);
    }
    // Faz 2: sonuçlar önbellekte hazır; ilk hata (eski seri sıradaki ilk hata) aynı sırayla fırlatılır.
    const cells = [];
    for (const [i, cell] of input.cells.entries()) {
      const { convertImage, convertVideo } = cellConverters[i];
      const videoUrl = cell.videoUrl ? await convertVideo(cell.videoUrl) : undefined;
      const coverImageUrl = cell.coverImageUrl ? await convertImage(cell.coverImageUrl) : undefined;
      // Kapaksız reel'in grid görseli video nesnesinin kendisi olabilir; paylaşımda
      // görsel yuvası kapak görseliyle doldurulur (video baytı görsel sayılmaz).
      const gridImageIsVideo = cell.videoUrl !== undefined && cell.imageUrl === cell.videoUrl;
      if (gridImageIsVideo && !coverImageUrl) throw new Error("Reel için kapak görseli gerekli; gönderiye bir kapak yükleyin.");
      const imageUrl = gridImageIsVideo ? coverImageUrl! : await convertImage(cell.imageUrl);
      const extraImageUrls: string[] = [];
      for (const extra of cell.extraImageUrls ?? []) extraImageUrls.push(await convertImage(extra));
      cells.push({ ...cell, imageUrl, videoUrl, coverImageUrl, ...(extraImageUrls.length ? { extraImageUrls } : {}) });
    }
    const highlights = [];
    for (const highlight of input.brand.highlights ?? []) {
      highlights.push({ ...highlight, imageUrl: highlight.imageUrl ? await brandConverters.convertImage(highlight.imageUrl) : undefined });
    }
    const stories = [];
    for (const [i, story] of (input.stories ?? []).entries()) {
      const { convertImage, convertVideo } = storyConverters[i];
      stories.push({ ...story, mediaUrl: story.mediaType === "video" ? await convertVideo(story.mediaUrl) : await convertImage(story.mediaUrl) });
    }
    return {
      ...input,
      brand: {
        ...input.brand,
        profileImageUrl: input.brand.profileImageUrl ? await brandConverters.convertImage(input.brand.profileImageUrl) : undefined,
        ...(input.brand.highlights ? { highlights } : {}),
      },
      cells,
      ...(input.stories ? { stories } : {}),
    };
  }

  /**
   * `storage:` referanslarını bucket'larına göre signed URL'e
   * çevirir: görseller share-images, videolar share-media (§9).
   */
  private async resolveStorageImages(snapshot: ShareSnapshot): Promise<ShareSnapshot> {
    const resolveImage = async (url: string): Promise<string> =>
      url.startsWith("storage:") ? this.driver.sign(url.slice(8), 3600) : url;
    const resolveVideo = async (url: string | undefined): Promise<string | undefined> =>
      url === undefined ? undefined : url.startsWith("storage:media/") ? this.driver.signMedia(url.slice(8), 3600) : url;
    return {
      ...snapshot,
      brand: {
        ...snapshot.brand,
        profileImageUrl: snapshot.brand.profileImageUrl ? await resolveImage(snapshot.brand.profileImageUrl) : undefined,
        ...(snapshot.brand.highlights
          ? { highlights: await Promise.all(snapshot.brand.highlights.map(async (highlight) => ({ ...highlight, imageUrl: highlight.imageUrl ? await resolveImage(highlight.imageUrl) : undefined }))) }
          : {}),
      },
      cells: await Promise.all(snapshot.cells.map(async (cell) => ({
        ...cell,
        imageUrl: await resolveImage(cell.imageUrl),
        videoUrl: await resolveVideo(cell.videoUrl),
        coverImageUrl: cell.coverImageUrl === undefined ? undefined : await resolveImage(cell.coverImageUrl),
        ...(cell.extraImageUrls?.length ? { extraImageUrls: await Promise.all(cell.extraImageUrls.map((extra) => resolveImage(extra))) } : {}),
      }))),
      ...(snapshot.stories
        ? {
            stories: await Promise.all(snapshot.stories.map(async (story) => ({
              ...story,
              mediaUrl: story.mediaType === "video" ? (await resolveVideo(story.mediaUrl)) ?? story.mediaUrl : await resolveImage(story.mediaUrl),
            }))),
          }
        : {}),
    };
  }
}

export function createSupabaseShareDriver(config: ShareStorageConfig = getShareStorageConfig()): SupabaseShareDriver {
  const client = createClient(config.url, config.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  return {
    async upload(path, body, contentType) {
      const { error } = await client.storage.from(config.bucket).upload(path, body, { contentType, upsert: false });
      if (error) {
        console.error("[share-api]", { step: "upload_image", bucket: config.bucket, errorName: error.name, error: safeErrorMessage(error) });
        throw new Error(`share-images upload başarısız: ${error.message}`);
      }
    },
    async uploadMedia(path, body, contentType) {
      const { error } = await client.storage.from(config.mediaBucket).upload(path, body, { contentType, upsert: false });
      if (error) {
        console.error("[share-api]", { step: "upload_media", bucket: config.mediaBucket, errorName: error.name, error: safeErrorMessage(error) });
        throw new Error(`share-media upload başarısız: ${error.message}`);
      }
    },
    async downloadWorkspaceMedia(path) {
      const { data, error } = await client.storage.from(config.workspaceBucket).download(path);
      if (error || !data) {
        console.error("[share-api]", { step: "download_workspace_media", bucket: config.workspaceBucket, errorName: error?.name, error: safeErrorMessage(error, "nesne bulunamadı") });
        throw new Error(`workspace-media okuma başarısız: ${error?.message ?? "nesne bulunamadı"}`);
      }
      return new Uint8Array(await data.arrayBuffer());
    },
    async remove(paths) {
      const { error } = await client.storage.from(config.bucket).remove(paths);
      if (error) {
        console.error("[share-api]", { step: "remove_images", bucket: config.bucket, errorName: error.name, error: safeErrorMessage(error) });
        throw new Error(`share-images cleanup başarısız: ${error.message}`);
      }
    },
    async removeMedia(paths) {
      const { error } = await client.storage.from(config.mediaBucket).remove(paths);
      if (error) {
        console.error("[share-api]", { step: "remove_media", bucket: config.mediaBucket, errorName: error.name, error: safeErrorMessage(error) });
        throw new Error(`share-media cleanup başarısız: ${error.message}`);
      }
    },
    async insert(row) {
      const { error } = await client.from("share_snapshots").insert(row);
      if (error) {
        console.error("[share-api]", { step: "insert_snapshot", errorName: error.name, errorCode: error.code, error: safeErrorMessage(error) });
        throw new Error(error.code === "23505" ? "duplicate token" : `share_snapshots insert başarısız: ${error.message}`);
      }
    },
    async find(token) {
      const { data, error } = await client.from("share_snapshots").select("token,version,created_at,payload,expires_at,revoked_at").eq("token", token).maybeSingle();
      if (error) {
        console.error("[share-api]", { step: "find_snapshot", errorName: error.name, errorCode: error.code, error: safeErrorMessage(error) });
        throw new Error(`share_snapshots okuma başarısız: ${error.message}`);
      }
      return data as SnapshotRow | null;
    },
    async sign(path, seconds) {
      const { data, error } = await client.storage.from(config.bucket).createSignedUrl(path, seconds);
      if (error || !data) {
        console.error("[share-api]", { step: "sign_image", bucket: config.bucket, errorName: error?.name, error: safeErrorMessage(error, "bilinmeyen hata") });
        throw new Error(`share-images signed URL üretilemedi: ${error?.message ?? "bilinmeyen hata"}`);
      }
      return data.signedUrl;
    },
    async signMedia(path, seconds) {
      const { data, error } = await client.storage.from(config.mediaBucket).createSignedUrl(path, seconds);
      if (error || !data) {
        console.error("[share-api]", { step: "sign_media", bucket: config.mediaBucket, errorName: error?.name, error: safeErrorMessage(error, "bilinmeyen hata") });
        throw new Error(`share-media signed URL üretilemedi: ${error?.message ?? "bilinmeyen hata"}`);
      }
      return data.signedUrl;
    },
    async revoke(token, revokedAt) {
      const { error } = await client.from("share_snapshots").update({ revoked_at: revokedAt }).eq("token", token);
      if (error) {
        console.error("[share-api]", { step: "revoke_snapshot", errorName: error.name, error: safeErrorMessage(error) });
        throw new Error(`share_snapshots revoke başarısız: ${error.message}`);
      }
    },
  };
}
