// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ list: vi.fn(), listAll: vi.fn(), create: vi.fn() }));

vi.mock("@/lib/api-calendar-store", () => ({
  createApiCalendarStore: () => ({ list: api.list, listAll: api.listAll, create: api.create, update: vi.fn(), remove: vi.fn() }),
}));

import { fetchCalendarConfig } from "@/lib/calendar-config-client";
import { useCalendarStore } from "./use-calendar-store";

const item = (id: string) => ({
  id, brandId: "b1", projectId: "p1", postId: null, itemType: "post", title: id, description: "",
  scheduledAt: "2026-12-15T10:00:00.000Z", status: "planned", checklist: [], createdAt: "x", updatedAt: "x",
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const fetchMock = vi.fn();
const mount = () => renderHook(() => useCalendarStore({ brandId: "b1", projectId: "p1" }));
/** Zamanlayıcıları ve bekleyen promise'leri ilerletir. */
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  api.list.mockReset().mockResolvedValue([item("kayitli")]);
  api.listAll.mockReset().mockResolvedValue([item("kayitli")]);
  api.create.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("fetchCalendarConfig: sonuç sınıflandırması", () => {
  const classify = async (response: Response | Error) => {
    const fn = vi.fn(async () => { if (response instanceof Error) throw response; return response; });
    return fetchCalendarConfig("/api/calendar/config", fn as unknown as typeof fetch);
  };

  it("200 + supabase:true → supabase; 200 + supabase:false → local (gerçekten yapılandırılmamış)", async () => {
    expect(await classify(json({ supabase: true }))).toEqual({ kind: "supabase" });
    expect(await classify(json({ supabase: false }))).toEqual({ kind: "local" });
  });

  it.each([
    ["500", json({}, 500), "server"],
    ["503", json({ supabase: false }, 503, { "retry-after": "5" }), "server"],
    ["429", json({ error: "x" }, 429, { "retry-after": "12" }), "rate_limited"],
    ["401", json({}, 401), "auth"],
    ["403", json({}, 403), "auth"],
    ["404", json({}, 404), "invalid"],
    ["200 bozuk gövde", new Response("<html>", { status: 200 }), "invalid"],
    ["200 supabase alanı yok", json({}), "invalid"],
  ] as const)("%s → geçici sorun (yerel depo DEĞİL)", async (_label, response, reason) => {
    const outcome = await classify(response);
    expect(outcome.kind).toBe("unavailable");
    expect(outcome).toMatchObject({ reason });
  });

  it("ağ hatası → geçici sorun; Retry-After saniyeye çevrilir ve üst sınırlanır", async () => {
    expect(await classify(new TypeError("Failed to fetch"))).toMatchObject({ kind: "unavailable", reason: "network" });
    expect(await classify(json({}, 429, { "retry-after": "12" }))).toMatchObject({ retryAfterMs: 12_000 });
    expect(await classify(json({}, 429, { "retry-after": "9999" }))).toMatchObject({ retryAfterMs: 60_000 });
  });
});

describe("useCalendarStore: config probe ve yerel yedek", () => {
  it("gerçekten yapılandırılmamış (200 supabase:false) → yerel depo, API deposu kullanılmaz (mevcut çevrimdışı davranış korunur)", async () => {
    fetchMock.mockResolvedValue(json({ supabase: false }));
    const { result } = mount();
    await advance(10);
    expect(result.current.storeReady).toBe(true);
    expect(result.current.usingSupabase).toBe(false);
    expect(api.list).not.toHaveBeenCalled();
    expect(result.current.loadState).toBe("ready");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Supabase hazır → API deposu ve kayıtlı takvim yüklenir", async () => {
    fetchMock.mockResolvedValue(json({ supabase: true }));
    const { result } = mount();
    await advance(10);
    expect(result.current.usingSupabase).toBe(true);
    expect(result.current.items.map((entry) => entry.id)).toEqual(["kayitli"]);
  });

  it.each([
    ["500", () => json({}, 500)],
    ["503", () => json({ supabase: false }, 503, { "retry-after": "1" })],
    ["429", () => json({ error: "x" }, 429, { "retry-after": "1" })],
    ["401", () => json({}, 401)],
    ["ağ hatası", () => { throw new TypeError("Failed to fetch"); }],
  ] as const)("kalıcı geçici hata (%s): SESSİZCE yerel depoya düşmez; sınırlı yeniden denemeden sonra görünür hata durumu", async (_label, makeResponse) => {
    fetchMock.mockImplementation(async () => makeResponse());
    const { result } = mount();
    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(4); // ilk deneme + 3 yeniden deneme
    expect(result.current.storeReady).toBe(true);
    expect(result.current.usingSupabase).toBe(false);
    expect(result.current.loadState).toBe("error"); // "Takvim yüklenemedi / Tekrar dene" yüzeyi
    expect(result.current.items).toEqual([]);
    expect(api.list).not.toHaveBeenCalled();
  });

  it("geçici hata sonrası bir yeniden denemede toparlanırsa kayıtlı takvim yüklenir (yerel boş depo hiç kullanılmaz)", async () => {
    fetchMock
      .mockResolvedValueOnce(json({}, 500))
      .mockResolvedValueOnce(json({ error: "x" }, 429, { "retry-after": "1" }))
      .mockResolvedValue(json({ supabase: true }));
    const { result } = mount();
    await advance(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.usingSupabase).toBe(true);
    expect(result.current.loadState).toBe("ready");
    expect(result.current.items.map((entry) => entry.id)).toEqual(["kayitli"]);
  });

  it("Retry-After yeniden deneme beklemesine uyulur", async () => {
    fetchMock.mockResolvedValueOnce(json({ error: "x" }, 429, { "retry-after": "10" })).mockResolvedValue(json({ supabase: true }));
    const { result } = mount();
    await advance(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 1 sn'lik varsayılan geçti ama sunucu 10 sn istedi
    await advance(5_100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.usingSupabase).toBe(true);
  });

  it("hata durumunda yazma da yerel depoya gitmez: createItem başarısız olur ve veri 'kaydedilmiş' görünmez", async () => {
    fetchMock.mockImplementation(async () => json({}, 500));
    const { result } = mount();
    await advance(20_000);
    let created: unknown = "bekliyor";
    await act(async () => { created = await result.current.createItem({ brandId: "b1", projectId: "p1", postId: null, itemType: "post", title: "Yeni", description: "", scheduledAt: "2026-12-15T10:00:00.000Z", status: "planned", checklist: [] }); });
    expect(created).toBeNull();
    expect(result.current.items).toEqual([]);
    expect(result.current.saveError).toMatch(/ulaşılamıyor|silinmedi/);
    expect(api.create).not.toHaveBeenCalled();
  });

  it("'Tekrar dene' (refresh) config probe'unu yeniden başlatır ve toparlanınca takvimi yükler", async () => {
    fetchMock.mockImplementation(async () => json({}, 503));
    const { result } = mount();
    await advance(20_000);
    expect(result.current.loadState).toBe("error");
    const callsBefore = fetchMock.mock.calls.length;

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ supabase: true }));
    await act(async () => { await result.current.refresh(); });
    await advance(10);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(callsBefore).toBe(4);
    expect(result.current.usingSupabase).toBe(true);
    expect(result.current.loadState).toBe("ready");
    expect(result.current.items.map((entry) => entry.id)).toEqual(["kayitli"]);
  });

  it("bileşen kaldırılınca bekleyen yeniden deneme iptal olur (sızıntı/ek istek yok)", async () => {
    fetchMock.mockResolvedValue(json({}, 500));
    const { unmount } = mount();
    await advance(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    unmount();
    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
