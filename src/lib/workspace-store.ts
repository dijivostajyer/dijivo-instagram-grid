"use client";

import type { User } from "@supabase/supabase-js";

import { syncActiveProject } from "./brand-ops";
import { getSupabaseBrowserClient } from "./supabase-browser";
import type { GridProject, PersistedAppState } from "./storage";
import type { Brand, ExistingPost, PlannedPost, Story } from "./types";
import { isWorkspaceMediaRef, uploadWorkspaceMedia, uploadWorkspaceMediaBlob, workspaceMediaPath, workspaceMediaRefFromSignedUrl } from "./workspace-media-store";
import { InstagramMediaCopyError, copyInstagramMedia, isInstagramCdnUrl } from "./instagram/import-media";
import { isInstagramPostUrl } from "./reel-media";
import { MAX_CAROUSEL_IMAGES } from "./carousel";
import { isProjectMonthConflict } from "./project-ops";
import { brandFingerprint, postFingerprint, type MediaMapper, type PushScope, type SyncFingerprints } from "./workspace-sync";

type BrandRow = Record<string, unknown>;
type PostRow = Record<string, unknown>;
const stored = (value: string | undefined) => isWorkspaceMediaRef(value) ? workspaceMediaPath(value) : value ?? null;
/**
 * DB sütunu → durum değeri. Şema (202610080002) http(s) bağlantısına da izin verir:
 * Storage'a kopyalanamayan içe aktarılmış medya özgün bağlantısıyla saklanır ve
 * okunurken Storage yolu sanılıp bozulmamalıdır.
 */
export const mediaRefFromColumn = (value: unknown) =>
  typeof value === "string" ? (/^https?:\/\//i.test(value) ? value : `storage:workspace-media/${value}`) : undefined;
const ref = mediaRefFromColumn;

/** Carousel: DB'ye çıplak yol dizisi yazılır (sıra korunur, en fazla 9 ek fotoğraf). */
function extraPathsForRow(urls: string[] | undefined): string[] {
  return (urls ?? [])
    .slice(0, MAX_CAROUSEL_IMAGES - 1)
    .map((url) => stored(url))
    .filter((path): path is string => typeof path === "string" && path.length > 0);
}

/** Carousel: DB'den okunan çıplak yollar Storage referansına çevrilir; geçersiz öğeler atlanır. Boşsa undefined. */
function extraRefsFromRow(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = value
    .filter((item): item is string => typeof item === "string" && item.length > 0)
    .slice(0, MAX_CAROUSEL_IMAGES - 1)
    .map((item) => ref(item) as string);
  return refs.length > 0 ? refs : undefined;
}

/**
 * Oturum boyunca yaşayan yükleme önbelleği: kaynak (blob / dış URL) →
 * workspace-media referansı. Autosave her seferinde canlı state'i (blob
 * URL'leriyle) gönderir; önbellek olmadan aynı medya her kayıtta yeni bir
 * Storage nesnesi olarak tekrar yükleniyor ve eskisi sahipsiz kalıyordu.
 * Promise saklanır, böylece aynı kayıtta aynı blob'u kullanan alanlar
 * (ör. Reel görseli ve kapağı) da tek yüklemeyi paylaşır.
 */
export type WorkspaceMediaUploadCache = Map<string, Promise<string>>;

/**
 * Bu oturumda kalıcı olarak kopyalanamayan Instagram bağlantıları (süresi dolmuş, 4xx,
 * desteklenmeyen tür/boyut). Her otomatik kayıtta yeniden indirilmeye çalışılmaz.
 */
const failedInstagramMedia = new Set<string>();

/** Yalnız testler için: oturum içi başarısız Instagram medyası listesini temizler. */
export function resetInstagramMediaFailures() {
  failedInstagramMedia.clear();
}

/**
 * İçe aktarılan Instagram CDN medyası: indirilir, doğrulanır, markanın Storage önekine
 * kopyalanır. Başarısızlıkta görsel için özgün bağlantı korunur (kayıt bozulmaz);
 * video için hata fırlatılır ve çağıranın kapak + permalink yedeği devreye girer.
 */
async function copyImportedInstagramMedia(value: string, purpose: string): Promise<string> {
  if (failedInstagramMedia.has(value)) {
    if (purpose.endsWith("/video")) throw new InstagramMediaCopyError("expired");
    return value;
  }
  try {
    return await copyInstagramMedia(value, purpose, { upload: uploadWorkspaceMediaBlob });
  } catch (error) {
    const failure = error instanceof InstagramMediaCopyError ? error : new InstagramMediaCopyError("upload");
    if (failure.permanent) failedInstagramMedia.add(value);
    // Bağlantı ve imza loglanmaz; yalnız amaç türü ve neden.
    console.warn("[workspace] Instagram medyası kopyalanamadı; özgün bağlantı korunuyor", {
      kind: purpose.split("/").pop(), reason: failure.reason, httpStatus: failure.httpStatus,
    });
    if (purpose.endsWith("/video")) throw failure;
    return value;
  }
}

export async function materializeMedia(state: PersistedAppState, user: User, cache: WorkspaceMediaUploadCache): Promise<PersistedAppState> {
  const upload = async (value: string | undefined, purpose: string): Promise<string | undefined> => {
    if (!value) return undefined;
    // Zaten kalıcı olan medya (ref veya hydrate edilmiş imzalı URL) ağ
    // çağrısı olmadan referansına döner; önbelleğe gerek yok.
    if (isWorkspaceMediaRef(value) || workspaceMediaRefFromSignedUrl(value)) return uploadWorkspaceMedia(value, purpose);
    // Anahtar marka önekini içerir: aynı blob başka markaya kopyalanmışsa o
    // marka kendi nesnesini alır. Marka silme Storage'da yalnız o markanın
    // önekini temizlediği için diğer markanın medyası bozulmaz.
    const key = `${user.id}\n${purpose.split("/")[0]}\n${value}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = isInstagramCdnUrl(value) ? copyImportedInstagramMedia(value, purpose) : uploadWorkspaceMedia(value, purpose);
    cache.set(key, pending);
    // Başarısız yükleme önbellekte kalmaz; sonraki kayıt yeniden dener. Instagram
    // medyası özgün bağlantıyla döndüyse (kopyalanamadı) de önbellekte tutulmaz.
    pending.then((result) => { if (result === value) cache.delete(key); }, () => cache.delete(key));
    return pending;
  };
  const brand = async (item: Brand): Promise<Brand> => ({
    ...item,
    profileImageUrl: await upload(item.profileImageUrl, `${item.id}/profile`),
    highlights: await Promise.all((item.highlights ?? []).map(async (highlight) => ({ ...highlight, imageUrl: await upload(highlight.imageUrl, `${item.id}/highlight`) }))),
  });
  const materializePost = async <T extends ExistingPost | PlannedPost>(item: T, brandId: string): Promise<T> => {
    const externalUrl = item.externalUrl ?? (isInstagramPostUrl(item.videoUrl) ? item.videoUrl : undefined);
    let videoUrl: string | undefined;
    try {
      // Eski kayıtların yanlışlıkla video alanına yazdığı Instagram
      // permalink'i Storage'a kopyalanmaya çalışılmaz.
      videoUrl = isInstagramPostUrl(item.videoUrl) ? undefined : await upload(item.videoUrl, `${brandId}/video`);
    } catch (error) {
      // Dış CDN videosu indirilemiyorsa tüm çalışma alanı yazımını bozma.
      // Kapak + Instagram permalink fallback'i korunur.
      if (!externalUrl) throw error;
      console.warn("[workspace] Reel videosu kopyalanamadı; fallback kullanılacak", { postId: item.id });
    }
    return {
      ...item,
      externalUrl,
      imageUrl: (await upload(item.imageUrl, `${brandId}/post`)) ?? item.imageUrl,
      videoUrl,
      mediaType: videoUrl ? item.mediaType : (item.mediaType === "video" ? "image" : item.mediaType),
      coverImageUrl: await upload(item.coverImageUrl, `${brandId}/cover`),
      // Carousel: sıra korunur (Promise.all sırayı bozmaz); üst sınır 9 ek fotoğraf.
      ...(item.extraImageUrls?.length
        ? {
            extraImageUrls: await Promise.all(
              item.extraImageUrls.slice(0, MAX_CAROUSEL_IMAGES - 1).map(async (url) => (await upload(url, `${brandId}/post`)) ?? url),
            ),
          }
        : {}),
    };
  };
  const brands = await Promise.all((state.brands ?? []).map(brand));
  const projects = await Promise.all((state.projects ?? []).map(async (project) => ({
    ...project, brand: await brand(project.brand), existingPosts: await Promise.all(project.existingPosts.map((item) => materializePost(item, project.brandId ?? project.brand.id))), plannedPosts: await Promise.all(project.plannedPosts.map((item) => materializePost(item, project.brandId ?? project.brand.id))),
    // Hydration sonrası Story medyası imzalı URL'dir; DB'ye URL değil
    // workspace-media referansı yazılmalı.
    stories: await Promise.all((project.stories ?? []).map(async (story) => ({ ...story, mediaUrl: (await upload(story.mediaUrl, `${project.brandId ?? project.brand.id}/story`)) ?? story.mediaUrl }))),
  })));
  const activeBrand = brands.find((item) => item.id === state.activeBrandId) ?? state.brand;
  const activeProject = projects.find((item) => item.id === state.activeProjectId);
  return { ...state, brands, projects, brand: activeBrand, existingPosts: activeProject?.existingPosts ?? state.existingPosts, plannedPosts: activeProject?.plannedPosts ?? state.plannedPosts };
}

function mergeBrand(remote: Brand, local: Brand): Brand {
  const preferRemote = <T,>(remoteValue: T | undefined, localValue: T | undefined): T | undefined =>
    remoteValue ?? localValue;
  const remoteHighlights = remote.highlights ?? [];
  const highlightIds = new Set(remoteHighlights.map((highlight) => highlight.id));
  return {
    ...local,
    ...remote,
    displayName: preferRemote(remote.displayName, local.displayName),
    profileImageUrl: preferRemote(remote.profileImageUrl, local.profileImageUrl),
    bio: preferRemote(remote.bio, local.bio), website: preferRemote(remote.website, local.website),
    phone: preferRemote(remote.phone, local.phone), email: preferRemote(remote.email, local.email),
    category: preferRemote(remote.category, local.category),
    postCount: preferRemote(remote.postCount, local.postCount),
    followersCount: preferRemote(remote.followersCount, local.followersCount),
    followingCount: preferRemote(remote.followingCount, local.followingCount),
    hashtagGroups: remote.hashtagGroups?.length ? remote.hashtagGroups : (local.hashtagGroups ?? []),
    defaultMentions: remote.defaultMentions?.length ? remote.defaultMentions : (local.defaultMentions ?? []),
    defaultCtas: remote.defaultCtas?.length ? remote.defaultCtas : (local.defaultCtas ?? []),
    highlights: [...remoteHighlights, ...(local.highlights ?? []).filter((highlight) => !highlightIds.has(highlight.id))],
  };
}

/** Baseline'a göre karar vermek için: önceki eşitlemedeki parmak izleri + yerel medya eşlemesi. */
export interface ReconcileContext {
  baseline: SyncFingerprints | null;
  canonical: MediaMapper;
}

/**
 * Aynı gönderi iki tarafta da varsa: yalnız YEREL taraf baseline'dan değiştiyse ve
 * bulut değişmediyse yerel düzenleme korunur (kaydedilememiş çevrimdışı düzenleme
 * kaybolmaz); aksi halde bulut kazanır. Yalnız yerelde olan gönderi, baseline'da
 * varsa ve yerelde değişmediyse başka cihazda silinmiştir → düşer; yerelde yeni
 * veya değişmişse korunur.
 */
function mergePosts<T extends ExistingPost | PlannedPost>(remote: T[], local: T[], projectId: string, context?: ReconcileContext): T[] {
  const baseline = context?.baseline?.posts;
  const fingerprint = (post: T) => postFingerprint(post, projectId, context!.canonical);
  const localById = new Map(local.map((post) => [post.id, post]));
  const remoteIds = new Set(remote.map((post) => post.id));
  const merged = remote.map((post) => {
    const localPost = localById.get(post.id);
    const base = baseline?.[post.id];
    if (!context || !localPost || base === undefined) return post;
    return fingerprint(localPost) !== base && fingerprint(post) === base ? localPost : post;
  });
  const localOnly = local.filter((post) => {
    if (remoteIds.has(post.id)) return false;
    const base = baseline?.[post.id];
    return !(context && base !== undefined && fingerprint(post) === base);
  });
  return [...merged, ...localOnly];
}

function mergeBrandWithBaseline(remote: Brand, local: Brand, context?: ReconcileContext): Brand {
  const base = context?.baseline?.brands[remote.id];
  if (context && base !== undefined && brandFingerprint(local, context.canonical) !== base && brandFingerprint(remote, context.canonical) === base) {
    // Yalnız yerel değişti: yerel alanlar önceliklidir (öne çıkanlar kimliğe göre birleşir).
    return mergeBrand(local, remote);
  }
  return mergeBrand(remote, local);
}

/**
 * Entity-level, non-destructive initial reconciliation. Remote records win
 * when the same ID exists (unless only the local copy changed since the last
 * sync, see `mergePosts`); local records missing remotely are retained so a
 * partially migrated workspace (brands/projects present, posts absent) heals
 * itself on the next sync.
 */
export function reconcileWorkspaceState(
  remote: PersistedAppState | null,
  local: PersistedAppState,
  context?: ReconcileContext,
): PersistedAppState {
  if (!remote) return local;
  const localBrands = new Map((local.brands ?? []).map((brand) => [brand.id, brand]));
  const brands = (remote.brands ?? []).map((brand) => {
    const localBrand = localBrands.get(brand.id);
    if (localBrand) localBrands.delete(brand.id);
    return localBrand ? mergeBrandWithBaseline(brand, localBrand, context) : brand;
  });
  brands.push(...localBrands.values());

  const localProjects = new Map((local.projects ?? []).map((project) => [project.id, project]));
  const projects = (remote.projects ?? []).map((project) => {
    const localProject = localProjects.get(project.id);
    if (localProject) localProjects.delete(project.id);
    if (!localProject) return project;
    const brand = brands.find((item) => item.id === project.brandId) ?? project.brand;
    return {
      ...project,
      brand,
      existingPosts: mergePosts(project.existingPosts, localProject.existingPosts, project.id, context),
      plannedPosts: mergePosts(project.plannedPosts, localProject.plannedPosts, project.id, context),
    };
  });
  projects.push(...localProjects.values());

  const activeBrandId = remote.activeBrandId && brands.some((brand) => brand.id === remote.activeBrandId)
    ? remote.activeBrandId : local.activeBrandId;
  const activeProjectId = remote.activeProjectId && projects.some((project) => project.id === remote.activeProjectId)
    ? remote.activeProjectId : local.activeProjectId;
  const activeBrand = brands.find((brand) => brand.id === activeBrandId) ?? brands[0] ?? local.brand;
  const activeProject = projects.find((project) => project.id === activeProjectId);
  return {
    version: 3, brands, projects, activeBrandId, activeProjectId, brand: activeBrand,
    existingPosts: activeProject?.existingPosts ?? local.existingPosts,
    plannedPosts: activeProject?.plannedPosts ?? local.plannedPosts,
  };
}

export async function pullWorkspace(user: User): Promise<PersistedAppState | null> {
  const db = getSupabaseBrowserClient(); if (!db) return null;
  const [brandsResult, projectsResult, postsResult, highlightsResult, storiesResult, prefsResult] = await Promise.all([
    db.from("workspace_brands").select("*").eq("user_id", user.id), db.from("workspace_projects").select("*").eq("user_id", user.id),
    db.from("workspace_posts").select("*").eq("user_id", user.id), db.from("workspace_highlights").select("*").eq("user_id", user.id),
    db.from("workspace_stories").select("*").eq("user_id", user.id),
    db.from("workspace_prefs").select("*").eq("user_id", user.id).maybeSingle(),
  ]);
  if (brandsResult.error || projectsResult.error || postsResult.error || highlightsResult.error || storiesResult.error || prefsResult.error) throw new Error("Workspace okunamadı.");
  const rawBrands = (brandsResult.data ?? []) as BrandRow[];
  if (!rawBrands.length) return null;
  const rawHighlights = (highlightsResult.data ?? []) as BrandRow[];
  const brands: Brand[] = rawBrands.map((row) => ({ id: String(row.id), name: String(row.name), username: String(row.username), displayName: row.display_name as string | undefined, profileImageUrl: ref(row.profile_image_path), bio: row.bio as string | undefined, website: row.website as string | undefined, phone: row.phone as string | undefined, email: row.email as string | undefined, category: row.category as string | undefined, postCount: row.post_count as number | undefined, followersCount: row.followers_count as number | undefined, followingCount: row.following_count as number | undefined, hashtagGroups: (row.hashtag_groups as Brand["hashtagGroups"]) ?? [], defaultMentions: (row.default_mentions as string[]) ?? [], defaultCtas: (row.default_ctas as string[]) ?? [], highlights: rawHighlights.filter((h) => h.brand_id === row.id).map((h) => ({ id: String(h.id), title: String(h.title), imageUrl: ref(h.image_path) })) }));
  const rawPosts = (postsResult.data ?? []) as PostRow[];
  const rawStories = (storiesResult.data ?? []) as BrandRow[];
  const projects: GridProject[] = ((projectsResult.data ?? []) as BrandRow[]).map((project) => {
    const mapPost = (row: PostRow) => ({ id: String(row.id), source: row.source as "mevcut" | "planlanan", imageUrl: ref(row.image_path) ?? "", alt: row.alt as string | undefined, aspectRatio: row.aspect_ratio as ExistingPost["aspectRatio"], postType: row.post_type as ExistingPost["postType"], caption: row.caption as string | undefined, mediaType: row.media_type as ExistingPost["mediaType"], videoUrl: ref(row.video_path), coverImageUrl: ref(row.cover_path), extraImageUrls: extraRefsFromRow(row.extra_image_paths), externalUrl: row.external_url as string | undefined, recencyIndex: row.recency_index as number, planOrder: row.plan_order as number, pinned: Boolean(row.pinned), pinnedOrder: row.pinned_order as number | undefined, gridOrder: typeof row.grid_order === "number" ? row.grid_order : undefined });
    const posts = rawPosts.filter((post) => post.project_id === project.id);
    const stories = rawStories.filter((story) => story.project_id === project.id).map((story) => ({ id: String(story.id), mediaType: story.media_type === "video" ? "video" as const : "image" as const, mediaUrl: ref(story.media_path) ?? "", createdAt: String(story.created_at), sortOrder: Number(story.sort_order), expiresAt: story.expires_at as string | undefined })).filter((story) => Boolean(story.mediaUrl));
    return { id: String(project.id), name: String(project.name), month: Number(project.month), year: Number(project.year), createdAt: String(project.created_at), updatedAt: String(project.updated_at), brandId: String(project.brand_id), brand: brands.find((brand) => brand.id === project.brand_id) ?? brands[0], existingPosts: posts.filter((post) => post.source === "mevcut").map(mapPost) as ExistingPost[], plannedPosts: posts.filter((post) => post.source === "planlanan").map(mapPost) as PlannedPost[], stories };
  });
  const prefs = prefsResult.data as BrandRow | null;
  const activeBrandId = typeof prefs?.active_brand_id === "string" ? prefs.active_brand_id : brands[0].id;
  const activeProjectId = typeof prefs?.active_project_id === "string" ? prefs.active_project_id : (projects.find((p) => p.brandId === activeBrandId)?.id ?? "");
  const active = projects.find((p) => p.id === activeProjectId);
  return { version: 3, brands, activeBrandId, projects, activeProjectId, brand: brands.find((b) => b.id === activeBrandId) ?? brands[0], existingPosts: active?.existingPosts ?? [], plannedPosts: active?.plannedPosts ?? [] };
}

/**
 * `grid_order` sütunu 20261014130000 migration'ı ile gelir. Kod migration'dan
 * önce yayına çıkarsa tüm gönderi yazımı "sütun yok" hatasıyla durmasın:
 * yalnız bu hatada sütunsuz bir kez yeniden denenir (ortak sıra o zaman
 * yalnız yerelde kalır) ve oturum boyunca sütun gönderilmez.
 */
let gridOrderColumnMissing = false;

function isMissingGridOrderColumn(error: { message?: string; code?: string } | null): boolean {
  return Boolean(error && /grid_order/.test(error.message ?? "") && (error.code === "PGRST204" || error.code === "42703" || /column|schema cache/i.test(error.message ?? "")));
}

type WorkspaceDb = NonNullable<ReturnType<typeof getSupabaseBrowserClient>>;

/**
 * `extra_image_paths` (carousel ek fotoğrafları) sütunu için aynı güvence: kod
 * migration'dan önce yayınlansa da tüm gönderi yazımı durmaz; yalnız bu hatada
 * sütunsuz yeniden denenir (ek fotoğraflar o zaman yalnız yerelde kalır).
 */
let extraImagePathsColumnMissing = false;

function isMissingExtraImagePathsColumn(error: { message?: string; code?: string } | null): boolean {
  return Boolean(error && /extra_image_paths/.test(error.message ?? "") && (error.code === "PGRST204" || error.code === "42703" || /column|schema cache/i.test(error.message ?? "")));
}

async function upsertPostRows(db: WorkspaceDb, rows: Array<Record<string, unknown>>) {
  const send = (input: Array<Record<string, unknown>>) =>
    db.from("workspace_posts").upsert(input, { onConflict: "id" }).select("id, project_id");
  const strip = () => {
    let out = rows;
    if (gridOrderColumnMissing) out = out.map(({ grid_order: _gridOrder, ...row }) => row);
    if (extraImagePathsColumnMissing) out = out.map(({ extra_image_paths: _extra, ...row }) => row);
    return out;
  };
  let result = await send(strip());
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (isMissingGridOrderColumn(result.error)) {
      gridOrderColumnMissing = true;
      console.warn("[workspace] workspace_posts.grid_order sütunu yok; migration uygulanana kadar ortak grid sırası buluta yazılmayacak.");
    } else if (isMissingExtraImagePathsColumn(result.error)) {
      extraImagePathsColumnMissing = true;
      console.warn("[workspace] workspace_posts.extra_image_paths sütunu yok; migration uygulanana kadar carousel ek fotoğrafları buluta yazılmayacak.");
    } else return result;
    result = await send(strip());
  }
  return result;
}

/**
 * workspace_stories satırları. Her satır kendi projesinin `project_id`'si
 * ile yazılır; projesiz veya Storage'a bağlanmamış (blob/URL) medya asla
 * yazılmaz, böylece belirsiz veya kırık Story kaydı üretilmez.
 */
export function buildStoryRows(userId: string, projects: readonly GridProject[]) {
  return projects.flatMap((project) => {
    if (!project.id) return [];
    return (project.stories ?? []).flatMap((story: Story) => {
      if (!isWorkspaceMediaRef(story.mediaUrl)) {
        console.warn("[workspace] Story medyası Storage'a bağlı değil; satır yazılmadı.", { storyId: story.id, projectId: project.id });
        return [];
      }
      return [{ user_id: userId, id: story.id, brand_id: project.brandId ?? project.brand.id, project_id: project.id, media_type: story.mediaType, media_path: workspaceMediaPath(story.mediaUrl), created_at: story.createdAt, sort_order: story.sortOrder, expires_at: story.expiresAt ?? null }];
    });
  });
}

/**
 * workspace_projects (user_id, brand_id, month, year) benzersizlik kuralı ihlal edildi:
 * aynı marka için aynı ay planı başka bir kayıtla zaten var. Ağ/yetki hatalarından ayırt edilir.
 */
export class ProjectMonthConflictError extends Error {
  constructor() {
    super("Aynı marka için aynı ay planı zaten mevcut.");
    this.name = "ProjectMonthConflictError";
  }
}

export async function pushWorkspace(
  user: User,
  input: PersistedAppState,
  uploadCache: WorkspaceMediaUploadCache = new Map(),
  /** Kullanıcının silip önceki eşitlemede buluta yazılmış kayıtlar (yalnız bu kullanıcının satırları). */
  removed: { postIds: string[]; highlightIds: string[] } = { postIds: [], highlightIds: [] },
  /**
   * Verilirse yalnız bu kümelerdeki varlıklar yazılır (baseline'dan değişenler).
   * Verilmezse hepsi yazılır (ilk taşıma). Bayat bir cihazın başkasının
   * kayıtlarını ezmesini/diriltmesini önler.
   */
  only?: PushScope,
): Promise<PersistedAppState> {
  const db = getSupabaseBrowserClient(); if (!db) throw new Error("Supabase Auth yapılandırılmadı.");
  const state = await materializeMedia(input, user, uploadCache);
  const brands = state.brands ?? [];
  const inScope = (ids: ReadonlySet<string> | undefined, id: string) => !only || Boolean(ids?.has(id));
  const brandRows = brands.filter((brand) => inScope(only?.brandIds, brand.id)).map((brand) => ({ user_id: user.id, id: brand.id, name: brand.name, username: brand.username, display_name: brand.displayName ?? null, profile_image_path: stored(brand.profileImageUrl), bio: brand.bio ?? null, website: brand.website ?? null, phone: brand.phone ?? null, email: brand.email ?? null, category: brand.category ?? null, post_count: brand.postCount ?? null, followers_count: brand.followersCount ?? null, following_count: brand.followingCount ?? null, hashtag_groups: brand.hashtagGroups ?? [], default_mentions: brand.defaultMentions ?? [], default_ctas: brand.defaultCtas ?? [] }));
  if (brandRows.length) { const { error } = await db.from("workspace_brands").upsert(brandRows, { onConflict: "id" }); if (error) throw new Error(`workspace_brands yazılamadı: ${error.message}`); }
  const projects = state.projects ?? [];
  const projectRows = projects.filter((project) => inScope(only?.projectIds, project.id));
  if (projectRows.length) { const { error } = await db.from("workspace_projects").upsert(projectRows.map((p) => ({ user_id: user.id, id: p.id, brand_id: p.brandId ?? p.brand.id, name: p.name, month: p.month, year: p.year, created_at: p.createdAt, updated_at: p.updatedAt })), { onConflict: "id" }); if (error) { if (isProjectMonthConflict(error)) throw new ProjectMonthConflictError(); throw new Error(`workspace_projects yazılamadı: ${error.message}`); } }
  const postRows = projects.flatMap((project) => [...project.existingPosts, ...project.plannedPosts].filter((post) => inScope(only?.postIds, post.id)).map((post) => ({ user_id: user.id, id: post.id, brand_id: project.brandId ?? project.brand.id, project_id: project.id, source: post.source, image_path: stored(post.imageUrl), alt: post.alt ?? null, aspect_ratio: post.aspectRatio ?? null, post_type: post.postType ?? null, caption: post.caption ?? null, recency_index: post.source === "mevcut" ? post.recencyIndex : null, plan_order: post.source === "planlanan" ? post.planOrder : null, pinned: post.source === "mevcut" ? post.pinned : false, pinned_order: post.source === "mevcut" ? post.pinnedOrder ?? null : null, media_type: post.mediaType ?? null, video_path: stored(post.videoUrl), cover_path: stored(post.coverImageUrl), extra_image_paths: extraPathsForRow(post.extraImageUrls), external_url: post.externalUrl ?? null, grid_order: post.gridOrder ?? null })));
  if (postRows.length) {
    const { data, error } = await upsertPostRows(db, postRows);
    if (error) throw new Error(`workspace_posts yazılamadı: ${error.message}`);
    if ((data?.length ?? 0) !== postRows.length) {
      throw new Error(`workspace_posts yazımı doğrulanamadı: ${postRows.length} kayıt istendi, ${data?.length ?? 0} kayıt döndü.`);
    }
    console.info("[workspace] workspace_posts upsert tamamlandı", {
      count: data.length,
      projectIds: [...new Set(data.map((row) => String(row.project_id)))],
    });
  }
  const highlights = brands.flatMap((brand) => (brand.highlights ?? []).filter((highlight) => inScope(only?.highlightIds, highlight.id)).map((highlight) => ({ user_id: user.id, id: highlight.id, brand_id: brand.id, title: highlight.title, image_path: stored(highlight.imageUrl) })));
  if (highlights.length) { const { error } = await db.from("workspace_highlights").upsert(highlights, { onConflict: "id" }); if (error) throw new Error(`workspace_highlights yazılamadı: ${error.message}`); }
  const stories = buildStoryRows(user.id, projects).filter((row) => inScope(only?.storyIds, String(row.id)));
  if (stories.length) { const { error } = await db.from("workspace_stories").upsert(stories, { onConflict: "id" }); if (error) throw new Error(`workspace_stories yazılamadı: ${error.message}`); }
  // Silmeler yukarıdaki yazımlardan sonra uygulanır; böylece yazım başarısız olursa
  // hiçbir şey silinmez. Yalnız önceden eşitlenmiş kimlikler gelir (bkz. computeRemovedIds).
  if (removed.postIds.length) { const { error } = await db.from("workspace_posts").delete().eq("user_id", user.id).in("id", removed.postIds); if (error) throw new Error(`workspace_posts silinemedi: ${error.message}`); }
  if (removed.highlightIds.length) { const { error } = await db.from("workspace_highlights").delete().eq("user_id", user.id).in("id", removed.highlightIds); if (error) throw new Error(`workspace_highlights silinemedi: ${error.message}`); }
  const { error } = await db.from("workspace_prefs").upsert({ user_id: user.id, active_brand_id: state.activeBrandId || null, active_project_id: state.activeProjectId || null }); if (error) throw new Error(`workspace_prefs yazılamadı: ${error.message}`);
  return syncActiveProject(state);
}
