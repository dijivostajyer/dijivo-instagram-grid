"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  clearStoredImages,
  deleteStoredImage,
  isImageRef,
  loadImageAsObjectUrl,
  persistObjectUrl,
} from "../lib/image-store";
import {
  clearStoredVideos,
  deleteStoredVideo,
  isVideoRef,
  loadVideoAsObjectUrl,
  persistVideoObjectUrl,
} from "../lib/video-store";
import {
  cleanUpRemovedImages,
  revokeTrackedObjectUrls,
} from "../lib/image-lifecycle";
import {
  clearPersistedState,
  loadAppState,
  STORAGE_VERSION,
  toPersistableState,
  writePersistedState,
  type PersistedAppState,
  type GridProject,
  type StorageLike,
} from "../lib/storage";
import type { Brand, ExistingPost, Highlight, PlannedPost } from "../lib/types";
import {
  copyHighlightToBrandState,
  copyPostToProjectState,
  createBrandState,
  createProjectState,
  getDefaultAppState,
  selectBrandState,
  selectProjectState,
  removeBrandState,
  resolveProjectMonthConflicts,
  syncActiveProject,
  updateBrandState,
} from "../lib/brand-ops";
import type { NewBrandInput, PostCopyOptions } from "../lib/brand-ops";
import { duplicateMonthMessage } from "../lib/project-ops";
import { getSupabaseBrowserClient } from "../lib/supabase-browser";
import { ProjectMonthConflictError, pullWorkspace, pushWorkspace, reconcileWorkspaceState, type WorkspaceMediaUploadCache } from "../lib/workspace-store";
import {
  duplicateWorkspaceMedia,
  isWorkspaceMediaRef,
  resolveWorkspaceMedia,
  toWorkspaceMediaRef,
  uploadWorkspaceMedia,
  workspaceMediaPath,
} from "../lib/workspace-media-store";
import {
  addStoryToProject,
  createStoryId,
  isStoryMediaReferenced,
  removeStoryFromProject,
  replaceStoryMedia,
} from "../lib/story-ops";
import { withBasePath } from "../lib/base-path";
import { onMediaUploadRetryRequested } from "../lib/media-upload-state";
import {
  changedEntities,
  computeRemovedIds,
  fingerprintState,
  idsOfFingerprints,
  readBaseline,
  readSyncClean,
  shouldTrustRemote,
  workspaceSignature,
  writeBaseline,
  writeSyncClean,
  EMPTY_SYNCED_IDS,
  type SyncFingerprints,
} from "../lib/workspace-sync";
import {
  RESTORED_ELSEWHERE_MESSAGE,
  markRestoreNotice,
  readLocalEpoch,
  readRemoteRestoreEpoch,
  writeLocalEpoch,
} from "../lib/backup/restore-sync";

/**
 * §16/§2: tip tanımıları saf geçiş modülünde (brand-ops) yaşar;
 * burada yeniden dışa aktarılır böylece bileşenler hook'tan
 * ithal etmeye devam eder.
 */
export type { PostCopyOptions, NewBrandInput } from "../lib/brand-ops";
export { getDefaultAppState };

const WORKSPACE_REFRESH_INTERVAL_MS = 30_000;
/** İki uzak çekim arasındaki en kısa süre (odak/görünürlük olaylarının birleştirilmesi için). */
const MIN_REFRESH_GAP_MS = 10_000;

/** Kullanıcı bir metin alanında yazıyorsa uzak durum uygulanmaz (imleç/taslak korunur). */
function isEditingText(): boolean {
  const element = document.activeElement;
  if (!(element instanceof HTMLElement)) return false;
  return element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement || element.isContentEditable;
}

function getBrowserStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Kayıtlı metaveryi tarar; `idb:` görsel referanslarını object URL'e
 * çözer ve çözdüğü eşlemeyi `refByObjectUrl` haritasına yazar (geri
 * yazarken gerekir). Blob'u bulunamayan görsel düşer: uygulama bozuk
 * referansla çalışmaz.
 */
export async function hydrateState(
  state: PersistedAppState,
  refByObjectUrl: Map<string, string>,
  trackedObjectUrls: Set<string>,
): Promise<PersistedAppState> {
  // `idb:` görsel ve `idb-video:` video referanslarını tek haritada
  // çözer: aynı object URL iki farklı kalıcı katmana eşleyebilir.
  const resolve = async (value: string | undefined): Promise<string | undefined> => {
    if (value === undefined) return value;
    for (const [objectUrl, ref] of refByObjectUrl) {
      if (ref === value) return objectUrl;
    }
    if (isVideoRef(value)) {
      const objectUrl = await loadVideoAsObjectUrl(value);
      if (objectUrl === null) return undefined;
      refByObjectUrl.set(objectUrl, value);
      trackedObjectUrls.add(objectUrl);
      return objectUrl;
    }
    if (isWorkspaceMediaRef(value)) {
      try {
        const signedUrl = await resolveWorkspaceMedia(value);
        refByObjectUrl.set(signedUrl, value);
        return signedUrl;
      } catch {
        return undefined;
      }
    }
    if (!isImageRef(value)) return value;
    const objectUrl = await loadImageAsObjectUrl(value);
    if (objectUrl === null) return undefined;
    refByObjectUrl.set(objectUrl, value);
    trackedObjectUrls.add(objectUrl);
    return objectUrl;
  };

  const hydrateBrand = async (brand: Brand): Promise<Brand> => ({
    ...brand,
    profileImageUrl: await resolve(brand.profileImageUrl),
    highlights: await Promise.all((brand.highlights ?? []).map(async (highlight) => ({
      ...highlight,
      imageUrl: await resolve(highlight.imageUrl),
    }))),
  });
  const hydratedBrand = await hydrateBrand(state.brand);

  /**
   * Tek gönderinin görsel/video/kapak referanslarını çözer.
   * Görseli çözülemeyen gönderi `null` döner (listeden düşer);
   * video/kapak referansı çözülemeyen reel ise ilgili alanları
   * temizler — geçersiz `idb:`/`idb-video:` URL'leriyle çalışılmaz
   * ve eski reel kayıtları video olmadan açılabilir (§4/§5).
   */
  const hydratePost = async <T extends ExistingPost | PlannedPost>(
    post: T,
  ): Promise<T | null> => {
    const imageUrl = await resolve(post.imageUrl);
    if (imageUrl === undefined) return null;
    const videoUrl = await resolve(post.videoUrl);
    const coverImageUrl = await resolve(post.coverImageUrl);
    const hydrated = { ...post, imageUrl } as T;
    const media = hydrated as ExistingPost;
    if (videoUrl !== undefined) media.videoUrl = videoUrl;
    else if (post.videoUrl !== undefined) delete media.videoUrl;
    if (coverImageUrl !== undefined) media.coverImageUrl = coverImageUrl;
    else if (post.coverImageUrl !== undefined) delete media.coverImageUrl;
    if (post.extraImageUrls !== undefined) {
      const extras = (await Promise.all(post.extraImageUrls.map((url) => resolve(url)))).filter(
        (url): url is string => url !== undefined,
      );
      if (extras.length > 0) media.extraImageUrls = extras;
      else delete media.extraImageUrls;
    }
    return hydrated;
  };

  const existingPosts: ExistingPost[] = [];
  for (const post of state.existingPosts) {
    const hydrated = await hydratePost(post);
    if (hydrated !== null) existingPosts.push(hydrated);
  }

  const plannedPosts: PlannedPost[] = [];
  for (const post of state.plannedPosts) {
    const hydrated = await hydratePost(post);
    if (hydrated !== null) plannedPosts.push(hydrated);
  }

  const projects = await Promise.all((state.projects ?? []).map(async (project) => ({
    ...project,
    brand: await hydrateBrand(project.brand),
    existingPosts: (await Promise.all(project.existingPosts.map((post) => hydratePost(post)))).filter(
      (post): post is ExistingPost => post !== null,
    ),
    plannedPosts: (await Promise.all(project.plannedPosts.map((post) => hydratePost(post)))).filter(
      (post): post is PlannedPost => post !== null,
    ),
    stories: await Promise.all((project.stories ?? []).map(async (story) => ({
      ...story,
      mediaUrl: (await resolve(story.mediaUrl)) ?? story.mediaUrl,
    }))),
  })));
  const hydrated = {
    version: STORAGE_VERSION,
    brand: hydratedBrand,
    existingPosts,
    plannedPosts,
    projects,
    activeProjectId: state.activeProjectId,
    brands: await Promise.all((state.brands ?? []).map(hydrateBrand)),
    activeBrandId: state.activeBrandId,
  };
  return syncActiveProject(hydrated);
}

export interface PersistedGrid {
  brand: Brand;
  existingPosts: ExistingPost[];
  plannedPosts: PlannedPost[];
  /** Açılışta kayıtlı veri yüklenene kadar `false`. */
  ready: boolean;
  /** Uzak workspace yazımı başarısız olursa kullanıcıya gösterilecek hata. */
  syncError: string | null;
  /** Bekleyen bulut yazımı kalmadığında artan sayaç (takvim gibi buluta bağımlı okumaları yeniden denemek için). */
  syncSettledTick: number;
  /** Şu an kuyrukta/yolda bulut yazımı var mı? */
  isCloudSyncPending: () => boolean;
  /** Marka kayıt defteri (tüm markalar). */
  brands: Brand[];
  /** Aktif marka kimliği; boşsa henüz marka yoktur (onboarding). */
  activeBrandId: string;
  /** Marka oluşturur, aktif yapar ve ilk aylık projeyi açar. */
  createBrand: (input: NewBrandInput) => Brand | null;
  /** Aktif markayı değiştirir; o markanın en son projesi seçilir. */
  selectBrand: (id: string) => void;
  setBrand: (next: Brand) => void;
  /** İstenen markanın profilini günceller; aktif bağlam değişmez (§8/§11). */
  updateBrand: (id: string, next: Brand) => void;
  setExistingPosts: (next: ExistingPost[] | ((prev: ExistingPost[]) => ExistingPost[])) => void;
  setPlannedPosts: (next: PlannedPost[] | ((prev: PlannedPost[]) => PlannedPost[])) => void;
  /** Object URL'i IndexedDB'ye kalıcılaştırır (yükleme akışlarında çağrılır). */
  persistUpload: (objectUrl: string) => Promise<void>;
  /**
   * Video object URL'ini ayrı IndexedDB katmanına kalıcılaştırır;
   * metaveride `idb-video:<id>` referansı üretir (Phase 2, §9).
   */
  persistVideoUpload: (objectUrl: string) => Promise<void>;
  /** Kalıcı veriyi siler ve temiz workspace'a (onboarding) döner. */
  resetToDefaults: () => Promise<void>;
  deleteBrand: (id: string) => Promise<void>;
  /**
   * Aktif aylık plana Story ekler. Medya önce workspace-media'ya yüklenir;
   * blob URL kalıcı veri olarak saklanmaz.
   */
  addStory: (input: { url: string; mediaType: "image" | "video" }) => Promise<void>;
  /** Sadece seçilen Story kaydını ve ona ait workspace medyasını siler (ay bazlı). */
  deleteStory: (storyId: string) => Promise<void>;
  /** Aktif markaya ait projeler (sıkı marka izolasyonu, §5). */
  projects: GridProject[];
  /** Tüm markaların projeleri (çapraz proje/marka kopyalama picker'ı için). */
  allProjects: GridProject[];
  /**
   * Gönderiyi başka bir aylık plana (aynı veya başka marka)
   * kopyalar; yeni kimlik verir, kaynağı değiştirmez (§16).
   */
  copyPostToProject: (postId: string, targetProjectId: string, options: PostCopyOptions) => string | null;
  /** Öne çıkanı başka bir markaya kopyalar; yeni kimlik verir (§17). */
  copyHighlightToBrand: (highlightId: string, targetBrandId: string) => string | null;
  activeProjectId: string;
  selectProject: (id: string) => void;
  createProject: (name: string, month: number, year: number, copyPrevious: boolean) => string | null;
  /**
   * Sunucuda geri yükleme tamamlandıktan sonra çağrılır: otomatik kaydı
   * durdurur, bekleyen yazımı bitirir, yerel önbelleği (localStorage +
   * IndexedDB) temizler ve yeni epoch'u yazar. Ardından sayfa yeniden
   * yüklenir ve veri buluttan hydrate edilir.
   */
  prepareForRemoteReload: (epoch: string) => Promise<void>;
}

/**
 * Kalıcı grid durumu (çoklu marka workspace).
 *
 * Tüm saf durum geçişleri `lib/brand-ops.ts` içinde test edilebilir
 * biçimde yaşar; bu hook yalnızca React durumunu/yan etkileri
 * (kalıcılık, görsel yaşam döngüsü) bağlar.
 *
 * - Metaveri → localStorage (sürüm damgalı, doğrulanmış JSON).
 * - Yüklenen görseller → IndexedDB Blob'ları; state içinde object URL olarak
 *   görünür, yazılırken `idb:` referansına çevrilir (`toPersistableState`).
 * - Üst düzey `brand`/`existingPosts`/`plannedPosts`, aktif projenin
 *   aynısıdır (mirror); gerçek kaynak `projects[]` içindeki projelerdir.
 * - Kalıcılık mantığı GridManager'dan ayrıdır; bileşen yalnızca state verir.
 */
export function usePersistedGrid(): PersistedGrid {
  const [state, setState] = useState<PersistedAppState>(getDefaultAppState);
  const [ready, setReady] = useState(false);
  const [uploadTick, setUploadTick] = useState(0);
  // Yükleme panelindeki "Tekrar dene": hatalı/iptal edilen medya için kayıt döngüsünü yeniden tetikler.
  useEffect(() => onMediaUploadRetryRequested(() => setUploadTick((tick) => tick + 1)), []);
  const [syncError, setSyncError] = useState<string | null>(null);
  // Her "bekleyen bulut yazımı kalmadı" anında artar (bkz. persist efektinin finally'si).
  const [syncSettledTick, setSyncSettledTick] = useState(0);

  const refByObjectUrl = useRef<Map<string, string>>(new Map());
  const trackedObjectUrls = useRef<Set<string>>(new Set());
  const stateRef = useRef<PersistedAppState>(state);
  const skipPersistRef = useRef(false);
  const workspaceUserRef = useRef<import("@supabase/supabase-js").User | null>(null);
  const syncChainRef = useRef<Promise<void>>(Promise.resolve());
  const syncSequenceRef = useRef(0);
  // Aynı blob/dış URL'in her autosave'de Storage'a yeniden yüklenmesini
  // önler (kaynak → workspace-media ref, oturum boyunca).
  const mediaUploadCacheRef = useRef<WorkspaceMediaUploadCache>(new Map());
  // Geri yükleme epoch'u: undefined → sunucu desteklemiyor/okunamadı (kontrol yok).
  const epochRef = useRef<string | null | undefined>(undefined);
  // Geri yükleme sonrası veya başka sekmede geri yükleme fark edilince: yazım yok.
  const syncPausedRef = useRef(false);
  // Bu cihazın buluttaki son bilinen durumu (varlık parmak izleri): yalnız bundan farklı
  // varlıklar buluta yazılır; bundan çıkan kimlikler buluttan silinir.
  const baselineRef = useRef<SyncFingerprints | null>(null);
  const lastRefreshAtRef = useRef(0);
  // Kuyrukta/yolda yazım sayısı ve son yazımın başarısı: bunlar yokken uzak veri
  // yerel durumun yerine güvenle alınabilir (başka cihazın değişikliği).
  const pendingPushesRef = useRef(0);
  const unsyncedRef = useRef(false);
  const refreshingRef = useRef(false);
  // Aynı ay planı çakışması bildirimi: sonraki başarılı eşitleme hata bandını silmesin.
  const planConflictNoticeRef = useRef<string | null>(null);

  stateRef.current = state;

  /** Kuyrukta veya yolda bulut yazımı var mı? (Başarısız olmuş eski yazım bekleyen sayılmaz.) */
  const isCloudSyncPending = useCallback(() => pendingPushesRef.current > 0, []);

  // Veritabanı aynı marka/ay/yıl için ikinci planı reddetti (eşzamanlı istek veya eski veri):
  // buluttaki gerçek liste yeniden okunur, hiç kaydedilememiş yerel plan sahte kayıt olarak
  // atılır ve kullanıcıya Türkçe açıklama gösterilir. Başka hiçbir veri atılmaz.
  const recoverProjectMonthConflict = useCallback(async () => {
    const user = workspaceUserRef.current;
    const fallback = "Aynı marka için aynı ay planı zaten mevcut; plan listesi yeniden yüklenemedi. Sayfayı yenileyip farklı bir ay seçin.";
    try {
      const remote = user ? await pullWorkspace(user) : null;
      if (!remote) {
        planConflictNoticeRef.current = fallback;
        setSyncError(fallback);
        return;
      }
      const hydratedRemote = await hydrateState(remote, refByObjectUrl.current, trackedObjectUrls.current);
      const { state: next, dropped } = resolveProjectMonthConflicts(stateRef.current, hydratedRemote);
      const message = dropped.length ? duplicateMonthMessage(dropped[0].month, dropped[0].year) : fallback;
      planConflictNoticeRef.current = message;
      setSyncError(message);
      if (dropped.length) {
        stateRef.current = next;
        setState(next);
      }
    } catch (error) {
      console.error("[workspace] Plan çakışması sonrası liste yeniden yüklenemedi.", error instanceof Error ? error.name : "UnknownError");
      planConflictNoticeRef.current = fallback;
      setSyncError(fallback);
    }
  }, []);

  // Medya URL'sini kanonik referansa indirger (imzalı URL → storage ref); yerel
  // blob URL'leri kendi değerinde kalır, böylece görsel değişimi de fark edilir.
  const canonicalMedia = useCallback(
    (url: string) => toWorkspaceMediaRef(url, refByObjectUrl.current) ?? url,
    [],
  );

  // Açılış: kayıtlı metaveri + görsel Blob'ları yüklenir.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const browserStorage = getBrowserStorage();
      const db = getSupabaseBrowserClient();
      const user = (await db?.auth.getUser())?.data.user ?? null;
      workspaceUserRef.current = user;
      let localPersisted = loadAppState(browserStorage, getDefaultAppState());
      if (user && db) {
        // Çalışma alanı başka yerde bir yedekten geri yüklendiyse yerel kopya
        // bayattır: buluta geri yazılmadan (reconcile edilmeden) atılır.
        const remote = await readRemoteRestoreEpoch(db);
        if (remote.supported) {
          if (remote.epoch && remote.epoch !== readLocalEpoch(browserStorage)) {
            clearPersistedState(browserStorage);
            await clearStoredImages().catch(() => undefined);
            await clearStoredVideos().catch(() => undefined);
            localPersisted = getDefaultAppState();
          }
          writeLocalEpoch(browserStorage, remote.epoch);
          epochRef.current = remote.epoch;
        }
      }
      // Local IDB refs must become Blob URLs before reconciliation so their
      // media can be streamed to Storage instead of being dropped as `idb:`.
      const local = await hydrateState(
        localPersisted,
        refByObjectUrl.current,
        trackedObjectUrls.current,
      );
      let stored = local;
      if (user) {
        const clean = readSyncClean(browserStorage, user.id);
        const storedBaseline = readBaseline(browserStorage, user.id);
        baselineRef.current = storedBaseline;
        unsyncedRef.current = clean === false;
        try {
          const remote = await pullWorkspace(user);
          if (remote && shouldTrustRemote(clean)) {
            // Yerel kopya son eşitlemeden beri değişmedi: uzak veri tek gerçek
            // kaynaktır. Eski yerel kopyayı birleştirip geri yazmak başka
            // cihazda silinen/değiştirilen kayıtları geri getiriyordu.
            stored = remote;
            baselineRef.current = fingerprintState(remote, canonicalMedia);
            writeBaseline(browserStorage, user.id, baselineRef.current);
          } else if (!remote && clean === true) {
            // Bulut boş ama bu cihaz en son temiz eşitlenmişti: çalışma alanı başka
            // bir cihazdan temizlendi. Eski yerel kopya buluta geri yazılmaz.
            clearPersistedState(browserStorage);
            await clearStoredImages().catch(() => undefined);
            await clearStoredVideos().catch(() => undefined);
            stored = getDefaultAppState();
            baselineRef.current = null;
            writeBaseline(browserStorage, user.id, null);
          } else {
            const reconciled = reconcileWorkspaceState(remote, local, { baseline: storedBaseline, canonical: canonicalMedia });
            // Do not treat a non-empty workspace as fully migrated. Entities are
            // upserted, so missing posts/highlights heal; with a remote copy only
            // what differs from it (local-only or locally edited) is written.
            if ((reconciled.brands?.length ?? 0) > 0) {
              const scope = remote
                ? changedEntities(fingerprintState(reconciled, canonicalMedia), fingerprintState(remote, canonicalMedia))
                : undefined;
              stored = await pushWorkspace(user, reconciled, mediaUploadCacheRef.current, EMPTY_SYNCED_IDS, scope);
              baselineRef.current = fingerprintState(stored, canonicalMedia);
              writeBaseline(browserStorage, user.id, baselineRef.current);
              writeSyncClean(browserStorage, user.id, true);
              unsyncedRef.current = false;
            }
          }
        } catch (error) {
          console.warn("[workspace] Uzak workspace yüklenemedi; yerel kopya kullanılacak.", error);
        }
      }
      const hydrated = await hydrateState(
        stored,
        refByObjectUrl.current,
        trackedObjectUrls.current,
      );
      if (cancelled) return;
      stateRef.current = hydrated;
      setState(hydrated);
      setReady(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Kalıcı Blob'lar saklanmaya devam eder; component kapanırken yalnızca bu
  // oturuma ait object URL'ler serbest bırakılır.
  useEffect(() => {
    return () => {
      revokeTrackedObjectUrls({
        refByObjectUrl: refByObjectUrl.current,
        trackedObjectUrls: trackedObjectUrls.current,
      });
    };
  }, []);

  // Değişiklikleri ve tamamlanan yüklemeleri yaz.
  // `blob:` URL'ler yazılmaz (toPersistableState filtresi).
  useEffect(() => {
    if (!ready) return;
    if (skipPersistRef.current) {
      skipPersistRef.current = false;
      return;
    }
    if (syncPausedRef.current) return;
    const browserStorage = getBrowserStorage();
    // Aynı tarayıcıdaki başka bir sekme geri yükleme yaptıysa bu sekmenin
    // durumu bayattır; ortak localStorage'ın üzerine yazılmaz.
    if (epochRef.current !== undefined && readLocalEpoch(browserStorage) !== epochRef.current) {
      syncPausedRef.current = true;
      setSyncError(RESTORED_ELSEWHERE_MESSAGE);
      return;
    }
    writePersistedState(
      browserStorage,
      toPersistableState(stateRef.current, refByObjectUrl.current),
    );
    const user = workspaceUserRef.current;
    if (user) {
      // Send the live state, not its localStorage representation. The latter
      // intentionally contains `idb:` refs, which cannot be uploaded to
      // Supabase Storage and previously aborted the whole post upsert.
      // Writes are serialized. Without this, an older full-state request can
      // finish after a newer one and restore stale rows following an upload.
      const snapshot = stateRef.current;
      const sequence = ++syncSequenceRef.current;
      pendingPushesRef.current += 1;
      unsyncedRef.current = true;
      writeSyncClean(browserStorage, user.id, false);
      syncChainRef.current = syncChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (syncPausedRef.current) return;
          const db = getSupabaseBrowserClient();
          if (db && epochRef.current !== undefined) {
            // Başka cihazda geri yükleme yapıldıysa bayat durum buluta yazılmaz.
            const remote = await readRemoteRestoreEpoch(db);
            if (remote.supported && remote.epoch !== epochRef.current) {
              syncPausedRef.current = true;
              setSyncError(RESTORED_ELSEWHERE_MESSAGE);
              return;
            }
          }
          // Yalnız baseline'dan değişen varlıklar yazılır; baseline'da olup artık
          // olmayan gönderi/öne çıkanlar (bu cihazda silinenler) buluttan silinir.
          const currentFingerprints = fingerprintState(snapshot, canonicalMedia);
          const baseline = baselineRef.current;
          await pushWorkspace(
            user, snapshot, mediaUploadCacheRef.current,
            baseline ? computeRemovedIds(idsOfFingerprints(baseline), idsOfFingerprints(currentFingerprints)) : EMPTY_SYNCED_IDS,
            baseline ? changedEntities(currentFingerprints, baseline) : undefined,
          );
          baselineRef.current = currentFingerprints;
          writeBaseline(browserStorage, user.id, currentFingerprints);
          if (sequence === syncSequenceRef.current) {
            setSyncError(planConflictNoticeRef.current);
            unsyncedRef.current = false;
            writeSyncClean(browserStorage, user.id, true);
          }
        })
        .catch((error) => {
          if (error instanceof ProjectMonthConflictError) {
            console.warn("[workspace] Aynı marka/ay planı çakışması; bulut listesi yeniden yüklenecek.");
            void recoverProjectMonthConflict();
            return;
          }
          const detail = error instanceof Error ? error.message : "Bilinmeyen hata";
          console.error("[workspace] Uzak sync başarısız; yerel kopya korundu.", error);
          if (sequence === syncSequenceRef.current) {
            setSyncError(`Değişiklikler buluta kaydedilemedi: ${detail}`);
          }
        })
        .finally(() => {
          pendingPushesRef.current -= 1;
          // Kuyruktaki tüm yazımlar bitti (başarılı ya da başarısız): bulut verisine bağımlı
          // okumalar (ör. takvim yetkilendirmesi) yeniden denenebilir.
          if (pendingPushesRef.current === 0) setSyncSettledTick((tick) => tick + 1);
        });
    }
  }, [state, ready, uploadTick, canonicalMedia, recoverProjectMonthConflict]);

  // Başka cihazda yapılan değişiklikleri görmek için: sekme tekrar görünür/odaklı
  // olunca ve düzenli aralıkla uzak veri çekilir. Yalnız yerelde bekleyen/başarısız
  // yazım yokken ve kullanıcı bir alana yazmıyorken uygulanır; böylece yerel
  // düzenleme ezilmez ve imleç kaymaz.
  useEffect(() => {
    if (!ready) return;
    const refresh = async () => {
      const user = workspaceUserRef.current;
      if (!user || refreshingRef.current || syncPausedRef.current) return;
      if (document.visibilityState === "hidden") return;
      const canApply = (startedWith: PersistedAppState) =>
        stateRef.current === startedWith &&
        pendingPushesRef.current === 0 &&
        !unsyncedRef.current &&
        !syncPausedRef.current &&
        !isEditingText();
      const startedWith = stateRef.current;
      if (!canApply(startedWith)) return;
      // Odak + görünürlük olayları art arda gelir; sık çekim yapılmaz.
      if (Date.now() - lastRefreshAtRef.current < MIN_REFRESH_GAP_MS) return;
      lastRefreshAtRef.current = Date.now();
      refreshingRef.current = true;
      try {
        const remote = await pullWorkspace(user);
        if (!remote || !canApply(startedWith)) return;
        const hydrated = await hydrateState(remote, refByObjectUrl.current, trackedObjectUrls.current);
        if (!canApply(startedWith)) return;
        const canonical = (url: string) =>
          url.startsWith("blob:") || url.startsWith("idb") ? "@local" : toWorkspaceMediaRef(url, refByObjectUrl.current) ?? url;
        if (workspaceSignature(hydrated, canonical) === workspaceSignature(startedWith, canonical)) {
          // İçerik bulutla aynı: baseline'ı bu duruma eşitle.
          baselineRef.current = fingerprintState(startedWith, canonicalMedia);
          writeBaseline(getBrowserStorage(), user.id, baselineRef.current);
          return;
        }
        // Aktif marka/proje seçimi cihaza özgü görünümdür; uzak veride hâlâ varsa korunur.
        const brandId = hydrated.brands?.some((item) => item.id === startedWith.activeBrandId) ? startedWith.activeBrandId : hydrated.activeBrandId;
        const projectId = hydrated.projects?.some((item) => item.id === startedWith.activeProjectId) ? startedWith.activeProjectId : hydrated.activeProjectId;
        const next = syncActiveProject({
          ...hydrated,
          activeBrandId: brandId,
          activeProjectId: projectId,
          brand: hydrated.brands?.find((item) => item.id === brandId) ?? hydrated.brand,
        });
        baselineRef.current = fingerprintState(next, canonicalMedia);
        writeBaseline(getBrowserStorage(), user.id, baselineRef.current);
        skipPersistRef.current = true;
        writePersistedState(getBrowserStorage(), toPersistableState(next, refByObjectUrl.current));
        stateRef.current = next;
        setState(next);
      } catch (error) {
        console.warn("[workspace] Uzak değişiklikler çekilemedi.", error);
      } finally {
        refreshingRef.current = false;
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const onFocus = () => { void refresh(); };
    // Bağlantı geri gelince yazılamayan değişiklikler kullanıcı eylemi beklemeden yeniden denenir.
    const onOnline = () => {
      if (unsyncedRef.current && pendingPushesRef.current === 0 && !syncPausedRef.current) setUploadTick((tick) => tick + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onOnline);
    const interval = window.setInterval(() => { void refresh(); }, WORKSPACE_REFRESH_INTERVAL_MS);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      window.clearInterval(interval);
    };
  }, [ready, canonicalMedia]);

  const commit = useCallback((next: PersistedAppState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const persistUpload = useCallback(async (objectUrl: string) => {
    if (!objectUrl.startsWith("blob:")) return;
    trackedObjectUrls.current.add(objectUrl);
    try {
      const ref = await persistObjectUrl(objectUrl);
      // Görsel kalıcılaştırılırken state'ten çıktıysa yeni Blob'u da bırak.
      if (!trackedObjectUrls.current.has(objectUrl)) {
        await deleteStoredImage(ref);
        return;
      }
      refByObjectUrl.current.set(objectUrl, ref);
    } catch (error) {
      // IndexedDB yoksa/kötüyse görsel yalnızca bu oturumda kalır;
      // kalıcı metaveriye `blob:` asla yazılmaz.
      console.warn("[persistence] Görsel kalıcılaştırılamadı:", error);
    } finally {
      // Harita güncellendikten sonra persist efekti yeniden çalışsın.
      setUploadTick((tick) => tick + 1);
    }
  }, []);

  // Phase 2 (§9): reel videoları görsellerden AYRı IndexedDB
  // katmanına (video-store) yazılır; yaşam döngüsü image
  // lifecycle sisteminden bağımsızdır.
  const persistVideoUpload = useCallback(async (objectUrl: string) => {
    if (!objectUrl.startsWith("blob:")) return;
    trackedObjectUrls.current.add(objectUrl);
    try {
      const ref = await persistVideoObjectUrl(objectUrl);
      if (!trackedObjectUrls.current.has(objectUrl)) {
        await deleteStoredVideo(ref);
        return;
      }
      refByObjectUrl.current.set(objectUrl, ref);
    } catch (error) {
      // Video kalıcılaştırılamazsa yalnızca oturumda kalır;
      // kalıcı metaveriye `blob:` asla yazılmaz.
      console.warn("[persistence] Video kalıcılaştırılamadı:", error);
    } finally {
      setUploadTick((tick) => tick + 1);
    }
  }, []);

  const updateBrand = useCallback(
    (id: string, next: Brand) => {
      const imageUrls = [next.profileImageUrl, ...(next.highlights ?? []).map((highlight) => highlight.imageUrl)];
      for (const url of imageUrls) {
        if (url?.startsWith("blob:") && !refByObjectUrl.current.has(url)) {
          void persistUpload(url);
        }
      }
      const previousState = stateRef.current;
      // §7/§8/§11: marka düzenlemesi kayıt defterindeki ilgili
      // marka girişini günceller; aktif bağlam yalnızca aktif
      // marka düzenlenirse etkilenir.
      const nextState = updateBrandState(previousState, id, next);
      void cleanUpRemovedImages({
        previousState,
        nextState,
        refByObjectUrl: refByObjectUrl.current,
        trackedObjectUrls: trackedObjectUrls.current,
      });
      commit(nextState);
    },
    [commit, persistUpload],
  );

  const setBrand = useCallback(
    (next: Brand) => {
      updateBrand(stateRef.current.activeBrandId ?? "", next);
    },
    [updateBrand],
  );

  const createBrand = useCallback(
    (input: NewBrandInput): Brand | null => {
      const result = createBrandState(stateRef.current, input);
      if (!result) return null;
      // Onboarding'de yüklenen profil görseli kalıcılaştırılır.
      const profileImageUrl = result.brand.profileImageUrl;
      if (
        profileImageUrl?.startsWith("blob:") &&
        !refByObjectUrl.current.has(profileImageUrl)
      ) {
        void persistUpload(profileImageUrl);
      }
      commit(result.state);
      return result.brand;
    },
    [commit, persistUpload],
  );

  const selectBrand = useCallback(
    (id: string) => {
      const next = selectBrandState(stateRef.current, id);
      if (!next) return;
      commit(next);
    },
    [commit],
  );

  const setExistingPosts = useCallback(
    (next: ExistingPost[] | ((prev: ExistingPost[]) => ExistingPost[])) => {
      const previousState = stateRef.current;
      const nextState = syncActiveProject({
        ...previousState,
        existingPosts:
          typeof next === "function" ? next(previousState.existingPosts) : next,
      });
      void cleanUpRemovedImages({
        previousState,
        nextState,
        refByObjectUrl: refByObjectUrl.current,
        trackedObjectUrls: trackedObjectUrls.current,
      });
      commit(nextState);
    },
    [commit],
  );

  const setPlannedPosts = useCallback(
    (next: PlannedPost[] | ((prev: PlannedPost[]) => PlannedPost[])) => {
      const previousState = stateRef.current;
      const nextState = syncActiveProject({
        ...previousState,
        plannedPosts:
          typeof next === "function" ? next(previousState.plannedPosts) : next,
      });
      void cleanUpRemovedImages({
        previousState,
        nextState,
        refByObjectUrl: refByObjectUrl.current,
        trackedObjectUrls: trackedObjectUrls.current,
      });
      commit(nextState);
    },
    [commit],
  );

  const resetToDefaults = useCallback(async () => {
    // Sunucu-side temizliği çağır
    const db = getSupabaseBrowserClient();
    const { data: { session } } = await db?.auth.getSession() ?? { data: { session: null } };
    if (session) {
      try {
        const response = await fetch(withBasePath("/api/workspace/clear-all"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${session.access_token}`,
          },
        });
        if (!response.ok) {
          const error = await response.json().catch(() => ({ error: "Sunucu temizleme başarısız" }));
          console.error("[resetToDefaults] Sunucu temizleme hatası:", error);
          throw new Error(error.error || "Sunucu temizleme başarısız");
        }
      } catch (error) {
        console.error("[resetToDefaults] Sunucu temizleme başarısız:", error);
        throw error;
      }
    }

    // Yerel temizleme (sunucu medyası silindi; önbellekteki ref'ler artık geçersiz)
    mediaUploadCacheRef.current.clear();
    clearPersistedState(getBrowserStorage());
    await clearStoredImages();
    await clearStoredVideos();
    revokeTrackedObjectUrls({
      refByObjectUrl: refByObjectUrl.current,
      trackedObjectUrls: trackedObjectUrls.current,
    });
    // Sıfırlama sonrası persist efekti varsayılanları geri yazmasın:
    // depo, ilk açılışta olduğu gibi temiz kalmalı (onboarding).
    skipPersistRef.current = true;
    commit(getDefaultAppState());
  }, [commit]);

  const deleteBrand = useCallback(async (id: string) => {
    const session = (await getSupabaseBrowserClient()?.auth.getSession())?.data.session;
    if (!session) throw new Error("Markayı silmek için giriş yapın.");
    const response = await fetch(withBasePath(`/api/workspace/brands/${encodeURIComponent(id)}`), {
      method: "DELETE",
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || "Marka silinemedi.");
    }
    const next = removeBrandState(stateRef.current, id);
    skipPersistRef.current = true;
    clearPersistedState(getBrowserStorage());
    commit(next);
  }, [commit]);

  const storyMediaRef = useCallback(
    (value: string) => toWorkspaceMediaRef(value, refByObjectUrl.current),
    [],
  );

  const addStory = useCallback(async (input: { url: string; mediaType: "image" | "video" }) => {
    // Story eklendiği anki aya aittir; yükleme sürerken ay değişse bile
    // hedef proje sabit kalır.
    const project = (stateRef.current.projects ?? []).find((item) => item.id === stateRef.current.activeProjectId);
    try {
      if (!project) throw new Error("Story eklemek için önce bir aylık plan seçin.");
      const brandId = project.brandId ?? project.brand.id;
      const ref = await uploadWorkspaceMedia(input.url, `${brandId}/story`);
      const signedUrl = await resolveWorkspaceMedia(ref);
      refByObjectUrl.current.set(signedUrl, ref);
      const next = addStoryToProject(stateRef.current, project.id, {
        id: createStoryId(),
        mediaType: input.mediaType,
        mediaUrl: signedUrl,
        createdAt: new Date().toISOString(),
      });
      if (!next) throw new Error("Story eklenecek aylık plan bulunamadı.");
      commit(next);
    } finally {
      if (input.url.startsWith("blob:")) URL.revokeObjectURL(input.url);
    }
  }, [commit]);

  const deleteStory = useCallback(async (storyId: string) => {
    const currentProject = (stateRef.current.projects ?? []).find((project) => project.id === stateRef.current.activeProjectId);
    const story = currentProject?.stories?.find((item) => item.id === storyId);
    if (!currentProject || !story) throw new Error("Story bulunamadı.");
    const db = getSupabaseBrowserClient();
    const { data: userData } = await db?.auth.getUser() ?? { data: { user: null } };
    if (!db || !userData.user) throw new Error("Story silmek için giriş yapın.");
    const { error } = await db.from("workspace_stories").delete().eq("id", storyId).eq("user_id", userData.user.id).eq("project_id", currentProject.id);
    if (error) throw new Error(`Story silinemedi: ${error.message}`);
    const next = removeStoryFromProject(stateRef.current, currentProject.id, storyId);
    if (!next) return;
    commit(next);
    // Storage nesnesi yalnız başka hiçbir Story (başka aylar dahil)
    // kullanmıyorsa silinir; eski paylaşılan path'li kopyalar korunur.
    const mediaRef = storyMediaRef(story.mediaUrl);
    if (mediaRef && !isStoryMediaReferenced(next, mediaRef, storyMediaRef)) {
      const { error: mediaError } = await db.storage.from("workspace-media").remove([workspaceMediaPath(mediaRef)]);
      if (mediaError) console.warn("[workspace] Story medyası silinemedi; kayıt silindi.", mediaError);
    }
  }, [commit, storyMediaRef]);

  /**
   * "Önceki ayı kopyala" ile gelen Story'ler kaynakla aynı Storage
   * nesnesini gösterir. Her kopya için ayrı nesne oluşturulur; böylece
   * kaynak ayda Story silinmesi yeni ayın Story'sini bozmaz.
   */
  const detachCopiedStoryMedia = useCallback(async (projectId: string) => {
    const project = (stateRef.current.projects ?? []).find((item) => item.id === projectId);
    if (!project?.stories?.length) return;
    const brandId = project.brandId ?? project.brand.id;
    for (const story of project.stories) {
      if (!storyMediaRef(story.mediaUrl)) continue;
      try {
        const ref = await duplicateWorkspaceMedia(story.mediaUrl, `${brandId}/story`);
        const signedUrl = await resolveWorkspaceMedia(ref);
        refByObjectUrl.current.set(signedUrl, ref);
        const next = replaceStoryMedia(stateRef.current, projectId, story.id, signedUrl);
        if (next) commit(next);
      } catch (error) {
        // Paylaşılan path silme sırasında referans kontrolüyle korunur.
        console.warn("[workspace] Kopyalanan Story medyası ayrılamadı; ortak dosya korunuyor.", { storyId: story.id, error });
      }
    }
  }, [commit, storyMediaRef]);

  const selectProject = useCallback(
    (id: string) => {
      const next = selectProjectState(stateRef.current, id);
      if (!next) return;
      commit(next);
    },
    [commit],
  );

  const createProject = useCallback((name: string, month: number, year: number, copyPrevious: boolean): string | null => {
    const result = createProjectState(stateRef.current, name, month, year, copyPrevious);
    if ("error" in result) return result.error;
    planConflictNoticeRef.current = null;
    commit(result.state);
    if (copyPrevious) void detachCopiedStoryMedia(result.projectId);
    return null;
  }, [commit, detachCopiedStoryMedia]);

  const copyPostToProject = useCallback(
    (postId: string, targetProjectId: string, options: PostCopyOptions): string | null => {
      const result = copyPostToProjectState(stateRef.current, postId, targetProjectId, options);
      if ("error" in result) return result.error;
      commit(result.state);
      return null;
    },
    [commit],
  );

  const copyHighlightToBrand = useCallback(
    (highlightId: string, targetBrandId: string): string | null => {
      const result = copyHighlightToBrandState(stateRef.current, highlightId, targetBrandId);
      if ("error" in result) return result.error;
      commit(result.state);
      return null;
    },
    [commit],
  );

  const prepareForRemoteReload = useCallback(async (epoch: string) => {
    syncPausedRef.current = true;
    await syncChainRef.current.catch(() => undefined);
    const browserStorage = getBrowserStorage();
    mediaUploadCacheRef.current.clear();
    clearPersistedState(browserStorage);
    await clearStoredImages().catch(() => undefined);
    await clearStoredVideos().catch(() => undefined);
    writeLocalEpoch(browserStorage, epoch);
    epochRef.current = epoch;
    markRestoreNotice();
  }, []);

  return {
    brand: state.brand,
    existingPosts: state.existingPosts,
    plannedPosts: state.plannedPosts,
    ready,
    syncError,
    syncSettledTick,
    isCloudSyncPending,
    brands: state.brands ?? [],
    activeBrandId: state.activeBrandId ?? "",
    createBrand,
    selectBrand,
    setBrand,
    updateBrand,
    setExistingPosts,
    setPlannedPosts,
    persistUpload,
    persistVideoUpload,
    resetToDefaults,
    deleteBrand,
    addStory,
    deleteStory,
    projects: (state.projects ?? []).filter(
      (project) =>
        !state.activeBrandId || !project.brandId || project.brandId === state.activeBrandId,
    ),
    allProjects: state.projects ?? [],
    copyPostToProject,
    copyHighlightToBrand,
    activeProjectId: state.activeProjectId ?? "",
    selectProject,
    createProject,
    prepareForRemoteReload,
  };
}
