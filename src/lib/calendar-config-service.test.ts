import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({
  configured: true,
  listItems: vi.fn(),
}));

vi.mock("./supabase-calendar-store", () => ({
  getSupabaseCalendarConfig: () => (probe.configured ? { url: "https://proj.supabase.co", secretKey: "service-secret-value" } : null),
  createSupabaseCalendarDriver: () => ({ listItems: probe.listItems }),
}));

import { GET } from "@/app/api/calendar/config/route";
import { createProbeCache } from "./calendar-config-cache";
import { createRateLimiter } from "./rate-limit";
import { resetCalendarConfigState } from "./calendar-config-service";

const get = (ip: string | null = "198.51.100.7") =>
  GET(new Request("https://app.test/api/calendar/config", { headers: ip ? { "x-forwarded-for": ip } : {} }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T10:00:00.000Z"));
  probe.configured = true;
  probe.listItems.mockReset();
  probe.listItems.mockResolvedValue([]);
  resetCalendarConfigState();
});
afterEach(() => {
  resetCalendarConfigState();
  vi.useRealTimers();
});

describe("GET /api/calendar/config: önbellek", () => {
  it("ilk istek probe yapar ve yalnızca {supabase:true} döner", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ supabase: true });
    expect(probe.listItems).toHaveBeenCalledTimes(1);
  });

  it("TTL (30 sn) içindeki ikinci istek aynı sonucu kullanır, tekrar probe yapmaz", async () => {
    await get();
    vi.advanceTimersByTime(29_000);
    const again = await get();
    expect(await again.json()).toEqual({ supabase: true });
    expect(probe.listItems).toHaveBeenCalledTimes(1);
  });

  it("TTL bitince yeniden probe yapılır", async () => {
    await get();
    vi.advanceTimersByTime(30_001);
    await get();
    expect(probe.listItems).toHaveBeenCalledTimes(2);
  });

  it("eşzamanlı istekler TEK probe paylaşır", async () => {
    let release: (value: unknown[]) => void = () => undefined;
    probe.listItems.mockReturnValue(new Promise((resolve) => { release = resolve as typeof release; }));
    const pending = [get("198.51.100.1"), get("198.51.100.2"), get("198.51.100.3")];
    release([]);
    const results = await Promise.all(pending);
    expect(probe.listItems).toHaveBeenCalledTimes(1);
    for (const response of results) expect(await response.json()).toEqual({ supabase: true });
  });

  it("probe hatası uzun süre önbelleğe alınmaz: 503 + Retry-After, kısa süre sonra yeniden probe ve toparlanma", async () => {
    probe.listItems.mockRejectedValueOnce(new Error("bağlantı koptu"));
    const failed = await get();
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("5");
    expect(await failed.json()).toEqual({ supabase: false });

    // Hata süresi içinde tekrar probe yapılmaz (çöken backend'e yük bindirmez).
    vi.advanceTimersByTime(2_000);
    expect((await get()).status).toBe(503);
    expect(probe.listItems).toHaveBeenCalledTimes(1);

    // 5 sn sonra tekrar denenir ve toparlanır; 30 sn'lik hata kilidi yoktur.
    vi.advanceTimersByTime(3_100);
    const recovered = await get();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ supabase: true });
    expect(probe.listItems).toHaveBeenCalledTimes(2);
  });

  it("asla dönmeyen probe zaman aşımına uğrar (4 sn), önbellek sonsuza kadar kilitlenmez", async () => {
    probe.listItems.mockReturnValueOnce(new Promise(() => undefined));
    const pending = get();
    await vi.advanceTimersByTimeAsync(4_001);
    const timedOut = await pending;
    expect(timedOut.status).toBe(503);
    await vi.advanceTimersByTimeAsync(5_100);
    probe.listItems.mockResolvedValue([]);
    expect((await get()).status).toBe(200);
    expect(probe.listItems).toHaveBeenCalledTimes(2);
  });

  it("senkron fırlatan probe da kilitlemez", async () => {
    probe.listItems.mockImplementationOnce(() => { throw new Error("senkron"); });
    expect((await get()).status).toBe(503);
    vi.advanceTimersByTime(5_100);
    expect((await get()).status).toBe(200);
  });

  it("Supabase yapılandırılmamışsa probe/service-role sorgusu YAPILMAZ ve 200 {supabase:false} döner", async () => {
    probe.configured = false;
    const response = await get();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ supabase: false });
    expect(probe.listItems).not.toHaveBeenCalled();
  });
});

describe("GET /api/calendar/config: yanıt içeriği", () => {
  it("gövde yalnızca boolean `supabase` alanıdır; takvim verisi veya secret sızmaz", async () => {
    probe.listItems.mockResolvedValue([{ id: "i1", title: "GİZLİ KAYIT", brandId: "b1" }]);
    const response = await get();
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ supabase: true });
    expect(text).not.toContain("GİZLİ KAYIT");
    expect(text).not.toContain("service-secret-value");
    expect(text).not.toContain("proj.supabase.co");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("probe sonucu kullanıcıya özgü değildir: farklı istemciler aynı boolean'ı görür", async () => {
    const a = await (await get("198.51.100.1")).json();
    const b = await (await get("198.51.100.2")).json();
    expect(a).toEqual(b);
    expect(Object.keys(a)).toEqual(["supabase"]);
  });
});

describe("GET /api/calendar/config: hız sınırı", () => {
  it("IP başına dakikada 120 istek; aşımda 429 + Retry-After, gövdede takvim/boolean verisi yok", async () => {
    for (let index = 0; index < 120; index += 1) expect((await get("203.0.113.9")).status).toBe(200);
    const limited = await get("203.0.113.9");
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(Object.keys(await limited.json())).toEqual(["error"]);
    // Probe sayısı hız sınırından bağımsız olarak önbellek sayesinde 1'dir.
    expect(probe.listItems).toHaveBeenCalledTimes(1);
  });

  it("farklı IP'ler birbirini etkilemez", async () => {
    for (let index = 0; index < 121; index += 1) await get("203.0.113.9");
    expect((await get("203.0.113.9")).status).toBe(429);
    expect((await get("203.0.113.10")).status).toBe(200);
  });

  it("pencere geçince izin yeniden açılır (saat deterministik)", async () => {
    for (let index = 0; index < 121; index += 1) await get("203.0.113.9");
    expect((await get("203.0.113.9")).status).toBe(429);
    vi.advanceTimersByTime(60_001);
    expect((await get("203.0.113.9")).status).toBe(200);
  });

  it("IP tespit edilemeyen istekler ayrı, yüksek eşikli kovaya düşer: bilinen IP'leri bloklamaz", async () => {
    for (let index = 0; index < 150; index += 1) expect((await get(null)).status).toBe(200); // 120'yi aşar ama kova ayrı/yüksek
    expect((await get("203.0.113.50")).status).toBe(200);
  });
});

describe("createRateLimiter.takeWithInfo", () => {
  it("Retry-After en eski isabetin pencereden çıkmasına göre hesaplanır (yukarı yuvarlanır, en az 1)", () => {
    let time = 1_000_000;
    const limiter = createRateLimiter({ max: 2, windowMs: 10_000, now: () => time });
    expect(limiter.takeWithInfo("k")).toEqual({ allowed: true, retryAfterSeconds: 0 });
    time += 3_000;
    expect(limiter.takeWithInfo("k").allowed).toBe(true);
    time += 500;
    expect(limiter.takeWithInfo("k")).toEqual({ allowed: false, retryAfterSeconds: 7 }); // 6.5 sn → 7
    time += 6_499;
    expect(limiter.takeWithInfo("k").retryAfterSeconds).toBe(1); // 0.001 sn → en az 1
    time += 1;
    expect(limiter.takeWithInfo("k").allowed).toBe(true);
  });

  it("eski `take` davranışı değişmedi (boolean) ve anahtarlar birbirine karışmaz", () => {
    const limiter = createRateLimiter({ max: 1, windowMs: 1_000, now: () => 5 });
    expect(limiter.take("a")).toBe(true);
    expect(limiter.take("a")).toBe(false);
    expect(limiter.take("b")).toBe(true);
  });
});

describe("createProbeCache: reset", () => {
  it("reset() önbelleği ve uçuştaki probe'u sıfırlar; eski uçuşun sonucu yeni önbelleğe yazılmaz", async () => {
    let resolveFirst: (value: boolean) => void = () => undefined;
    const fn = vi.fn()
      .mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue(false);
    const cache = createProbeCache({ probe: fn });
    const first = cache.get();
    cache.reset();
    expect(await cache.get()).toBe(false);
    resolveFirst(true);
    expect(await first).toBe(true);
    expect(await cache.get()).toBe(false); // eski `true` yeni önbelleği ezmedi
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
