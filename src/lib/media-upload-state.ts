/**
 * Büyük medya (resumable/TUS) yüklemelerinin istemci tarafı durum deposu.
 *
 * Yükleme, otomatik kayıt (sync) sırasında `workspace-media-store` tarafından başlatılır; bu modül
 * ilerleme, iptal ve "tekrar dene" isteğini arayüze taşır. Yalnız tarayıcıda yaşar, kalıcı değildir.
 * Hiçbir gizli anahtar veya imzalı URL burada tutulmaz.
 */
export type MediaUploadPhase = "uploading" | "retrying" | "error" | "cancelled" | "done";

export interface MediaUploadEntry {
  /** Kaynak anahtarı (blob URL). */
  key: string;
  /** Kullanıcıya gösterilen ad (ör. "Reel videosu"). */
  label: string;
  phase: MediaUploadPhase;
  loaded: number;
  total: number;
  /** error/cancelled/retrying için anlaşılır Türkçe mesaj. */
  message?: string;
}

type Listener = () => void;

const entries = new Map<string, MediaUploadEntry>();
const aborters = new Map<string, () => void>();
const cancelled = new Set<string>();
const listeners = new Set<Listener>();
const retryListeners = new Set<Listener>();
let snapshot: readonly MediaUploadEntry[] = [];

function emit() {
  snapshot = Array.from(entries.values());
  for (const listener of listeners) listener();
}

export function subscribeMediaUploads(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `useSyncExternalStore` için kararlı anlık görüntü. */
export function getMediaUploadSnapshot(): readonly MediaUploadEntry[] {
  return snapshot;
}

export function startMediaUpload(key: string, label: string, total: number, abort: () => void): void {
  aborters.set(key, abort);
  entries.set(key, { key, label, phase: "uploading", loaded: 0, total });
  emit();
}

export function updateMediaUpload(key: string, patch: Partial<Omit<MediaUploadEntry, "key">>): void {
  const current = entries.get(key);
  if (!current) return;
  entries.set(key, { ...current, ...patch });
  emit();
}

export function finishMediaUpload(key: string): void {
  aborters.delete(key);
  cancelled.delete(key);
  entries.delete(key);
  emit();
}

export function failMediaUpload(key: string, message: string): void {
  aborters.delete(key);
  const current = entries.get(key);
  if (!current) return;
  entries.set(key, { ...current, phase: "error", message });
  emit();
}

/** Kullanıcı iptali: sürmekte olan yüklemeyi durdurur ve kaynağı "iptal edildi" olarak işaretler. */
export function cancelMediaUpload(key: string): void {
  cancelled.add(key);
  const abort = aborters.get(key);
  aborters.delete(key);
  const current = entries.get(key);
  if (current) entries.set(key, { ...current, phase: "cancelled", message: "Yükleme iptal edildi. Tekrar deneyebilir veya içeriği silebilirsiniz." });
  emit();
  abort?.();
}

export function isMediaUploadCancelled(key: string): boolean {
  return cancelled.has(key);
}

/** "Tekrar dene": iptal işaretini kaldırır ve kayıt/senkronu yeniden tetikler. */
export function retryMediaUpload(key: string): void {
  cancelled.delete(key);
  entries.delete(key);
  emit();
  for (const listener of retryListeners) listener();
}

/** Hata/iptal kartını kapatır (artık kullanılmayan kaynak için); yeniden deneme tetiklemez. */
export function dismissMediaUpload(key: string): void {
  if (!entries.delete(key)) return;
  aborters.delete(key);
  emit();
}

/** Senkron döngüsü, tekrar-dene isteğini bu abonelikle dinler. */
export function onMediaUploadRetryRequested(listener: Listener): () => void {
  retryListeners.add(listener);
  return () => retryListeners.delete(listener);
}

/** Testler için. */
export function resetMediaUploadState(): void {
  entries.clear();
  aborters.clear();
  cancelled.clear();
  snapshot = [];
}

export function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1);
}
