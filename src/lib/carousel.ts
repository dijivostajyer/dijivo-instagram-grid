import type { Post } from "./types";

/** Bir carousel gönderisindeki en fazla fotoğraf sayısı (Instagram sınırı). */
export const MAX_CAROUSEL_IMAGES = 10;

/** Gönderinin sıralı fotoğrafları: ana görsel + ek fotoğraflar. Tek fotoğraflıda 1 öğe. */
export function postGallery(post: Pick<Post, "imageUrl" | "extraImageUrls">): string[] {
  const extras = Array.isArray(post.extraImageUrls)
    ? post.extraImageUrls.filter((url): url is string => typeof url === "string" && url.length > 0)
    : [];
  return [post.imageUrl, ...extras];
}

/** Sınırda durur (sarmalamaz): ilk fotoğrafta geri, sonda ileri gidilmez. */
export function stepGalleryIndex(index: number, length: number, direction: -1 | 1): number {
  return Math.min(Math.max(index + direction, 0), Math.max(length - 1, 0));
}

/** Galeriden `index`. fotoğrafı çıkarır; ilk fotoğraf çıkarsa sıradaki ana görsel olur. */
export function removeGalleryImage(
  post: Pick<Post, "imageUrl" | "extraImageUrls">,
  index: number,
): { imageUrl: string; extraImageUrls: string[] | undefined } | null {
  const gallery = postGallery(post);
  if (gallery.length <= 1 || index < 0 || index >= gallery.length) return null;
  const next = gallery.filter((_, i) => i !== index);
  return { imageUrl: next[0], extraImageUrls: next.length > 1 ? next.slice(1) : undefined };
}

/** Ek fotoğrafları ekler; toplam MAX_CAROUSEL_IMAGES ile sınırlanır. */
export function appendGalleryImages(post: Pick<Post, "imageUrl" | "extraImageUrls">, urls: string[]): string[] {
  const room = Math.max(0, MAX_CAROUSEL_IMAGES - postGallery(post).length);
  return [...(post.extraImageUrls ?? []), ...urls.slice(0, room)];
}
