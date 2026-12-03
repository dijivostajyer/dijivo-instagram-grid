/**
 * `/api/calendar/config` için kısa ömürlü, süreç içi probe önbelleği.
 *
 * YALNIZCA güvenli bir boolean (Supabase erişilebilir mi?) önbelleğe alınır. Kullanıcıya ait takvim verisi,
 * secret veya hata ayrıntısı asla tutulmaz.
 *
 * - Başarılı probe `ttlMs` (varsayılan 30 sn) boyunca paylaşılır.
 * - Başarısız probe yalnızca `failureTtlMs` (varsayılan 5 sn) tutulur; böylece geçici bir kesinti uzun süre
 *   "erişilemiyor" olarak kilitli kalmaz, ama çöken bir Supabase da her istekte service-role sorgusu üretmez.
 * - Eşzamanlı istekler tek uçuştaki probe'u paylaşır.
 * - Probe reddedilse (throw) ya da asla dönmese (zaman aşımı) bile uçuş kaydı temizlenir; önbellek kilitlenmez.
 */
export interface ProbeCacheOptions {
  probe: () => Promise<boolean>;
  ttlMs?: number;
  failureTtlMs?: number;
  /** Probe için üst süre (ms). Aşılırsa sonuç `false` sayılır. */
  timeoutMs?: number;
  now?: () => number;
}

export interface ProbeCache {
  get(): Promise<boolean>;
  /** Testler ve yapılandırma değişimi için önbelleği ve uçuştaki probe'u sıfırlar. */
  reset(): void;
}

export const CALENDAR_CONFIG_TTL_MS = 30_000;
export const CALENDAR_CONFIG_FAILURE_TTL_MS = 5_000;
export const CALENDAR_CONFIG_PROBE_TIMEOUT_MS = 4_000;

export function createProbeCache(options: ProbeCacheOptions): ProbeCache {
  const ttlMs = options.ttlMs ?? CALENDAR_CONFIG_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? CALENDAR_CONFIG_FAILURE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? CALENDAR_CONFIG_PROBE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  let cached: { value: boolean; expiresAt: number } | null = null;
  let inflight: Promise<boolean> | null = null;
  // reset() sonrası eski uçuşun sonucu yeni önbelleğe yazılmasın.
  let generation = 0;

  function runProbe(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    let attempt: Promise<boolean>;
    try {
      attempt = Promise.resolve(options.probe()).then(
        (value) => value === true,
        () => false,
      );
    } catch {
      attempt = Promise.resolve(false);
    }
    return Promise.race([attempt, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  return {
    get() {
      const time = now();
      if (cached && time < cached.expiresAt) return Promise.resolve(cached.value);
      if (inflight) return inflight;
      const startedIn = generation;
      const current: Promise<boolean> = runProbe().then((value) => {
        if (generation === startedIn) {
          cached = { value, expiresAt: now() + (value ? ttlMs : failureTtlMs) };
        }
        return value;
      });
      inflight = current;
      const clear = () => {
        if (inflight === current) inflight = null;
      };
      current.then(clear, clear);
      return current;
    },
    reset() {
      generation += 1;
      cached = null;
      inflight = null;
    },
  };
}
