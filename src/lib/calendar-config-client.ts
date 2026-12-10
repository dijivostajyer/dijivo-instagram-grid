import type { CalendarStoreLike } from "./calendar-store";

/**
 * `/api/calendar/config` yanıtının İSTEMCİ yorumu. Amaç, "Supabase gerçekten yok" ile "geçici sorun"u
 * ayırmak: yalnızca ilki yerel depoya geçişi haklı kılar. Geçici bir 401/429/5xx/ağ hatası, kayıtlı
 * takvimi boş gösteren sessiz yerel geçişe yol açmamalıdır.
 */
export type CalendarConfigOutcome =
  | { kind: "supabase" }
  /** Sunucu açıkça "Supabase yapılandırılmamış" dedi (200 + supabase:false). */
  | { kind: "local" }
  | { kind: "unavailable"; reason: "network" | "rate_limited" | "auth" | "server" | "invalid"; retryAfterMs?: number };

function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : undefined;
}

export async function fetchCalendarConfig(url: string, fetchImpl: typeof fetch = fetch): Promise<CalendarConfigOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(url, { cache: "no-store" });
  } catch {
    return { kind: "unavailable", reason: "network" };
  }
  if (response.status === 429) return { kind: "unavailable", reason: "rate_limited", retryAfterMs: retryAfterMs(response) };
  if (response.status === 401 || response.status === 403) return { kind: "unavailable", reason: "auth" };
  if (response.status >= 500) return { kind: "unavailable", reason: "server", retryAfterMs: retryAfterMs(response) };
  if (!response.ok) return { kind: "unavailable", reason: "invalid" };
  try {
    const body: unknown = await response.json();
    const flag = typeof body === "object" && body !== null ? (body as { supabase?: unknown }).supabase : undefined;
    if (flag === true) return { kind: "supabase" };
    if (flag === false) return { kind: "local" };
  } catch {
    // Gövde okunamadı: aşağıda geçersiz sayılır.
  }
  return { kind: "unavailable", reason: "invalid" };
}

/** Arka uç geçici olarak belirsizken kullanılan depo: hiçbir şey okumaz/yazmaz, hata fırlatır (sessiz yerel yazım yok). */
export class CalendarUnavailableError extends Error {
  readonly status = 503;
  constructor() {
    super("Takvim sunucusuna şu anda ulaşılamıyor. Kayıtlarınız silinmedi; lütfen tekrar deneyin.");
    this.name = "CalendarUnavailableError";
  }
}

export const unavailableCalendarStore: CalendarStoreLike = {
  async list() { throw new CalendarUnavailableError(); },
  async listAll() { throw new CalendarUnavailableError(); },
  async create() { throw new CalendarUnavailableError(); },
  async update() { throw new CalendarUnavailableError(); },
  async remove() { throw new CalendarUnavailableError(); },
};

/** Geçici hatalarda en fazla bu kadar yeniden deneme (ilk deneme hariç) ve varsayılan bekleme süreleri. */
export const CONFIG_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
