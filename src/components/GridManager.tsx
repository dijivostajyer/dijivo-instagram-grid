"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { PhotoIcon, XMarkIcon } from "@heroicons/react/16/solid";

import AppSidebar, { type AppView } from "@/components/AppSidebar";
import AppTopbar from "@/components/AppTopbar";
import BackupCenter from "@/components/BackupCenter";
import BrandEditor from "@/components/BrandEditor";
import CalendarView from "@/components/calendar/CalendarView";
import BrandHub from "@/components/BrandHub";
import BrandProfilePage from "@/components/BrandProfilePage";
import BulkCopyDialog from "@/components/BulkCopyDialog";
import DashboardOverview from "@/components/DashboardOverview";
import ExistingPostList from "@/components/ExistingPostList";
import ExportWorkspace from "@/components/ExportWorkspace";
import FeedbackCenter, { type FeedbackTargetLink } from "@/components/FeedbackCenter";
import { createVideoPoster } from "@/lib/validators";
import { appendGalleryImages, removeGalleryImage } from "@/lib/carousel";
import { createHttpFeedbackCenterSource } from "@/lib/feedback-center-client";
import { createHttpBackupSource } from "@/lib/backup/client";
import { consumeRestoreNotice } from "@/lib/backup/restore-sync";
import { resolveFeedbackNavigation } from "@/lib/feedback-center";
import GridPreview from "@/components/GridPreview";
import MonthlyProjects from "@/components/MonthlyProjects";
import NewBrandModal from "@/components/NewBrandModal";
import Onboarding from "@/components/Onboarding";
import PlannedPostSorter from "@/components/PlannedPostSorter";
import PlannedUpload from "@/components/PlannedUpload";
import PostModal from "@/components/PostModal";
import SettingsPage from "@/components/SettingsPage";
import SortableGrid from "@/components/SortableGrid";
import StoryManager from "@/components/StoryManager";
import ShareWorkspace from "@/components/ShareWorkspace";
import { useShareController } from "@/components/SharePanel";
import {
  usePersistedGrid,
  type PostCopyOptions,
} from "@/hooks/use-persisted-grid";
import type {
  CalendarItem,
} from "@/lib/calendar-types";
import { useCalendarStore } from "@/hooks/use-calendar-store";
import { useFeedbackNotifications } from "@/hooks/use-feedback-notifications";
import NotificationBell from "@/components/NotificationBell";
import { resolveCalendarLink } from "@/lib/calendar-link";
import { resolveLaunchTarget } from "@/lib/brand-ops";
import { computeGrid, GRID_COLUMNS } from "@/lib/grid";
import { gridCellMediaSrc } from "@/lib/grid-ratio";
import { reorderGridPosts, reorderPlannedInGrid } from "@/lib/grid-reorder";
import { monthLabel } from "@/lib/project-ops";
import UploadProgressPanel from "@/components/UploadProgressPanel";
import { type TypeFilter } from "@/lib/plan-stats";
import {
  addExistingPost,
  addPlannedPost,
  deleteExistingPost,
  deletePlannedPost,
  movePinnedPost,
  MAX_PINNED,
  pinPost,
  reorderPlannedPosts,
  reorderPinnedPosts,
  unpinPost,
} from "@/lib/post-ops";
import type { Brand, PostType } from "@/lib/types";

const PIN_LIMIT_MESSAGE = `En fazla ${MAX_PINNED} gönderi sabitlenebilir. Sabitlemek için önce pinned gönderilerden birinin sabitliğini kaldırın.`;

/**
 * Uygulama kabuğu: sidebar + topbar + görünüm yönlendirme (route yok, state var).
 *
 * Çoklu marka workspace'ı (Marka → Aylık Plan → Grid Planner):
 * tüm veri handler'larının (marka yönetimi, yükleme, pin, sıralama,
 * proje, çapraz kopya, sıfırlama, paylaşım) tek kaynağıdır; ekranlar
 * yalnızca sunumdan sorumludur. Durum `usePersistedGrid` ile kalıcıdır:
 * metaveri localStorage'da, görseller IndexedDB'de saklanır.
 * Saf durum geçişleri `lib/brand-ops.ts` içinde test edilir.
 */
export default function GridManager({ userEmail, onLogout }: { userEmail: string; onLogout: () => void }) {
  const {
    brand,
    existingPosts,
    plannedPosts,
    ready,
    syncError,
    syncSettledTick,
    isCloudSyncPending,
    brands,
    activeBrandId,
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
    projects,
    allProjects,
    activeProjectId,
    selectProject,
    createProject,
    copyPostToProject,
    copyHighlightToBrand,
    prepareForRemoteReload,
  } = usePersistedGrid();
  const [pinError, setPinError] = useState<string | null>(null);
  const [plannedError, setPlannedError] = useState<string | null>(null);
  const [mediaTab, setMediaTab] = useState<"existing" | "planned" | "stories">("existing");
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [view, setView] = useState<AppView>("overview");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [newBrandOpen, setNewBrandOpen] = useState(false);
  // §8: marka kartındaki "Profili Düzenle" hedefi;
  // düzenleme sırasında aktif bağlam değişmez (§11).
  const [editBrand, setEditBrand] = useState<Brand | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [bulkOpen, setBulkOpen] = useState(false);

  // §22/§28: takvim veri katmanı. Supabase yapılandırılmışsa
  // API katmanı, yoksa yerel depo kullanılır.
  const calendar = useCalendarStore({
    brandId: activeBrandId ?? "",
    projectId: activeProjectId,
    // Takvim API'si marka/planın bulutta kayıtlı olmasını ister; yeni kayıtlar eşitlenirken
    // oluşan geçici 404 eşitleme bitince yeniden denenir (bkz. use-calendar-store).
    isSyncPending: isCloudSyncPending,
    syncSettledTick,
  });

  const grid = useMemo(
    () => computeGrid(existingPosts, plannedPosts),
    [existingPosts, plannedPosts],
  );

  // Yönetim listeleri dizi sırasını değil, mantıksal sırayı yansıtmalı:
  // planlananlar planOrder'a, mevcutlar recencyIndex'e göre listelenir.
  const sortedPlanned = useMemo(
    () => [...plannedPosts].sort((a, b) => a.planOrder - b.planOrder),
    [plannedPosts],
  );
  const sortedExisting = useMemo(
    () => [...existingPosts].sort((a, b) => a.recencyIndex - b.recencyIndex),
    [existingPosts],
  );

  // Bildirim/hatırlatma tarafı bu proje innerCarol'dan kaldırıldı.
  async function handleExistingUpload(input: {
    url: string;
    alt: string;
    recency: "enYeni" | "enEski";
    postType: PostType;
    aspectRatio: "1:1" | "3:4" | "4:3" | "16:9";
    mediaType?: "image" | "video";
    videoUrl?: string;
    coverImageUrl?: string;
  }) {
    // Görsel önce IndexedDB'ye yazılır; state'e `blob:` URL girer, kalıcı
    // metaveriye `idb:` referansı girer. Reel videoları ayrı
    // video-store katmanına yazılır (§6: yaşam döngüleri ayrı).
    await persistUpload(input.url);
    if (input.coverImageUrl && input.coverImageUrl !== input.url) {
      await persistUpload(input.coverImageUrl);
    }
    if (input.videoUrl) {
      await persistVideoUpload(input.videoUrl);
    }
    // Çoklu görsel yüklemede her dosya en güncel state üzerine
    // uygulanmalı; kapanış (closure) state'i kullanılsa aynı
    // olay döngüsündeki sonraki yüklemeler öncekini ezerek
    // yalnızca son dosyeyi bırakır.
    setExistingPosts((prev) =>
      addExistingPost(prev, {
        imageUrl: input.url,
        alt: input.alt,
        recency: input.recency,
        postType: input.postType,
        aspectRatio: input.aspectRatio,
        mediaType: input.mediaType,
        videoUrl: input.videoUrl,
        coverImageUrl: input.coverImageUrl,
      }).posts,
    );
  }

  function handleDeleteExisting(id: string) {
    setExistingPosts((prev) => deleteExistingPost(prev, id));
    setSelectedPostId((current) => (current === id ? null : current));
  }

  function handleExistingPostTypeChange(id: string, postType: PostType) {
    setExistingPosts((posts) => posts.map((post) => post.id === id ? { ...post, postType } : post));
  }

  function handleTogglePin(id: string, pinned: boolean) {
    setPinError(null);
    if (pinned) {
      setExistingPosts((prev) => unpinPost(prev, id));
      return;
    }
    const pinnedCount = existingPosts.filter((p) => p.pinned).length;
    if (pinnedCount >= MAX_PINNED) {
      setPinError(PIN_LIMIT_MESSAGE);
      return;
    }
    const { posts, error } = pinPost(existingPosts, id);
    if (error) {
      setPinError(error);
      return;
    }
    setExistingPosts(posts);
  }

  function handleMovePinned(id: string, direction: -1 | 1) {
    setExistingPosts((prev) => movePinnedPost(prev, id, direction));
  }

  async function handlePlannedUpload(url: string, alt: string, postType: PostType, aspectRatio: "1:1" | "3:4" | "4:3" | "16:9", reel?: { videoUrl: string; coverImageUrl?: string }) {
    setPlannedError(null);
    // §6: görsel + kapak image-store, video video-store katmanına.
    await persistUpload(url);
    if (reel?.coverImageUrl && reel.coverImageUrl !== url) {
      await persistUpload(reel.coverImageUrl);
    }
    if (reel?.videoUrl) {
      await persistVideoUpload(reel.videoUrl);
    }
    setPlannedPosts((prev) => addPlannedPost(prev, {
      imageUrl: url,
      alt,
      postType,
      aspectRatio,
      mediaType: reel ? "video" : undefined,
      videoUrl: reel?.videoUrl,
      coverImageUrl: reel?.coverImageUrl,
    }).posts);
  }

  // §7: modaldan video değiştirme — yeni Blob önce video-store'a
  // kalıcılaştırılır, sonra gönderinin videoUrl'i güncellenir.
  async function handleChangePostVideo(url: string) {
    await persistVideoUpload(url);
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) =>
          post.id === selectedExisting.id ? { ...post, videoUrl: url, mediaType: "video" } : post,
        ),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) =>
          post.id === selectedPlanned.id ? { ...post, videoUrl: url, mediaType: "video" } : post,
        ),
      );
    }
  }

  // §7: modaldan kapak görseli değiştirme (image-store katmanı).
  async function handleChangePostCover(url: string) {
    await persistUpload(url);
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) =>
          post.id === selectedExisting.id ? { ...post, coverImageUrl: url } : post,
        ),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) =>
          post.id === selectedPlanned.id ? { ...post, coverImageUrl: url } : post,
        ),
      );
    }
  }

  // R2: videoyu kaldır. Gönderi mevcut görseliyle (kapak veya otomatik kare)
  // görselli Reel olarak kalır; kaldırılan video yaşam döngüsüyle temizlenir.
  async function handleRemovePostVideo() {
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) => (post.id === selectedExisting.id ? { ...post, videoUrl: undefined, mediaType: undefined } : post)),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) => (post.id === selectedPlanned.id ? { ...post, videoUrl: undefined, mediaType: undefined } : post)),
      );
    }
  }

  // R2: kapağı kaldır. Grid görseli videonun ilk karesinden (ayrı görsel)
  // üretilir; üretilemezse kapak korunur ve anlaşılır hata verilir.
  async function handleRemovePostCover() {
    const target = selectedExisting ?? selectedPlanned;
    if (!target?.videoUrl) throw new Error("Kapak kaldırılamadı: gönderide video yok.");
    const poster = await createVideoPoster(target.videoUrl);
    if (!poster) {
      throw new Error("Kapak kaldırılamadı: videodan otomatik görsel alınamadı. Kapağı değiştirmeyi deneyin.");
    }
    await persistUpload(poster.url);
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) => (post.id === selectedExisting.id ? { ...post, imageUrl: poster.url, coverImageUrl: undefined } : post)),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) => (post.id === selectedPlanned.id ? { ...post, imageUrl: poster.url, coverImageUrl: undefined } : post)),
      );
    }
  }

  function handlePlannedPostTypeChange(id: string, postType: PostType) {
    setPlannedPosts((posts) => posts.map((post) => post.id === id ? { ...post, postType } : post));
  }

  function handleDeletePlanned(id: string) {
    setPlannedPosts((prev) => deletePlannedPost(prev, id));
    setSelectedPostId((current) => (current === id ? null : current));
  }

  // Grid üzerinde sürükle-bırak: sabitlenmişler kendi aralarında,
  // sabitlenmemişler (planlanan + mevcut) tek ortak bölgede taşınır;
  // geçersiz taşımada state değişmez. Yalnız sıra alanları (pinnedOrder /
  // gridOrder ve tutarlılık için planOrder / recencyIndex) yeniden yazılır,
  // içeriğin kaynağı korunur.
  function handleReorderGrid(activeId: string, overId: string) {
    const next = reorderGridPosts(existingPosts, plannedPosts, activeId, overId);
    if (!next) return;
    if (next.existingPosts !== existingPosts) setExistingPosts(next.existingPosts);
    if (next.plannedPosts !== plannedPosts) setPlannedPosts(next.plannedPosts);
  }

  // Yan panel listesi: planlananlar gridde kapladıkları konumlara yeni
  // sırayla yerleşir (ortak grid sırası korunur, mevcutlar yerinde kalır).
  function handleReorderPlanned(orderedIds: string[]) {
    setPlannedError(null);
    const next = reorderPlannedInGrid(existingPosts, plannedPosts, orderedIds);
    if (!next) {
      setPlannedPosts((prev) => reorderPlannedPosts(prev, orderedIds));
      return;
    }
    if (next.existingPosts !== existingPosts) setExistingPosts(next.existingPosts);
    setPlannedPosts(next.plannedPosts);
  }

  const canPinMore = grid.pinnedCount < MAX_PINNED;
  const selectedExisting = existingPosts.find((post) => post.id === selectedPostId);
  const selectedPlanned = plannedPosts.find((post) => post.id === selectedPostId);
  const selectedPost = selectedExisting ?? selectedPlanned ?? null;

  const activeProject = projects.find((project) => project.id === activeProjectId);

  // §10: caption düzenlemesi seçili gönderinin kaynağına göre
  // mevcut/planlanan dizisine yazılır.
  function handleCaptionChange(caption: string) {
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) => (post.id === selectedExisting.id ? { ...post, caption } : post)),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) => (post.id === selectedPlanned.id ? { ...post, caption } : post)),
      );
    }
  }

  // §12: görsel değiştirme — yeni Blob önce IndexedDB'ye kalıcılaştırılır,
  // sonra gönderinin imageUrl'i güncellenir (eski görsel yaşam döngüsü
  // tarafından temizlenir).
  async function handleChangePostImage(url: string) {
    await persistUpload(url);
    if (selectedExisting) {
      setExistingPosts((posts) =>
        posts.map((post) =>
          post.id === selectedExisting.id ? { ...post, imageUrl: url } : post,
        ),
      );
    } else if (selectedPlanned) {
      setPlannedPosts((posts) =>
        posts.map((post) =>
          post.id === selectedPlanned.id ? { ...post, imageUrl: url } : post,
        ),
      );
    }
  }

  // Carousel: ek fotoğrafları kalıcılaştırıp gönderinin galerisine ekler.
  async function handleAddCarouselImages(urls: string[]) {
    const target = selectedExisting ?? selectedPlanned;
    if (!target || urls.length === 0) return;
    for (const url of urls) await persistUpload(url);
    const extras = appendGalleryImages(target, urls);
    const apply = <T extends { id: string }>(posts: T[]): T[] =>
      posts.map((post) => (post.id === target.id ? { ...post, extraImageUrls: extras } : post));
    if (selectedExisting) setExistingPosts((posts) => apply(posts));
    else setPlannedPosts((posts) => apply(posts));
  }

  // Carousel: galeriden fotoğraf çıkarır (ilk fotoğraf çıkarsa sıradaki ana görsel olur).
  async function handleRemoveCarouselImage(index: number) {
    const target = selectedExisting ?? selectedPlanned;
    if (!target) return;
    const next = removeGalleryImage(target, index);
    if (!next) return;
    const apply = <T extends { id: string }>(posts: T[]): T[] =>
      posts.map((post) => (post.id === target.id ? { ...post, imageUrl: next.imageUrl, extraImageUrls: next.extraImageUrls } : post));
    if (selectedExisting) setExistingPosts((posts) => apply(posts));
    else setPlannedPosts((posts) => apply(posts));
  }

  // §16: gönderiyi başka bir aylık plana (aynı veya başka marka) kopyalar.
  function handleCopyPost(targetProjectId: string, options: PostCopyOptions) {
    if (!selectedPost) return null;
    return copyPostToProject(selectedPost.id, targetProjectId, options);
  }

  // §18: medya panelindeki çoklu seçim ve toplu kopya.
  function handleToggleSelect(id: string) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleExitSelectionMode() {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }

  function handleBulkCopy(
    targetProjectId: string,
    options: PostCopyOptions,
  ): string {
    const liveIds = new Set(existingPosts.map((post) => post.id));
    const ids = sortedExisting
      .map((post) => post.id)
      .filter((id) => selectedIds.has(id) && liveIds.has(id));
    let copied = 0;
    const errors: string[] = [];
    for (const id of ids) {
      const error = copyPostToProject(id, targetProjectId, options);
      if (error) errors.push(error);
      else copied += 1;
    }
    setSelectedIds(new Set());
    setSelectionMode(false);
    if (errors.length > 0) {
      return `${copied} gönderi kopyalandı; ${errors.length} gönderi kopyalanamadı (${errors[0]}).`;
    }
    return `${copied} gönderi kopyalandı.`;
  }

  async function handleReset() {
    await resetToDefaults();
    setPinError(null);
    setPlannedError(null);
    setSelectedPostId(null);
  }

  // Export, UI'da görülen sırayı ve görseli aynen almalı: Reel'de kapak,
  // diğerlerinde ana görsel (editörle aynı helper).
  const imageUrls = useMemo(
    () => grid.cells.map((cell) => Promise.resolve(gridCellMediaSrc(cell.post))),
    [grid],
  );

  const exportOptions = {
    download: async (fileName: string, blob: Blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    },
    showError: (message: string) => console.error("[export]", message),
  };

  // Bağlantı durumu kabukta tutulur: Paylaşım ekranından çıkınca kaybolmaz.
  const shareController = useShareController(brand, grid, {
    stories: activeProject?.stories,
    brandId: activeBrandId || undefined,
    projectId: activeProjectId || undefined,
  });

  useEffect(() => {
    if (!sidebarOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sidebarOpen]);

  // §18: çoklu seçim yalnızca aktif projeye aittir; proje
  // değişince başka projenin post ID'leri anlamsız olur.
  useEffect(() => {
    setSelectedIds(new Set());
    setSelectionMode(false);
  }, [activeProjectId]);

  // §1/§15: açılışta 2+ marka varsa hiçbir dashboard'a
  // otomatik girilmez; önce Marka Seçimi gösterilir.
  // Karar her açılışta (F5 dahil) yalnızca bir kez
  // alınır; 0 marka → onboarding, 1 marka → dashboard.
  const launchDecidedRef = useRef(false);
  useEffect(() => {
    if (!ready || launchDecidedRef.current) return;
    launchDecidedRef.current = true;
    if (resolveLaunchTarget(brands.length) === "brand-selection") {
      setView("brands");
    }
  }, [ready, brands.length]);

  function navigate(next: AppView) {
    setView(next);
    setFeedbackFocus(null);
    setSidebarOpen(false);
  }

  function openProject(id: string) {
    selectProject(id);
    setSelectedPostId(null);
    // §2: "Planı Aç" artık İçerik Takvimi'ni açar.
    setView("calendar");
  }

  // §15: takvim kaydının bağlı Grid Planner içeriğini açar.
  // Post başka bir markadaysa veya silinmişse reddedilir (§23/§37).
  function handleOpenItemInPlanner(item: CalendarItem) {
    const resolution = resolveCalendarLink(
      allProjects,
      item.postId,
      activeBrandId ?? "",
    );
    if (resolution.status !== "ok") return;
    selectBrand(item.brandId);
    selectProject(resolution.link.project.id);
    setSelectedPostId(item.postId);
    setView("planner");
  }

  /** Takvim araç çubuğu "Grid Planner'da Aç": görünen aylık planı açar. */
  function handleOpenPlanner(projectId: string) {
    const target = projects.find((item) => item.id === projectId);
    if (!target) return;
    selectProject(projectId);
    setSelectedPostId(null);
    setView("planner");
  }

  const feedbackSource = useMemo(() => createHttpFeedbackCenterSource(), []);
  const backupSource = useMemo(() => createHttpBackupSource(), []);
  // Geri yükleme sonrası yeniden yüklenen sayfada tek seferlik bildirim.
  const [restoreNotice, setRestoreNotice] = useState(false);
  useEffect(() => {
    if (consumeRestoreNotice()) setRestoreNotice(true);
  }, []);

  /** Geri yükleme bitti: otomatik kaydı durdur, yerel önbelleği temizle, buluttan yeniden yükle. */
  async function handleRestored(epoch: string) {
    await prepareForRemoteReload(epoch);
    window.location.reload();
  }
  // Faz 5: okunmamış geri bildirim rozeti ve son bildirimler (60 sn yoklama,
  // sekme gizliyken durur). Kaynak share_feedback.read_at.
  const notifications = useFeedbackNotifications(feedbackSource, { enabled: ready && brands.length > 0 });
  const [feedbackFocus, setFeedbackFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [feedbackReloadKey, setFeedbackReloadKey] = useState(0);

  /** Bildirime tıklama: Geri Dönüşler açılır, yalnız o kayıt okundu olur. */
  function openNotification(id: string) {
    setFeedbackFocus({ id, nonce: Date.now() });
    setView("feedback");
    setSidebarOpen(false);
  }

  async function markAllNotificationsRead() {
    await notifications.markAllRead();
    setFeedbackReloadKey((key) => key + 1);
  }

  // Geri Dönüşler → "Projeye Git": ilgili markanın aylık planını Grid
  // Planner'da açar; Post/Reel hâlâ plandaysa modalı, Story için Story
  // sekmesini açar. Plan silinmişse hiçbir şey değişmez.
  function handleOpenFeedbackTarget(target: FeedbackTargetLink) {
    const navigation = resolveFeedbackNavigation(allProjects, target);
    if (!navigation) return;
    if (navigation.brandId) selectBrand(navigation.brandId);
    selectProject(navigation.projectId);
    setSelectedPostId(navigation.postId);
    if (navigation.openStories) setMediaTab("stories");
    setView("planner");
    setSidebarOpen(false);
  }

  // §4: "Markayı Aç" — aktif markayı seçer; hook aynı
  // zamanda o markanın en son güncellenmiş planını
  // seçer (başka markanın projesi asla seçilmez) ve
  // dashboard'a geçilir.
  function handleOpenBrand(id: string) {
    selectBrand(id);
    setSelectedPostId(null);
    setView("overview");
  }

  // §2/§22: kayıtlı veri yüklenene kadar bekleme; henüz marka yoksa
  // onboarding ekranı gösterilir (gerçek workspace başlayamaz).
  if (!ready) {
    return (
      <div className="grid min-h-screen place-items-center">
        <p className="text-sm text-neutral-500">Yükleniyor…</p>
      </div>
    );
  }
  if (brands.length === 0 || !activeBrandId) {
    return <Onboarding onCreate={createBrand} userEmail={userEmail} onLogout={onLogout} />;
  }

  return (
    <div className="min-h-screen bg-[#f5f6f8] text-neutral-900">
      <div className="lg:flex">
        <aside className="sticky top-0 hidden h-screen w-60 shrink-0 lg:block">
          <AppSidebar view={view} onNavigate={navigate} badges={{ feedback: notifications.count }} />
        </aside>

        <div className="min-w-0 flex-1">
      <AppTopbar
            view={view}
            brands={brands}
            activeBrandId={activeBrandId}
            onSelectBrand={(id) => {
              selectBrand(id);
              setSelectedPostId(null);
            }}
            onNewBrand={() => setNewBrandOpen(true)}
            projects={projects}
            activeProjectId={activeProjectId}
            onSelectProject={(id) => {
              selectProject(id);
              setSelectedPostId(null);
            }}
        onOpenSidebar={() => setSidebarOpen(true)}
        userEmail={userEmail}
        onLogout={onLogout}
        notifications={
          <NotificationBell
            count={notifications.count}
            items={notifications.items}
            loaded={notifications.loaded}
            error={notifications.error}
            brands={brands}
            projects={allProjects}
            onOpenItem={openNotification}
            onViewAll={() => navigate("feedback")}
            onMarkAllRead={markAllNotificationsRead}
          />
        }
          />

          <main className="px-4 py-6 sm:px-6 lg:py-8">
            {restoreNotice ? (
              <div role="status" className="mb-4 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
                <span className="min-w-0 flex-1">Geri yükleme tamamlandı.</span>
                <button type="button" onClick={() => setRestoreNotice(false)} aria-label="Bildirimi kapat" className="shrink-0 rounded p-0.5 hover:bg-black/5">
                  <XMarkIcon className="size-4" aria-hidden="true" />
                </button>
              </div>
            ) : null}
            <UploadProgressPanel />
            {syncError ? (
              <div role="alert" className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                {syncError}
              </div>
            ) : null}
            {view === "brands" ? (
              <BrandHub
                brands={brands}
                projects={allProjects}
                activeBrandId={activeBrandId}
                onOpenBrand={handleOpenBrand}
                onNewBrand={() => setNewBrandOpen(true)}
                onEditProfile={setEditBrand}
              />
            ) : null}

            {view === "overview" ? (
              <DashboardOverview
                brand={brand}
                result={grid}
                existingCount={existingPosts.length}
                plannedCount={plannedPosts.length}
                projects={projects}
                activeProjectId={activeProjectId}
                shareLink={shareController.link}
                brandItems={calendar.brandItems}
                onOpenProject={openProject}
                onNavigate={navigate}
              />
            ) : null}

            {view === "plans" ? (
              <MonthlyProjects
                projects={projects}
                brandId={activeBrandId ?? undefined}
                loading={!ready}
                activeProjectId={activeProjectId}
                shareLink={shareController.link}
                onOpen={openProject}
                onCreate={(name, month, year, copyPrevious) => {
                  const error = createProject(name, month, year, copyPrevious);
                  if (!error) {
                    setSelectedPostId(null);
                    setView("planner");
                  }
                  return error;
                }}
              />
            ) : null}

            {view === "calendar" ? (
              <CalendarView
                brandId={activeBrandId ?? ""}
                brandName={brand.name}
                activeProjectId={activeProjectId}
                projects={projects}
                allProjects={allProjects}
                brandItems={calendar.brandItems}
                loadState={calendar.loadState}
                storeReady={calendar.storeReady}
                saving={calendar.saving}
                onRefresh={calendar.refresh}
                onCreateItem={calendar.createItem}
                onUpdateItem={calendar.updateItem}
                onRemoveItem={calendar.removeItem}
                onOpenItemInPlanner={handleOpenItemInPlanner}
                onOpenPlanner={handleOpenPlanner}
                onNavigate={navigate}
              />
            ) : null}

            {view === "planner" ? (
              <>
              {/* Kompakt çalışma çubuğu: aktif proje ve gerçek sayılar */}
              <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-sm font-semibold text-neutral-900">
                    {activeProject?.name ?? "Aktif proje"}
                  </span>
                  {activeProject ? (
                    <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-600">
                      {monthLabel(activeProject.month, activeProject.year)}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="rounded-full bg-neutral-100 px-2 py-1 font-medium text-neutral-700">{grid.cells.length} içerik</span>
                  <span className="rounded-full bg-neutral-100 px-2 py-1 font-medium text-neutral-700">{existingPosts.length} mevcut</span>
                  <span className="rounded-full bg-neutral-100 px-2 py-1 font-medium text-neutral-700">{plannedPosts.length} planlanan</span>
                  <span className="rounded-full bg-sky-50 px-2 py-1 font-medium text-sky-800">{grid.pinnedCount}/3 pinned</span>
                </div>
              </div>
              <div className="grid gap-6 xl:grid-cols-[300px_minmax(0,1fr)]">
                {/* Sol panel: mevcut/planlanan içerik yönetimi */}
                <aside className="order-2 min-w-0 xl:order-none xl:border-r xl:border-slate-200 xl:pr-6">
                  <div className="mb-4 flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-neutral-900">İçerikler</h2>
                    <div className="flex items-center gap-2">
                      {mediaTab === "existing" ? (
                        <button
                          type="button"
                          onClick={() =>
                            selectionMode
                              ? handleExitSelectionMode()
                              : setSelectionMode(true)
                          }
                          aria-pressed={selectionMode}
                          className="inline-flex h-7 items-center rounded-full border border-slate-200 bg-white px-2.5 text-xs font-medium text-neutral-600 hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 aria-pressed:border-sky-700 aria-pressed:bg-sky-50 aria-pressed:text-sky-800"
                        >
                          Çoklu seçim
                        </button>
                      ) : null}
                      <PhotoIcon className="size-4 text-neutral-400" aria-hidden="true" />
                    </div>
                  </div>
                  <div role="tablist" className="mb-4 flex border-b border-slate-200 text-sm">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mediaTab === "existing"}
                      onClick={() => {
                        setMediaTab("existing");
                        handleExitSelectionMode();
                      }}
                      className={`-mb-px border-b-2 px-3 py-2 font-medium ${mediaTab === "existing" ? "border-sky-700 text-neutral-900" : "border-transparent text-neutral-500 hover:text-neutral-900"}`}
                    >
                      Mevcut <span className="text-neutral-400">{existingPosts.length}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mediaTab === "planned"}
                      onClick={() => {
                        setMediaTab("planned");
                        handleExitSelectionMode();
                      }}
                      className={`-mb-px border-b-2 px-3 py-2 font-medium ${mediaTab === "planned" ? "border-sky-700 text-neutral-900" : "border-transparent text-neutral-500 hover:text-neutral-900"}`}
                    >
                      Planlanan <span className="text-neutral-400">{plannedPosts.length}</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={mediaTab === "stories"}
                      onClick={() => {
                        setMediaTab("stories");
                        handleExitSelectionMode();
                      }}
                      className={`-mb-px border-b-2 px-3 py-2 font-medium ${mediaTab === "stories" ? "border-sky-700 text-neutral-900" : "border-transparent text-neutral-500 hover:text-neutral-900"}`}
                    >
                      Story <span className="text-neutral-400">{activeProject?.stories?.length ?? 0}</span>
                    </button>
                  </div>
                  {mediaTab === "existing" ? (
                    <div className="mb-4 flex flex-wrap gap-1.5" role="group" aria-label="İçerik türü filtresi">
                      {([["all", "Tümü"], ["post", "Post"], ["reel", "Reel"], ["carousel", "Carousel"]] as const).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          onClick={() => setTypeFilter(value)}
                          aria-pressed={typeFilter === value}
                          className={`h-7 rounded-full px-2.5 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 ${
                            typeFilter === value
                              ? "bg-neutral-900 text-white"
                              : "border border-slate-200 bg-white text-neutral-600 hover:bg-neutral-50"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {mediaTab === "existing" ? (
                    <>
                    <ExistingPostList
                      posts={sortedExisting}
                      typeFilter={typeFilter}
                      pinnedCount={grid.pinnedCount}
                      pinError={pinError}
                      onUpload={handleExistingUpload}
                      onDelete={handleDeleteExisting}
                      onTogglePin={handleTogglePin}
                      onMovePinned={handleMovePinned}
                      onPostTypeChange={handleExistingPostTypeChange}
                      onSelect={(id) => setSelectedPostId(id)}
                      selectionMode={selectionMode}
                      selectedIds={selectedIds}
                      onToggleSelect={handleToggleSelect}
                    />
                    {selectionMode ? (
                      <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3 py-2">
                        <span className="text-sm font-medium text-sky-900">
                          {selectedIds.size} gönderi seçildi
                        </span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedIds(new Set())}
                            className="h-7 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-neutral-600 hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
                          >
                            Temizle
                          </button>
                          <button
                            type="button"
                            disabled={selectedIds.size === 0}
                            onClick={() => setBulkOpen(true)}
                            className="h-7 rounded-lg bg-sky-700 px-2.5 text-xs font-medium text-white hover:bg-sky-800 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
                          >
                            Kopyala
                          </button>
                        </div>
                      </div>
                    ) : null}
                    </>
                  ) : mediaTab === "stories" ? (
                    <StoryManager
                      stories={activeProject?.stories}
                      projectLabel={activeProject ? monthLabel(activeProject.month, activeProject.year) : null}
                      onAdd={addStory}
                      onDelete={deleteStory}
                    />
                  ) : (
                    <section>
                      <PlannedUpload onUpload={handlePlannedUpload} />
                      {plannedError ? <p role="alert" className="mt-3 text-sm text-red-700">{plannedError}</p> : null}
                      {plannedPosts.length === 0 ? (
                        <div className="mt-4 rounded-xl border border-dashed border-slate-300 p-5 text-center text-sm text-neutral-500">
                          Henüz planlanan gönderi yok.<br />İlk görselinizi yükleyin.
                        </div>
                      ) : (
                        <div className="mt-4">
                          <p className="mb-3 text-sm text-neutral-500">
                            Tutamacı sürükleyerek yayın sırasını değiştirin.
                          </p>
                          <PlannedPostSorter
                            posts={sortedPlanned}
                            onReorder={handleReorderPlanned}
                            onDelete={handleDeletePlanned}
                            onPostTypeChange={handlePlannedPostTypeChange}
                            onSelect={(id) => setSelectedPostId(id)}
                          />
                        </div>
                      )}
                    </section>
                  )}
                </aside>

                {/* Orta alan: Instagram grid önizlemesi ekranın ana odağı */}
                <section className="order-1 min-w-0 xl:order-none">
                  <div className="mb-4 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold text-neutral-900">
                        Instagram önizlemesi
                      </h2>
                      <p className="mt-1 truncate text-sm text-neutral-500">
                        {activeProject ? `${activeProject.name} · planlanan içerikler yayın sırasına göre görünür.` : "Planlanan içerikler gridde yayın sırasına göre görünür."}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => navigate("profile")}
                        className="inline-flex h-8 items-center rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
                      >
                        Öne Çıkanları Düzenle
                      </button>
                      <span className="hidden rounded-full bg-sky-50 px-2.5 py-1 text-sm font-medium text-sky-800 sm:inline">
                        3 sütun
                      </span>
                    </div>
                  </div>
                  {canPinMore ? null : (
                    <p className="mb-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                      Sabitlenmiş gönderi limiti dolu. Yeni bir pin için önce birini kaldırın.
                    </p>
                  )}
                  <GridPreview
                    brand={brand}
                    result={grid}
                    selectedPostId={selectedPostId}
                    onSelectPost={setSelectedPostId}
                    stories={activeProject?.stories}
                    renderGrid={(args) => <SortableGrid {...args} onReorder={handleReorderGrid} />}
                  />
                  <p className="mt-3 text-sm text-neutral-500">
                    Görseller merkezden kırpılır: Post ve Reel 4:5 ({GRID_COLUMNS} sütun).
                  </p>
                </section>
              </div>
              </>
            ) : null}

            {view === "profile" ? (
              <BrandProfilePage
                brand={brand}
                onChange={setBrand}
                brands={brands}
                onCopyHighlight={copyHighlightToBrand}
                onDelete={async () => { await deleteBrand(activeBrandId); setView("brands"); }}
              />
            ) : null}

            {view === "feedback" ? (
              <FeedbackCenter
                source={feedbackSource}
                brands={brands}
                projects={allProjects}
                onOpenTarget={handleOpenFeedbackTarget}
                focus={feedbackFocus}
                onReadChange={notifications.applyRead}
                reloadKey={feedbackReloadKey}
              />
            ) : null}

            {view === "share" ? (
              <ShareWorkspace result={grid} controller={shareController} />
            ) : null}

            {view === "export" ? (
              <ExportWorkspace
                brand={brand}
                result={grid}
                imageUrls={imageUrls}
                options={exportOptions}
                projectLabel={
                  activeProject
                    ? `${activeProject.name} · ${activeProject.month}/${activeProject.year}`
                    : "—"
                }
              />
            ) : null}

            {view === "backups" ? (
              <BackupCenter source={backupSource} onRestored={handleRestored} />
            ) : null}

            {view === "settings" ? (
              <SettingsPage projectCount={projects.length} onReset={handleReset} />
            ) : null}
          </main>
        </div>
      </div>

      {/* §11/§12: seçili içeriğin düzenleme modalı (sağ panel yerine
          ortalanmış diyalog). Grid hücresi veya içerik listesi tıklamasıyla
          açılır. */}
      {selectedPost ? (
        <PostModal
          post={selectedPost}
          source={selectedExisting ? "mevcut" : "planlanan"}
          brand={brand}
          allProjects={allProjects}
          brands={brands}
          onPostTypeChange={(postType) => {
            if (selectedExisting) {
              handleExistingPostTypeChange(selectedExisting.id, postType);
            } else if (selectedPlanned) {
              handlePlannedPostTypeChange(selectedPlanned.id, postType);
            }
          }}
          onCaptionChange={handleCaptionChange}
          onTogglePin={
            selectedExisting
              ? () => handleTogglePin(selectedExisting.id, selectedExisting.pinned)
              : undefined
          }
          onMovePinned={
            selectedExisting?.pinned
              ? (direction) => handleMovePinned(selectedExisting.id, direction)
              : undefined
          }
          onDelete={
            selectedExisting
              ? () => handleDeleteExisting(selectedExisting.id)
              : selectedPlanned
                ? () => handleDeletePlanned(selectedPlanned.id)
                : undefined
          }
          onChangeImage={handleChangePostImage}
          onAddCarouselImages={handleAddCarouselImages}
          onRemoveCarouselImage={handleRemoveCarouselImage}
          onRemoveVideo={handleRemovePostVideo}
          onRemoveCover={handleRemovePostCover}
          onChangeVideo={handleChangePostVideo}
          onChangeCover={handleChangePostCover}
          onCopy={handleCopyPost}
          onClose={() => setSelectedPostId(null)}
        />
      ) : null}

      {/* §18: toplu gönderi kopyalama diyalogu */}
      {bulkOpen ? (
        <BulkCopyDialog
          count={selectedIds.size}
          allProjects={allProjects}
          brands={brands}
          onClose={() => setBulkOpen(false)}
          onSubmit={handleBulkCopy}
        />
      ) : null}

      {/* §3/§7: '+ Yeni Marka' diyalogu. Marka Seçim
          ekranından açıldıysa yeni marka otomatik
          aktif olur ve onun dashboard'una geçilir. */}
      {newBrandOpen ? (
        <NewBrandModal
          onClose={() => setNewBrandOpen(false)}
          onCreate={(input) => {
            const created = createBrand(input);
            if (created && view === "brands") {
              setSelectedPostId(null);
              setView("overview");
            }
            return created;
          }}
        />
      ) : null}

      {/* §8/§11: "Profili Düzenle" — ilgili markanın
          profilini, aktif bağlamı değiştirmeden düzenler.
          Değişiklikler anında kaydedilir (canlı brand). */}
      {editBrand ? (
        <div
          className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Profili düzenle"
        >
          <div
            className="fixed inset-0 bg-black/40"
            onClick={() => setEditBrand(null)}
            aria-hidden="true"
          />
          <div className="relative my-8 w-full max-w-3xl rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between gap-3 px-6 pt-6">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-neutral-900">
                  Profili düzenle
                </h2>
                <p className="mt-0.5 truncate text-sm text-neutral-500">
                  {editBrand.name} · @{editBrand.username}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditBrand(null)}
                aria-label="Kapat"
                className="grid size-9 shrink-0 place-items-center rounded-lg text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
              >
                <XMarkIcon className="size-5" aria-hidden="true" />
              </button>
            </div>
            <div className="max-h-[70vh] overflow-y-auto px-6 pb-6 pt-2">
              <BrandEditor
                brand={brands.find((item) => item.id === editBrand.id) ?? editBrand}
                onChange={(next) => updateBrand(editBrand.id, next)}
                brands={brands}
                onCopyHighlight={copyHighlightToBrand}
              />
            </div>
          </div>
        </div>
      ) : null}

      {sidebarOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Menü">
          <div
            className="absolute inset-0 bg-black/40"
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
          <div className="absolute inset-y-0 left-0 w-64 shadow-xl">
            <button
              type="button"
              aria-label="Menüyü kapat"
              autoFocus
              onClick={() => setSidebarOpen(false)}
              className="absolute right-2 top-3 z-10 grid size-8 place-items-center rounded-lg text-neutral-400 hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
            >
              <XMarkIcon className="size-4" aria-hidden="true" />
            </button>
            <AppSidebar view={view} onNavigate={navigate} badges={{ feedback: notifications.count }} userEmail={userEmail} onLogout={onLogout} />
          </div>
        </div>
      ) : null}
    </div>
  );
}
