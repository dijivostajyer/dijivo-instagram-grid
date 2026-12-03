/**
 * `/api/auth/bootstrap` yanıt kodları. Sunucu (route) ve istemci (AuthGate) AYNI sabitleri kullanır; böylece biri
 * değişirse derleme/test hatası verir (metinlerin iki yerde ayrı ayrı yazılıp sessizce ayrışması engellenir).
 * Bu dosya yalnız sabit içerir: hem sunucu hem tarayıcı paketine güvenle girer (gizli bilgi/bağımlılık yok).
 */
export const BOOTSTRAP_CODES = {
  OWNER_EXISTS: "BOOTSTRAP_OWNER_EXISTS",
  IN_PROGRESS: "BOOTSTRAP_IN_PROGRESS",
  CONFLICT: "BOOTSTRAP_CONFLICT",
  CREATE_FAILED: "BOOTSTRAP_CREATE_FAILED",
  UNCERTAIN: "BOOTSTRAP_UNCERTAIN",
  OWNER_PENDING: "BOOTSTRAP_OWNER_PENDING",
  LOCK_STUCK: "BOOTSTRAP_LOCK_STUCK",
  UNAVAILABLE: "BOOTSTRAP_UNAVAILABLE",
  NOT_PENDING_USER: "BOOTSTRAP_NOT_PENDING_USER",
  NOTHING_PENDING: "BOOTSTRAP_NOTHING_PENDING",
} as const;

export type BootstrapCode = (typeof BOOTSTRAP_CODES)[keyof typeof BOOTSTRAP_CODES];

/** Süren/çakışan/belirsiz kurulum: kullanıcı bootstrap formunda KALIR (giriş formuna atlanmaz). */
export const BOOTSTRAP_STAY_ON_FORM_CODES: readonly string[] = [BOOTSTRAP_CODES.IN_PROGRESS, BOOTSTRAP_CODES.CONFLICT];
