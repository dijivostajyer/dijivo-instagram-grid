// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import SetupCompletionBanner from "./SetupCompletionBanner";

/** F6 arayüzü. Gerçek Supabase/ağ YOK: fetch tamamen sahte. */
const json = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });
const stub = (get: () => Response | Promise<Response>, post?: () => Response | Promise<Response>) => {
  const fn = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? (post ?? (() => json({ ok: true })))() : get()));
  vi.stubGlobal("fetch", fn);
  return fn;
};
const posts = (fn: ReturnType<typeof stub>) => fn.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

beforeEach(() => { try { window.sessionStorage.clear(); } catch { /* yoksay */ } });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("SetupCompletionBanner: gösterilme koşulları (sunucu kararı)", () => {
  it("eligible:true → 'Kurulumu Tamamla' görünür", async () => {
    stub(() => json({ ownerAssigned: false, eligible: true }));
    render(<SetupCompletionBanner accessToken="tok" />);
    expect(await screen.findByRole("button", { name: "Kurulumu Tamamla" })).toBeTruthy();
    expect(screen.getByText("Kurulum tamamlanmadı")).toBeTruthy();
  });

  it("GET Bearer belirteciyle gider; istemci HİÇBİR kimlik göndermez", async () => {
    const fn = stub(() => json({ ownerAssigned: false, eligible: true }));
    render(<SetupCompletionBanner accessToken="tok-123" />);
    await screen.findByRole("button", { name: "Kurulumu Tamamla" });
    const [url, init] = fn.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/api/auth/bootstrap/complete");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-123");
    expect(init.body).toBeUndefined();
  });

  it("eligible:false (başka kullanıcı / owner atanmış) → HİÇBİR ŞEY çizilmez", async () => {
    for (const body of [{ ownerAssigned: false, eligible: false }, { ownerAssigned: true, eligible: false }, {}, null, { eligible: "true" }]) {
      cleanup(); window.sessionStorage.clear();
      const fn = stub(() => json(body));
      const { container } = render(<SetupCompletionBanner accessToken="tok" />);
      await waitFor(() => expect(fn).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 10));
      expect(container.textContent).toBe("");
    }
  });

  it("sunucu hatası (401/403/500), ağ hatası veya belirteç yok → gizli; normal akış etkilenmez", async () => {
    for (const status of [401, 403, 500, 503]) {
      cleanup();
      stub(() => json({ eligible: true }, status));
      const { container } = render(<SetupCompletionBanner accessToken="tok" />);
      await new Promise((r) => setTimeout(r, 10));
      expect(container.textContent, String(status)).toBe("");
    }
    cleanup();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const net = render(<SetupCompletionBanner accessToken="tok" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(net.container.textContent).toBe("");
    cleanup();
    const fn = stub(() => json({ eligible: true }));
    const none = render(<SetupCompletionBanner accessToken={undefined} />);
    expect(none.container.textContent).toBe("");
    expect(fn).not.toHaveBeenCalled();
  });

  it("owner atanmış bilgisi sekme boyunca önbelleğe alınır: sonraki bileşen HİÇ istek atmaz", async () => {
    const fn = stub(() => json({ ownerAssigned: true, eligible: false }));
    render(<SetupCompletionBanner accessToken="tok" />);
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
    cleanup();
    render(<SetupCompletionBanner accessToken="tok" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("SetupCompletionBanner: tamamlama akışı", () => {
  it("yükleme → başarı: düğme kilitlenir ('Tamamlanıyor…'), POST Bearer ile bir kez gider, onCompleted çağrılır, başarı mesajı gösterilir", async () => {
    let release!: (r: Response) => void;
    const fn = stub(() => json({ ownerAssigned: false, eligible: true }), () => new Promise<Response>((resolve) => { release = resolve; }));
    const onCompleted = vi.fn();
    render(<SetupCompletionBanner accessToken="tok" onCompleted={onCompleted} />);
    const button = await screen.findByRole("button", { name: "Kurulumu Tamamla" });
    fireEvent.click(button);
    fireEvent.click(button); // çift tıklama
    const working = await screen.findByRole("button", { name: "Tamamlanıyor…" });
    expect((working as HTMLButtonElement).disabled).toBe(true);
    release(json({ ok: true }));
    expect(await screen.findByText(/Kurulum tamamlandı\. Hesabınız çalışma alanı sahibi olarak kaydedildi/)).toBeTruthy();
    expect(posts(fn)).toHaveLength(1);
    expect((posts(fn)[0][1] as RequestInit).headers).toEqual({ Authorization: "Bearer tok" });
    expect((posts(fn)[0][1] as RequestInit).body).toBeUndefined();
    expect(onCompleted).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Tamam" }));
    expect(screen.queryByText(/Kurulum tamamlandı/)).toBeNull();
  });

  it("idempotent: sunucu 200 döner (owner zaten bu kullanıcı) → yine başarı", async () => {
    stub(() => json({ ownerAssigned: false, eligible: true }), () => json({ ok: true }));
    render(<SetupCompletionBanner accessToken="tok" />);
    fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText(/Kurulum tamamlandı\./)).toBeTruthy();
  });

  it("409 IN_PROGRESS: bekleme süresi gösterilir, düğme yeniden kullanılabilir; sonra yeniden deneme başarılı", async () => {
    let n = 0;
    const fn = stub(() => json({ ownerAssigned: false, eligible: true }), () => (++n === 1 ? json({ error: "x", code: "BOOTSTRAP_IN_PROGRESS", retryAfterSeconds: 25 }, 409) : json({ ok: true })));
    render(<SetupCompletionBanner accessToken="tok" />);
    fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText(/25 saniye sonra tekrar deneyin/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText(/Kurulum tamamlandı\./)).toBeTruthy();
    expect(posts(fn)).toHaveLength(2);
  });

  it("403 NOT_PENDING_USER ve 409 NOTHING_PENDING: açık mesaj, yeniden deneme YOK, yalnız 'Tamam'", async () => {
    for (const [status, code, text] of [[403, "BOOTSTRAP_NOT_PENDING_USER", /bekleyen kurulumun sahibi değil/], [409, "BOOTSTRAP_NOTHING_PENDING", /bekleyen bir kurulum bulunmuyor/]] as const) {
      cleanup();
      stub(() => json({ ownerAssigned: false, eligible: true }), () => json({ error: "x", code }, status));
      render(<SetupCompletionBanner accessToken="tok" />);
      fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
      expect(await screen.findByText(text)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Kurulumu Tamamla" })).toBeNull();
      expect(screen.getByRole("button", { name: "Tamam" })).toBeTruthy();
    }
  });

  it("409 OWNER_EXISTS: bilgi mesajı, yeniden deneme yok, önbelleğe alınır", async () => {
    stub(() => json({ ownerAssigned: false, eligible: true }), () => json({ error: "x", code: "BOOTSTRAP_OWNER_EXISTS" }, 409));
    render(<SetupCompletionBanner accessToken="tok" />);
    fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText("Çalışma alanı sahibi zaten atanmış.")).toBeTruthy();
    expect(window.sessionStorage.getItem("dijivo-owner-assigned")).toBe("1");
  });

  it("ağ hatası, 500 ve bozuk JSON: anlaşılır mesaj, düğme yeniden kullanılabilir, sızıntı yok, sonsuz yükleme yok", async () => {
    for (const post of [() => { throw new TypeError("Failed to fetch https://gizli-host"); }, () => new Response("<html>gizli-host", { status: 500 }), () => json({ error: "gizli-host", code: "BOOTSTRAP_BILINMEYEN" }, 500)]) {
      cleanup();
      stub(() => json({ ownerAssigned: false, eligible: true }), post as never);
      render(<SetupCompletionBanner accessToken="tok" />);
      fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
      await screen.findByRole("alert");
      expect(document.body.textContent).not.toContain("gizli-host");
      expect((screen.getByRole("button", { name: "Kurulumu Tamamla" }) as HTMLButtonElement).disabled).toBe(false);
    }
  });

  it("30 sn yanıt gelmezse istek iptal edilir; hata gösterilir ve yeniden denenebilir", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", vi.fn((_u: string, init?: RequestInit) => init?.method === "POST"
      ? new Promise<Response>((_res, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))))
      : Promise.resolve(json({ ownerAssigned: false, eligible: true }))));
    render(<SetupCompletionBanner accessToken="tok" />);
    for (let i = 0; i < 50 && !screen.queryByRole("button", { name: "Kurulumu Tamamla" }); i += 1) {
      await vi.advanceTimersByTimeAsync(5);
      await Promise.resolve();
    }
    fireEvent.click(screen.getByRole("button", { name: "Kurulumu Tamamla" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    expect(screen.getByText(/yanıt zamanında gelmedi/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Kurulumu Tamamla" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
