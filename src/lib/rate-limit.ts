/**
 * Süreç içi kayan pencere hız sınırlayıcı (bağımlılıksız).
 *
 * SINIRLAMALAR: Sayaçlar yalnızca BU Node sürecinin belleğinde tutulur. cPanel/Passenger birden fazla
 * worker (süreç) çalıştırıyorsa her worker kendi sayacını tutar; etkin üst sınır worker sayısıyla çarpılır.
 * Yeniden başlatmada sıfırlanır. Bu, gerçek bir dağıtık hız sınırı DEĞİLDİR; kalıcı bir üst sınır
 * (ör. veritabanında paylaşım başına sayım) veya altyapı seviyesinde (WAF/proxy) sınırla birlikte kullanılmalıdır.
 */
export interface RateLimitDecision {
  allowed: boolean;
  /** Reddedildiyse, en erken yeniden denemeye kadar kalan süre (saniye, en az 1). İzin verildiyse 0. */
  retryAfterSeconds: number;
}

export interface RateLimiter {
  /** İzin verilirse isteği sayar ve true döner. */
  take(key: string): boolean;
  /** `take` ile aynı sayımı yapar; reddedilirse `Retry-After` için bekleme süresini de verir. */
  takeWithInfo(key: string): RateLimitDecision;
}

export function createRateLimiter(options: { max: number; windowMs: number; now?: () => number; maxKeys?: number }): RateLimiter {
  const hits = new Map<string, number[]>();
  const now = options.now ?? (() => Date.now());
  const maxKeys = options.maxKeys ?? 10_000;
  const limiter: RateLimiter = {
    take(key) {
      return limiter.takeWithInfo(key).allowed;
    },
    takeWithInfo(key) {
      const time = now();
      const recent = (hits.get(key) ?? []).filter((at) => time - at < options.windowMs);
      if (recent.length >= options.max) {
        hits.set(key, recent);
        // En eski isabet pencereden çıktığında bir yuva açılır.
        const waitMs = Math.max(0, recent[0] + options.windowMs - time);
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
      }
      recent.push(time);
      hits.set(key, recent);
      // Bellek sınırı: en eski anahtarlar atılır.
      if (hits.size > maxKeys) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
  return limiter;
}

/**
 * Proxy arkasında ilk istemci IP'si; yoksa "unknown".
 * UYARI: `x-forwarded-for`/`x-real-ip` istemci tarafından taklit edilebilir; yalnızca güvenilir bir proxy
 * bunları üzerine yazıyorsa anlamlıdır. Bu değer güvenlik sınırı değil, kaba bir kötüye kullanım
 * sınırlayıcı anahtarıdır; kimlik/yetki kararı için KULLANILMAZ.
 */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headers.get("x-real-ip")?.trim() || "unknown";
}
