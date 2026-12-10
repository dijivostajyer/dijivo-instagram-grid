import { deleteStoredImage, isImageRef } from "./image-store";
import { deleteStoredVideo, isVideoRef } from "./video-store";
import type { PersistedAppState } from "./storage";

type ObjectUrlRevoker = (objectUrl: string) => void;
type StoredImageDeleter = (ref: string) => Promise<void>;
type StoredVideoDeleter = (ref: string) => Promise<void>;

function imageUrls(state: PersistedAppState): string[] {
  const collect = (brand: PersistedAppState["brand"], existingPosts: PersistedAppState["existingPosts"], plannedPosts: PersistedAppState["plannedPosts"]): Array<string | undefined> => [
    brand.profileImageUrl,
    ...(brand.highlights ?? []).map((highlight) => highlight.imageUrl),
    // Reel kapağı ve videosu da state'ten çıkınca (değiştir/kaldır/sil)
    // geçici URL'leri serbest bırakılır ve IndexedDB Blob'ları temizlenir.
    ...existingPosts.flatMap((post) => [post.imageUrl, post.coverImageUrl, post.videoUrl, ...(post.extraImageUrls ?? [])]),
    ...plannedPosts.flatMap((post) => [post.imageUrl, post.coverImageUrl, post.videoUrl, ...(post.extraImageUrls ?? [])]),
  ];
  return [
    ...collect(state.brand, state.existingPosts, state.plannedPosts),
    ...(state.brands ?? []).flatMap((brand) => collect(brand, [], [])),
    ...(state.projects ?? []).flatMap((project) => collect(project.brand, project.existingPosts, project.plannedPosts)),
  ].filter((url): url is string => typeof url === "string");
}

/** State içinde hâlen ekranda kullanılan object URL'leri döndürür. */
export function activeObjectUrls(state: PersistedAppState): Set<string> {
  return new Set(imageUrls(state).filter((url) => url.startsWith("blob:")));
}

function activeImageRefs(
  state: PersistedAppState,
  refByObjectUrl: ReadonlyMap<string, string>,
): Set<string> {
  const refs = new Set<string>();
  for (const url of imageUrls(state)) {
    if (isImageRef(url) || isVideoRef(url)) refs.add(url);
    const ref = refByObjectUrl.get(url);
    if (ref !== undefined) refs.add(ref);
  }
  return refs;
}

/**
 * State'ten çıkan yüklemelerin geçici URL'lerini ve artık kullanılmayan
 * IndexedDB Blob'larını temizler. Her hata yakalanır; kullanıcı akışı sürer.
 */
export async function cleanUpRemovedImages({
  previousState,
  nextState,
  refByObjectUrl,
  trackedObjectUrls,
  revokeObjectUrl = URL.revokeObjectURL,
  deleteStoredImage: removeStoredImage = deleteStoredImage,
  deleteStoredVideo: removeStoredVideo = deleteStoredVideo,
}: {
  previousState: PersistedAppState;
  nextState: PersistedAppState;
  refByObjectUrl: Map<string, string>;
  trackedObjectUrls: Set<string>;
  revokeObjectUrl?: ObjectUrlRevoker;
  deleteStoredImage?: StoredImageDeleter;
  deleteStoredVideo?: StoredVideoDeleter;
}): Promise<void> {
  const nextObjectUrls = activeObjectUrls(nextState);
  const removedObjectUrls = [...activeObjectUrls(previousState)].filter(
    (objectUrl) => !nextObjectUrls.has(objectUrl),
  );
  const refsToDelete = new Set<string>();

  for (const objectUrl of removedObjectUrls) {
    const ref = refByObjectUrl.get(objectUrl);
    refByObjectUrl.delete(objectUrl);
    trackedObjectUrls.delete(objectUrl);
    if (ref !== undefined) refsToDelete.add(ref);
    try {
      revokeObjectUrl(objectUrl);
    } catch (error) {
      console.warn("[persistence] Object URL temizlenemedi:", error);
    }
  }

  const refsStillInUse = activeImageRefs(nextState, refByObjectUrl);
  for (const ref of refsToDelete) {
    if (refsStillInUse.has(ref)) continue;
    try {
      if (isVideoRef(ref)) await removeStoredVideo(ref);
      else await removeStoredImage(ref);
    } catch (error) {
      console.warn("[persistence] Kalıcı görsel silinemedi:", error);
    }
  }
}

/** Component kapanırken yalnızca geçici object URL'leri serbest bırakır. */
export function revokeTrackedObjectUrls({
  refByObjectUrl,
  trackedObjectUrls,
  revokeObjectUrl = URL.revokeObjectURL,
}: {
  refByObjectUrl: Map<string, string>;
  trackedObjectUrls: Set<string>;
  revokeObjectUrl?: ObjectUrlRevoker;
}): void {
  for (const objectUrl of trackedObjectUrls) {
    try {
      revokeObjectUrl(objectUrl);
    } catch (error) {
      console.warn("[persistence] Object URL temizlenemedi:", error);
    }
  }
  trackedObjectUrls.clear();
  refByObjectUrl.clear();
}
