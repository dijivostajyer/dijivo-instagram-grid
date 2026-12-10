/**
 * Browser-side adapter for the private `workspace-media` bucket.
 *
 * The browser never receives the service-role key.  It asks our server for a
 * short-lived signed upload/download URL and streams the Blob directly to
 * Supabase Storage.  This deliberately avoids base64/JSON payloads (which
 * are unsuitable for Reel-sized videos).
 */
const STORAGE_PREFIX = "storage:workspace-media/";
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
import {
  failMediaUpload,
  finishMediaUpload,
  isMediaUploadCancelled,
  startMediaUpload,
  updateMediaUpload,
} from "./media-upload-state";
import { RESUMABLE_THRESHOLD_BYTES, buildMediaObjectPath, isInstagramObjectId, isSafePurpose, normalizeUploadMime, validateMediaUpload } from "./media-upload-policy";
import { MediaUploadCancelledError, describeUploadError, isDuplicateObjectError, startResumableUpload } from "./resumable-upload";
import { getSupabaseBrowserClient } from "./supabase-browser";
import { withBasePath } from "./base-path";

export function isWorkspaceMediaRef(value: string | undefined): value is string {
  return Boolean(value?.startsWith(STORAGE_PREFIX));
}

export function workspaceMediaPath(value: string): string {
  return value.slice(STORAGE_PREFIX.length);
}

/**
 * Hydration turns a private media ref into a short-lived Supabase signed URL.
 * Keep that URL attached to its original Storage object on the next save:
 * treating it as a new local file re-uploaded it on every refresh and made a
 * failed media fetch abort the whole workspace write.
 */
export function workspaceMediaRefFromSignedUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const marker = "/storage/v1/object/sign/workspace-media/";
    const index = url.pathname.indexOf(marker);
    if (index === -1) return undefined;
    const path = decodeURIComponent(url.pathname.slice(index + marker.length));
    return path ? `${STORAGE_PREFIX}${path}` : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveWorkspaceMedia(value: string): Promise<string> {
  if (!isWorkspaceMediaRef(value)) return value;
  const db = getSupabaseBrowserClient();
  if (!db) throw new Error("Supabase Auth yapılandırılmadı.");
  const { data, error } = await db.storage.from("workspace-media").createSignedUrl(workspaceMediaPath(value), 60 * 60);
  if (error || !data) throw new Error("Özel medya bağlantısı oluşturulamadı.");
  return data.signedUrl;
}

/**
 * Durumdaki medya değerini (ref, imzalı URL veya `refByObjectUrl` ile
 * eşlenmiş URL) kanonik workspace-media referansına çevirir.
 */
export function toWorkspaceMediaRef(value: string | undefined, refByUrl?: ReadonlyMap<string, string>): string | undefined {
  if (!value) return undefined;
  if (isWorkspaceMediaRef(value)) return value;
  const mapped = refByUrl?.get(value);
  if (mapped && isWorkspaceMediaRef(mapped)) return mapped;
  return workspaceMediaRefFromSignedUrl(value);
}

export async function uploadWorkspaceMedia(value: string, purpose: string): Promise<string> {
  if (isWorkspaceMediaRef(value) || !value) return value;
  const existingRef = workspaceMediaRefFromSignedUrl(value);
  if (existingRef) return existingRef;
  return uploadFromUrl(value, purpose);
}

/**
 * Kaynağın içeriğini HER ZAMAN yeni bir Storage nesnesine kopyalar.
 * Kopyalanan kayıtlar (ör. önceki aydan taşınan Story) kaynakla aynı
 * path'i paylaşmasın diye kullanılır; böylece birinin silinmesi diğerinin
 * medyasını bozmaz.
 */
export async function duplicateWorkspaceMedia(value: string, purpose: string): Promise<string> {
  const ref = toWorkspaceMediaRef(value);
  const source = ref ? await resolveWorkspaceMedia(ref) : value;
  return uploadFromUrl(source, purpose);
}

/**
 * Zaten bayt olarak çözülmüş medyayı (ör. paylaşım hazırlığında IndexedDB'den
 * okunan) kullanıcının Storage'ına yükler. Oturum yoksa `null`.
 */
export async function uploadWorkspaceMediaBytes(bytes: Uint8Array, mime: string, purpose: string): Promise<string | null> {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error("Medya 100 MB sınırını aşıyor.");
  const db = getSupabaseBrowserClient();
  if (!db) return null;
  const { data: userData } = await db.auth.getUser();
  const user = userData.user;
  if (!user) return null;
  return uploadBlob(db, user.id, new Blob([bytes as BlobPart], { type: mime }), mime, purpose, `bytes:${crypto.randomUUID()}`);
}

/**
 * Doğrulanmış bir Blob'u kullanıcının Storage'ına yükler. `objectId` verilirse nesne yolu
 * sabittir (`<userId>/<purpose>/<objectId>.<ext>`): aynı kaynak aynı markaya yeniden
 * aktarıldığında yeni kopya oluşmaz, var olan nesne kullanılır. 6 MB üstü dosyalar
 * resumable akışa düşer; `objectId` verilmişse orada da aynı sabit yol kullanılır
 * (sunucu kimliği doğrular), verilmemişse yol rastgeledir.
 */
export async function uploadWorkspaceMediaBlob(blob: Blob, mime: string, purpose: string, objectId?: string): Promise<string> {
  if (blob.size > MAX_UPLOAD_BYTES) throw new Error("Medya 100 MB sınırını aşıyor.");
  const db = getSupabaseBrowserClient();
  if (!db) throw new Error("Medya yüklemek için giriş yapın.");
  const { data: userData } = await db.auth.getUser();
  const user = userData.user;
  if (!user) throw new Error("Medya yüklemek için giriş yapın.");
  const normalizedMime = normalizeUploadMime(mime);
  if (!objectId || blob.size > RESUMABLE_THRESHOLD_BYTES) {
    return uploadBlob(db, user.id, blob, normalizedMime, purpose, objectId ? `${purpose}/${objectId}` : `blob:${crypto.randomUUID()}`, objectId);
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(objectId)) throw new Error("Geçersiz medya kimliği.");
  const extension = normalizedMime === "image/jpeg" ? "jpg" : normalizedMime.split("/")[1] || "bin";
  const path = `${user.id}/${purpose}/${objectId}.${extension}`;
  const ref = `${STORAGE_PREFIX}${path}`;
  const bucket = db.storage.from("workspace-media");
  const { data: ticket, error: ticketError } = await bucket.createSignedUploadUrl(path, { upsert: false });
  if (ticketError || !ticket) {
    if (isAlreadyExistsError(ticketError)) return ref;
    throw new Error(`Medya yükleme bağlantısı oluşturulamadı: ${ticketError?.message ?? "bilinmeyen hata"}`);
  }
  const { error } = await bucket.uploadToSignedUrl(path, ticket.token, blob, { contentType: normalizedMime, upsert: false });
  if (error && !isAlreadyExistsError(error)) throw new Error(`Medya Storage'a yüklenemedi: ${error.message}`);
  return ref;
}

/** Storage "nesne zaten var" yanıtı (409 / Duplicate): aynı içerik daha önce yüklenmiş demektir. */
export function isAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { statusCode?: unknown; status?: unknown; error?: unknown; message?: unknown };
  return String(record.statusCode ?? record.status ?? "") === "409"
    || /duplicate|already exists/i.test(String(record.error ?? ""))
    || /duplicate|already exists/i.test(String(record.message ?? ""));
}

async function uploadFromUrl(value: string, purpose: string): Promise<string> {
  const blobResponse = await fetch(value);
  if (!blobResponse.ok) throw new Error(`Yerel medya okunamadı (HTTP ${blobResponse.status}).`);
  const blob = await blobResponse.blob();
  if (blob.size > MAX_UPLOAD_BYTES) {
    throw new Error("Medya 100 MB sınırını aşıyor.");
  }
  const mime = blob.type || "application/octet-stream";
  const db = getSupabaseBrowserClient();
  if (!db) throw new Error("Medya yüklemek için giriş yapın.");
  const { data: userData } = await db.auth.getUser();
  const user = userData.user;
  if (!user) throw new Error("Medya yüklemek için giriş yapın.");
  return uploadBlob(db, user.id, blob, mime, purpose, value);
}

/** Kaynak başına sabit nesne yolu: aynı kaynağın yeniden denemesi aynı yola yazar (kaldığı yerden devam). */
const resumablePathBySource = new Map<string, string>();

async function uploadBlob(
  db: NonNullable<ReturnType<typeof getSupabaseBrowserClient>>,
  userId: string,
  blob: Blob,
  rawMime: string,
  purpose: string,
  sourceKey: string,
  objectId?: string,
): Promise<string> {
  // MOV (video/quicktime) bucket'ın izinli türü olmadığından mp4 olarak saklanır (bkz. media-upload-policy).
  const mime = normalizeUploadMime(rawMime);
  if (blob.size > RESUMABLE_THRESHOLD_BYTES) {
    return objectId
      ? uploadResumableToFixedPath(db, userId, blob, mime, purpose, sourceKey, objectId)
      : uploadResumable(db, userId, blob, mime, purpose, sourceKey);
  }
  const extension = mime === "image/jpeg" ? "jpg" : mime.split("/")[1] || "bin";
  const path = `${userId}/${purpose}/${crypto.randomUUID()}.${extension}`;
  const { data: ticket, error: ticketError } = await db.storage.from("workspace-media").createSignedUploadUrl(path, { upsert: false });
  if (ticketError || !ticket) throw new Error(`Medya yükleme bağlantısı oluşturulamadı: ${ticketError?.message ?? "bilinmeyen hata"}`);
  const { error } = await db.storage.from("workspace-media").uploadToSignedUrl(path, ticket.token, blob, { contentType: mime, upsert: false });
  if (error) throw new Error(`Medya Storage'a yüklenemedi: ${error.message}`);
  return `${STORAGE_PREFIX}${path}`;
}

type BrowserClient = NonNullable<ReturnType<typeof getSupabaseBrowserClient>>;

/** Sabit yollu (deterministik) büyük yüklemeler: aynı yol için tek uçuş. */
const fixedPathUploadsInFlight = new Map<string, Promise<string>>();

/**
 * Nesne Storage'da TAMAMLANMIŞ olarak var mı? Yalnız kullanıcının kendi önekinde listeler (RLS).
 * Listeleme başarısızsa "bilinmiyor" sayılır ve `false` döner: yükleme denenir, nesne gerçekten
 * varsa Storage 409 ile reddeder ve çağıran bunu ayrıca ele alır.
 */
async function workspaceObjectExists(db: BrowserClient, path: string): Promise<boolean> {
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  try {
    const { data, error } = await db.storage.from("workspace-media").list(path.slice(0, cut), { limit: 100, search: name });
    if (error || !data) return false;
    // Klasör girdilerinin kimliği/metaverisi olmaz; tamamlanmış nesnenin boyutu bilinir.
    return data.some((entry) => entry.name === name && Boolean(entry.id) && Number((entry.metadata as { size?: unknown } | null)?.size) > 0);
  } catch {
    return false;
  }
}

/**
 * İçe aktarılan Instagram medyasının 6 MB üstü dosyaları: yol `<userId>/<purpose>/<ig-kimlik>.<ext>`
 * olarak sabittir (küçük dosyalarla aynı şema). Böylece:
 *  - nesne zaten varsa yükleme hiç başlamaz, var olan yol döner;
 *  - aynı anda gelen ikinci çağrı (aynı sekme) ilkinin sonucunu bekler; başka sekme/cihaz aynı
 *    yola yazmayı bitirdiyse Storage 409 verir ve var olan nesne kullanılır (upsert kapalı);
 *  - sayfa yenilendikten sonra yarım kalan yükleme AYNI yola devam eder (parmak izi yolu içerir).
 */
async function uploadResumableToFixedPath(
  db: BrowserClient,
  userId: string,
  blob: Blob,
  mime: string,
  purpose: string,
  sourceKey: string,
  objectId: string,
): Promise<string> {
  if (!isInstagramObjectId(objectId) || !isSafePurpose(purpose)) throw new Error("Geçersiz medya kimliği.");
  const verdict = validateMediaUpload({ size: blob.size, mime });
  if (!verdict.ok) throw new Error(verdict.error);
  const path = buildMediaObjectPath(userId, purpose, verdict.extension, objectId);
  const ref = `${STORAGE_PREFIX}${path}`;
  const pending = fixedPathUploadsInFlight.get(path);
  if (pending) return pending;
  const run = (async () => {
    if (await workspaceObjectExists(db, path)) {
      // Bu kaynak için daha önce hata/iptal kartı kaldıysa (nesneyi başka sekme tamamladı) temizlenir.
      finishMediaUpload(sourceKey);
      return ref;
    }
    try {
      return await uploadResumable(db, userId, blob, verdict.contentType, purpose, sourceKey, { objectId, path });
    } catch (error) {
      // İptal kullanıcı kararıdır. Diğer her hatada: nesne bu arada tamamlandıysa (başka sekme,
      // ya da yanıtı kaybolan son parça) kopya denemek yerine o kullanılır.
      if (error instanceof MediaUploadCancelledError || !(await workspaceObjectExists(db, path))) throw error;
      finishMediaUpload(sourceKey);
      return ref;
    }
  })();
  fixedPathUploadsInFlight.set(path, run);
  const release = () => {
    if (fixedPathUploadsInFlight.get(path) === run) fixedPathUploadsInFlight.delete(path);
  };
  run.then(release, release);
  return run;
}

/**
 * 6 MB üzeri dosyalar: sunucu doğrulaması (/api/media/upload-intent) + TUS resumable yükleme.
 * Plan kaydı, bu fonksiyon çözülene (nesne Storage'da tamamlanana) kadar yazılmaz: çağıran zincir bekler.
 */
async function uploadResumable(
  db: BrowserClient,
  userId: string,
  blob: Blob,
  mime: string,
  purpose: string,
  sourceKey: string,
  fixed?: { objectId: string; path: string },
): Promise<string> {
  if (isMediaUploadCancelled(sourceKey)) throw new MediaUploadCancelledError();
  const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!baseUrl || !anonKey) throw new Error("Supabase yapılandırılmadı.");
  const accessToken = async () => {
    const { data } = await db.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("Medya yüklemek için giriş yapın.");
    return token;
  };
  const label = purpose.endsWith("/video") ? "Reel videosu" : "Medya";
  startMediaUpload(sourceKey, label, blob.size, () => undefined);
  try {
    // Sabit yol her seferinde sunucudan yeniden doğrulanır; oturum içi yol belleği yalnız rastgele yollar içindir.
    let path = fixed ? undefined : resumablePathBySource.get(sourceKey);
    if (!path) {
      const response = await fetch(withBasePath("/api/media/upload-intent"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${await accessToken()}` },
        body: JSON.stringify({ purpose, size: blob.size, mime, ...(fixed ? { objectId: fixed.objectId } : {}) }),
      });
      const intent = (await response.json().catch(() => ({}))) as { path?: string; contentType?: string; error?: string };
      if (!response.ok || !intent.path || !intent.contentType) throw new Error(intent.error ?? "Yükleme izni alınamadı.");
      // Sunucu yolu oturum sahibinin kimliğiyle başlamalı (RLS ile aynı kural); aksi halde reddet.
      if (!intent.path.startsWith(`${userId}/`)) throw new Error("Yükleme yolu doğrulanamadı.");
      // Sunucunun ürettiği yol istemcinin beklediğiyle birebir aynı olmalı (eski sunucu sürümü rastgele yol dönerse reddet).
      if (fixed && intent.path !== fixed.path) throw new Error("Yükleme yolu doğrulanamadı.");
      path = intent.path;
      if (!fixed) resumablePathBySource.set(sourceKey, path);
    }
    const handle = startResumableUpload({
      endpoint: `${baseUrl.replace(/\/+$/, "")}/storage/v1/upload/resumable`,
      bucket: "workspace-media",
      objectName: path,
      contentType: mime,
      blob,
      anonKey,
      getAccessToken: accessToken,
      // Sabit yolda parmak izi YOLU içerir: yenileme sonrası devam eden yükleme ile dönen referans hep aynı nesnedir
      // (eski sürümden kalan, rastgele yola ait kayıtlar bu anahtarla eşleşmez).
      fingerprintKey: fixed ? `fixed|${path}|${blob.size}` : `${userId}|${sourceKey}|${blob.size}`,
      onProgress: (loaded, total) => updateMediaUpload(sourceKey, { phase: "uploading", loaded, total, message: undefined }),
      onRetrying: () => updateMediaUpload(sourceKey, { phase: "retrying", message: "Bağlantı sorunu; yükleme otomatik olarak yeniden deneniyor…" }),
    });
    // İptal düğmesi bu yüklemeyi durdurur.
    startMediaUpload(sourceKey, label, blob.size, handle.abort);
    await handle.promise;
    resumablePathBySource.delete(sourceKey);
    finishMediaUpload(sourceKey);
    return `${STORAGE_PREFIX}${path}`;
  } catch (error) {
    if (error instanceof MediaUploadCancelledError) throw error; // durum zaten "iptal" olarak işaretli
    // Sabit yolda Storage'ın kesin "nesne zaten var" yanıtı başarıdır: içerik bu yolda tamamlanmış durumda.
    if (fixed && isDuplicateObjectError(error)) {
      finishMediaUpload(sourceKey);
      return `${STORAGE_PREFIX}${fixed.path}`;
    }
    failMediaUpload(sourceKey, describeUploadError(error));
    throw new Error(describeUploadError(error));
  }
}
