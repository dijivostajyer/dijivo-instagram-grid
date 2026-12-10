import { NextResponse } from "next/server";

import {
  CALENDAR_CONFIG_FAILURE_TTL_MS,
  createProbeCache,
  type ProbeCache,
} from "./calendar-config-cache";
import { clientIpFromHeaders, createRateLimiter, type RateLimiter } from "./rate-limit";
import {
  createSupabaseCalendarDriver,
  getSupabaseCalendarConfig,
} from "./supabase-calendar-store";

/**
 * `/api/calendar/config` iş mantığı (route dosyası yalnızca bunu çağırır; Next.js route dosyaları
 * rastgele export kabul etmez).
 *
 * Uç nokta kimlik doğrulamasızdır ve YALNIZCA `{ supabase: boolean }` döner. Yanıt anlamları:
 * - 200 `{supabase:false}`: Supabase bu sunucuda gerçekten YAPILANDIRILMAMIŞ → istemci yerel depoya geçebilir.
 * - 200 `{supabase:true}`: yapılandırılmış ve erişilebilir.
 * - 503 `{supabase:false}` + `Retry-After`: yapılandırılmış AMA şu an erişilemiyor (geçici) → istemci yerel
 *   depoya SESSİZCE düşmemeli.
 * - 429: istemci/IP hız sınırı aşıldı (`Retry-After` ile).
 *
 * Service-role sorgusu `probe` önbelleği (30 sn; hata 5 sn) arkasındadır.
 */

/** Bilinen IP başına dakikada en fazla istek. */
const MAX_PER_IP = 120;
/** IP tespit edilemezse tüm bu istekler tek kovaya düşer; farklı kullanıcıları yanlışlıkla bloklamamak için yüksek tutulur. */
const MAX_UNKNOWN_IP = 1_200;
const WINDOW_MS = 60_000;

interface ConfigServiceDeps {
  cache: ProbeCache;
  knownLimiter: RateLimiter;
  unknownLimiter: RateLimiter;
}

const NO_STORE = { "Cache-Control": "no-store" } as const;

async function probeSupabase(): Promise<boolean> {
  const config = getSupabaseCalendarConfig();
  if (!config) return false;
  const driver = createSupabaseCalendarDriver(config);
  await driver.listItems("", "");
  return true;
}

function createDefaultDeps(): ConfigServiceDeps {
  return {
    cache: createProbeCache({ probe: probeSupabase }),
    knownLimiter: createRateLimiter({ max: MAX_PER_IP, windowMs: WINDOW_MS }),
    unknownLimiter: createRateLimiter({ max: MAX_UNKNOWN_IP, windowMs: WINDOW_MS }),
  };
}

let defaultDeps: ConfigServiceDeps | null = null;

/** Testler için: önbelleği ve hız sınırı sayaçlarını sıfırlar. */
export function resetCalendarConfigState(): void {
  defaultDeps?.cache.reset();
  defaultDeps = null;
}

export async function handleCalendarConfig(
  request: Request,
  deps: ConfigServiceDeps = (defaultDeps ??= createDefaultDeps()),
): Promise<NextResponse> {
  const ip = clientIpFromHeaders(request.headers);
  const limiter = ip === "unknown" ? deps.unknownLimiter : deps.knownLimiter;
  const decision = limiter.takeWithInfo(ip);
  if (!decision.allowed) {
    return NextResponse.json(
      { error: "Çok fazla istek. Lütfen biraz sonra tekrar deneyin." },
      { status: 429, headers: { ...NO_STORE, "Retry-After": String(decision.retryAfterSeconds) } },
    );
  }

  // Yapılandırılmamış sunucu için service-role sorgusu hiç yapılmaz; önbelleğe de gerek yoktur.
  if (!getSupabaseCalendarConfig()) {
    return NextResponse.json({ supabase: false }, { status: 200, headers: NO_STORE });
  }

  const reachable = await deps.cache.get();
  if (reachable) return NextResponse.json({ supabase: true }, { status: 200, headers: NO_STORE });
  return NextResponse.json(
    { supabase: false },
    {
      status: 503,
      headers: { ...NO_STORE, "Retry-After": String(Math.ceil(CALENDAR_CONFIG_FAILURE_TTL_MS / 1000)) },
    },
  );
}
