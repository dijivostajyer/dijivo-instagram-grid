/**
 * Instagram veri sağlayıcıları için normalize edilmiş veri tipleri.
 * Her provider farklı alanlar sağlayabilir; null/undefined desteklenir.
 */

export interface InstagramPost {
  id: string;
  type: "post" | "carousel" | "reel" | "unknown";
  thumbnailUrl?: string;
  /** Carousel: kapak (`thumbnailUrl`) sonrasındaki sıralı ek görseller. */
  extraImageUrls?: string[];
  /** Yalnızca doğrudan oynatılabilir video kaynağı. */
  videoUrl?: string;
  /** Instagram gönderi/reel sayfası; hiçbir zaman video src olarak kullanılmaz. */
  permalinkUrl?: string;
  caption?: string;
  postedAt?: string;
}

export interface InstagramHighlight {
  id: string;
  title: string;
  coverUrl?: string;
}

export interface InstagramProfile {
  username: string;
  displayName?: string;
  biography?: string;
  profileImageUrl?: string;
  followersCount?: number;
  followingCount?: number;
  postsCount?: number;
  isPrivate?: boolean;
  isVerified?: boolean;
  recentPosts?: InstagramPost[];
  highlights?: InstagramHighlight[];
}

export interface InstagramProviderConfig {
  provider: string;
  apiKey?: string;
}

export interface InstagramProviderResult {
  ok: boolean;
  profile?: InstagramProfile;
  warnings?: string[];
}

export interface InstagramProvider {
  fetchProfile(username: string): Promise<InstagramProviderResult>;
  fetchRecentPosts(username: string): Promise<InstagramPost[]>;
}

export type InstagramImportState =
  | { status: "preparing" }
  | { status: "ready"; result: InstagramProviderResult };

/** Uzun süren içe aktarmayı başlatıp iş referansıyla sonucu yoklayan sağlayıcı. */
export interface AsyncInstagramProvider extends InstagramProvider {
  startProfileImport(username: string): Promise<string>;
  getProfileImport(jobRef: string, username: string): Promise<InstagramImportState>;
  /** Bu iş referansı bu sağlayıcıya mı ait? (Sağlayıcı değişince eski iş yeniden kullanılmaz.) */
  ownsJobRef(jobRef: string): boolean;
}

/** Başlat + yokla akışını destekleyen sağlayıcı mı? */
export function isAsyncInstagramProvider(provider: InstagramProvider): provider is AsyncInstagramProvider {
  const candidate = provider as Partial<AsyncInstagramProvider>;
  return typeof candidate.startProfileImport === "function" && typeof candidate.getProfileImport === "function" && typeof candidate.ownsJobRef === "function";
}
