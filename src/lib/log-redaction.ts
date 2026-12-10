/**
 * Log maskeleme yardımcısı. Paylaşım tokenı, signed URL parametreleri ve bearer token birer yetki taşıyıcıdır;
 * sunucu loglarına ham haliyle yazılmamalıdır.
 *
 * Tasarım ilkeleri:
 * - Yalnızca bilinen hassas BAĞLAMLAR maskelenir (aşırı geniş regex yok); hata kodu/adı ve sıradan dosya yolları korunur.
 * - Hiçbir koşulda exception fırlatmaz; maskeleme başarısız olursa sabit bir güvenli metin döner.
 * - Kullanıcıya dönen hata mesajını DEĞİŞTİRMEZ; yalnızca loglanan kopya maskelenir.
 */

const MASK = "[REDACTED]";

/** Sorgu parametreleri: değer maskelenir, parametre adı korunur. */
const QUERY_PARAM = /([?&;,\s"'])(token|signature|sig|access_token|apikey)=([^&\s"'#)]+)/gi;
/** `/share/<token>`, `/api/shares/<token>` ve `shares/<token>/...` (depolama yolu). */
const SHARE_PAGE = /(\/share\/)([^/?#\s"'\\]+)/gi;
const SHARE_API = /(\/api\/shares\/)([^/?#\s"'\\]+)/gi;
const SHARE_STORAGE = /(\bshares\/)([^/?#\s"'\\]+)/gi;
/** `media/<uuid>/...` yalnız UUID biçimli segmentte maskelenir (sıradan `media/` yollarını bozmamak için). */
const MEDIA_STORAGE = /(\bmedia\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
/** Authorization başlığı ve bearer token. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
/** Postgres benzersizlik hatası: `Key (token)=(<değer>)`. */
const PG_KEY_TOKEN = /(\(token\)=\()([^)]*)(\))/gi;

const FALLBACK = "[log maskeleme başarısız; ayrıntı atlandı]";

/** Metindeki hassas parçaları maskeler. Metin değilse boş metin döner. Asla exception fırlatmaz. */
export function redactSensitiveText(input: unknown): string {
  try {
    if (typeof input !== "string") return "";
    return input
      .replace(SHARE_API, `$1${MASK}`)
      .replace(SHARE_PAGE, `$1${MASK}`)
      .replace(SHARE_STORAGE, `$1${MASK}`)
      .replace(MEDIA_STORAGE, `$1${MASK}`)
      .replace(QUERY_PARAM, `$1$2=${MASK}`)
      .replace(BEARER, `$1${MASK}`)
      .replace(PG_KEY_TOKEN, `$1${MASK}$3`);
  } catch {
    return FALLBACK;
  }
}

export interface SafeErrorDetails {
  name: string;
  /** Maskelenmiş mesaj. */
  message: string;
  /** Teşhis için korunan kısa hata kodu (varsa). */
  code?: string;
}

/**
 * Herhangi bir hata değerinden loglanabilir, maskelenmiş özet çıkarır. `Error`, Supabase/Storage hata nesneleri
 * (`{name, message, code}`) ve bilinmeyen değerler desteklenir. Ham hata nesnesi (ve `cause`/`stack`) loga girmez.
 */
export function safeErrorDetails(error: unknown, fallbackMessage = "bilinmeyen hata"): SafeErrorDetails {
  try {
    if (typeof error === "object" && error !== null) {
      const candidate = error as { name?: unknown; message?: unknown; code?: unknown };
      const message = typeof candidate.message === "string" && candidate.message ? candidate.message : fallbackMessage;
      const details: SafeErrorDetails = {
        name: typeof candidate.name === "string" && candidate.name ? candidate.name : "Error",
        message: redactSensitiveText(message),
      };
      if (typeof candidate.code === "string" || typeof candidate.code === "number") {
        details.code = redactSensitiveText(String(candidate.code));
      }
      return details;
    }
    if (typeof error === "string" && error) return { name: "Error", message: redactSensitiveText(error) };
    return { name: "Error", message: fallbackMessage };
  } catch {
    return { name: "Error", message: FALLBACK };
  }
}

/** Yalnız maskelenmiş mesaj metni gerektiğinde kısayol. */
export function safeErrorMessage(error: unknown, fallbackMessage = "bilinmeyen hata"): string {
  return safeErrorDetails(error, fallbackMessage).message;
}
