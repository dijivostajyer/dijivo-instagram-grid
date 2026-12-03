// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/**
 * B5: bootstrap/oturum akışında yükleme, hata, yeniden deneme ve çıkış/yeniden giriş durumları.
 * Gerçek Supabase/ağ YOK: supabase istemcisi ve fetch tamamen sahte.
 */
const mocks = vi.hoisted(() => ({
  session: null as unknown,
  listener: undefined as undefined | ((event: string, session: unknown) => void),
  signIn: vi.fn(),
  signOut: vi.fn(),
  getUser: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("@/components/GridManager", () => ({
  default: ({ userEmail, onLogout }: { userEmail: string; onLogout: () => void }) => (
    <div>
      <span>Workspace hazır: {userEmail}</span>
      <button type="button" onClick={onLogout}>Çıkış</button>
    </div>
  ),
}));
// Gerçek `getSupabaseBrowserClient` tek örnek (singleton) döndürür; sahte de aynı örneği döndürmeli, yoksa
// AuthGate'in [supabase] bağımlı efekti her render'da yeniden çalışır.
vi.mock("@/lib/supabase-browser", () => {
  const client = {
    auth: {
      getSession: (...args: unknown[]) => mocks.getSession(...args),
      getUser: (...args: unknown[]) => mocks.getUser(...args),
      onAuthStateChange: (listener: (event: string, session: unknown) => void) => {
        mocks.listener = listener;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signInWithPassword: (...args: unknown[]) => mocks.signIn(...args),
      signOut: (...args: unknown[]) => mocks.signOut(...args),
    },
  };
  return { getSupabaseBrowserClient: () => client };
});

import AuthGate from "./AuthGate";

beforeEach(() => {
  mocks.session = null;
  mocks.getSession.mockImplementation(async () => ({ data: { session: mocks.session } }));
  mocks.getUser.mockResolvedValue({ data: { user: null }, error: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.listener = undefined;
  mocks.signIn.mockReset();
  mocks.signOut.mockReset();
  mocks.getUser.mockReset();
  mocks.getSession.mockReset();
});

const json = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers });

/** GET (durum) ve POST (kurulum) için ayrı yanıtlar. */
function stubFetch(handlers: { get?: () => Promise<Response> | Response; post?: () => Promise<Response> | Response }) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return (handlers.post ?? (() => json({ ok: true }, 201)))();
    return (handlers.get ?? (() => json({ canBootstrap: true })))();
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Süre dolunca iptal edilince reddeden, aksi halde hiç dönmeyen fetch. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  }));
}

async function openBootstrapForm() {
  fireEvent.click(await screen.findByRole("button", { name: "İlk Hesabı Oluştur" }));
  fireEvent.change(screen.getByLabelText("E-posta"), { target: { value: "ilk@dijivo.test" } });
  fireEvent.change(screen.getByLabelText("Şifre"), { target: { value: "123456" } });
  fireEvent.change(screen.getByLabelText("Şifreyi tekrar gir"), { target: { value: "123456" } });
}
const submitBootstrap = () => fireEvent.submit(screen.getByRole("button", { name: "Hesabı Oluştur" }).closest("form")!);

describe("AuthGate: yükleme ve zaman aşımı (sonsuz 'Yükleniyor…' yok)", () => {
  it("1) durum kontrolü beklerken yükleme gösterilir; yanıt gelince doğru ekran", async () => {
    let resolveGet!: (r: Response) => void;
    stubFetch({ get: () => new Promise<Response>((resolve) => { resolveGet = resolve; }) });
    render(<AuthGate />);
    expect(await screen.findByText("Yükleniyor…")).toBeTruthy();
    await waitFor(() => expect(resolveGet).toBeTypeOf("function")); // oturum çözülünce durum isteği başlar
    resolveGet(json({ canBootstrap: false }));
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
  });

  it("2) durum kontrolü yanıt vermezse (15 sn): iptal edilir, hata + 'Yeniden dene'; tekrar deneyince çalışır", async () => {
    vi.useFakeTimers();
    const hang = hangingFetch();
    const fetchMock = vi.fn(hang);
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate />);
    await act(async () => { await vi.advanceTimersByTimeAsync(20); }); // oturum çözülsün, durum isteği başlasın
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(screen.getByText("Giriş durumu doğrulanamadı. Lütfen tekrar deneyin.")).toBeTruthy();
    expect(screen.queryByText("Yükleniyor…")).toBeNull();
    fetchMock.mockImplementation(async () => json({ canBootstrap: false }));
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByRole("button", { name: "Giriş yap" })).toBeTruthy();
  });

  it("3) oturum doğrulaması yanıt vermezse (20 sn): içerik AÇILMAZ, 'Yeniden dene' ekranı; tekrar deneyince workspace açılır", async () => {
    vi.useFakeTimers();
    mocks.session = { user: { email: "x@dijivo.test" } };
    mocks.getUser.mockImplementation(() => new Promise(() => undefined)); // asla dönmez
    stubFetch({});
    render(<AuthGate />);
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_100); });
    expect(screen.getByText(/Oturum durumu zamanında doğrulanamadı/)).toBeTruthy();
    expect(screen.queryByText(/Workspace hazır/)).toBeNull();
    mocks.getUser.mockResolvedValue({ data: { user: { email: "x@dijivo.test" } }, error: null });
    fireEvent.click(screen.getByRole("button", { name: "Yeniden dene" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(screen.getByText(/Workspace hazır/)).toBeTruthy();
  });

  it("4) bozuk JSON / beklenmeyen gövde: genel hata + yeniden dene (çökme ve sonsuz yükleme yok)", async () => {
    stubFetch({ get: () => new Response("<html>bozuk", { status: 200 }) });
    render(<AuthGate />);
    expect(await screen.findByText("Giriş durumu doğrulanamadı. Lütfen tekrar deneyin.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Yeniden dene" })).toBeTruthy();
  });

  it("5) fetch ağ hatasıyla reddedilirse: hata + yeniden dene", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(<AuthGate />);
    expect(await screen.findByText("Giriş durumu doğrulanamadı. Lütfen tekrar deneyin.")).toBeTruthy();
  });
});

describe("AuthGate: ilk hesap gönderimi (hata, yeniden deneme, idempotent kurtarma)", () => {
  it("6) ağ hatası: form açık kalır, düğme tekrar kullanılabilir, anlaşılır mesaj (sonsuz 'meşgul' yok)", async () => {
    let calls = 0;
    stubFetch({ post: () => { calls += 1; throw new TypeError("Failed to fetch"); } });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText(/Sunucuya ulaşılamadı veya yanıt zamanında gelmedi/)).toBeTruthy();
    const button = screen.getByRole("button", { name: "Hesabı Oluştur" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(calls).toBe(1);
  });

  it("7) gönderim 30 sn yanıt vermezse iptal edilir; form açık kalır ve yeniden gönderilebilir", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return hangingFetch()(_url, init);
      return Promise.resolve(json({ canBootstrap: true }));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AuthGate />);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    fireEvent.click(screen.getByRole("button", { name: "İlk Hesabı Oluştur" }));
    fireEvent.change(screen.getByLabelText("E-posta"), { target: { value: "ilk@dijivo.test" } });
    fireEvent.change(screen.getByLabelText("Şifre"), { target: { value: "123456" } });
    fireEvent.change(screen.getByLabelText("Şifreyi tekrar gir"), { target: { value: "123456" } });
    submitBootstrap();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_100); });
    expect(screen.getByText(/yanıt zamanında gelmedi/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Hesabı Oluştur" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("8) 409 BOOTSTRAP_IN_PROGRESS: form açık kalır, bekleme süresi mesajda; sonra yeniden deneme başarılı", async () => {
    let attempt = 0;
    stubFetch({
      post: () => {
        attempt += 1;
        return attempt === 1
          ? json({ error: "İlk hesap kurulumu başka bir istek tarafından yürütülüyor. Lütfen 75 saniye sonra tekrar deneyin.", code: "BOOTSTRAP_IN_PROGRESS", retryAfterSeconds: 75 }, 409, { "Retry-After": "75" })
          : json({ ok: true }, 201);
      },
    });
    mocks.signIn.mockResolvedValue({ error: null });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText(/75 saniye sonra tekrar deneyin/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Giriş yap" })).toBeNull(); // giriş formuna ATLANMAZ
    submitBootstrap();
    await waitFor(() => expect(mocks.signIn).toHaveBeenCalledTimes(1));
    expect(attempt).toBe(2);
  });

  it("9) 409 BOOTSTRAP_OWNER_EXISTS (hesap zaten var): giriş formuna geçer ve sunucu mesajını gösterir", async () => {
    stubFetch({ post: () => json({ error: "İlk hesap zaten oluşturuldu.", code: "BOOTSTRAP_OWNER_EXISTS" }, 409) });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.getByText("İlk hesap zaten oluşturuldu.")).toBeTruthy();
  });

  it("10) 400 doğrulama hatası: giriş formuna ATLANMAZ (düzeltip tekrar denenebilir)", async () => {
    stubFetch({ post: () => json({ error: "Hesap oluşturulamadı. E-posta ve şifrenizi kontrol edip tekrar deneyin.", code: "BOOTSTRAP_CREATE_FAILED" }, 400) });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText(/E-posta ve şifrenizi kontrol edip tekrar deneyin/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hesabı Oluştur" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Giriş yap" })).toBeNull();
  });

  it("11) 503 BOOTSTRAP_UNCERTAIN ve ardından 201: form açık kalır, tekrar deneme tek hesapla sonuçlanır", async () => {
    let attempt = 0;
    stubFetch({ post: () => (++attempt === 1 ? json({ error: "Kurulumun sonucu şu an doğrulanamadı. Lütfen 120 saniye sonra aynı bilgilerle tekrar deneyin.", code: "BOOTSTRAP_UNCERTAIN" }, 503) : json({ ok: true }, 201)) });
    mocks.signIn.mockResolvedValue({ error: null });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText(/sonucu şu an doğrulanamadı/)).toBeTruthy();
    submitBootstrap();
    await waitFor(() => expect(mocks.signIn).toHaveBeenCalledTimes(1));
  });

  it("12) 500 ve JSON olmayan gövde: genel anlaşılır mesaj; ham gövde/teknik ayrıntı gösterilmez", async () => {
    stubFetch({ post: () => new Response("Internal Server Error postgres://gizli-host", { status: 500 }) });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText("İlk hesap şu an oluşturulamadı. Lütfen biraz sonra tekrar deneyin.")).toBeTruthy();
    expect(screen.queryByText(/gizli-host/)).toBeNull();
  });

  it("13) kurulum başarılı ama otomatik giriş hata verirse: bootstrap formunda KALMAZ, giriş formu + açıklama", async () => {
    stubFetch({});
    mocks.signIn.mockResolvedValue({ error: { message: "Invalid login credentials" } });
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.getByText(/Hesap oluşturuldu ancak otomatik giriş yapılamadı/)).toBeTruthy();
  });

  it("14) kurulum başarılı ama giriş isteği ağ hatasıyla atılırsa: aynı davranış (işlenmemiş reddetme yok)", async () => {
    stubFetch({});
    mocks.signIn.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<AuthGate />);
    await openBootstrapForm();
    submitBootstrap();
    expect(await screen.findByText(/Hesap oluşturuldu ancak otomatik giriş yapılamadı/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Giriş yap" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("AuthGate: giriş, çıkış ve yeniden giriş", () => {
  it("15) giriş isteği ağ hatasıyla atılırsa: mesaj gösterilir, düğme kilitli kalmaz", async () => {
    stubFetch({ get: () => json({ canBootstrap: false }) });
    mocks.signIn.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<AuthGate />);
    fireEvent.change(await screen.findByLabelText("E-posta"), { target: { value: "a@dijivo.test" } });
    fireEvent.change(screen.getByLabelText("Şifre"), { target: { value: "123456" } });
    fireEvent.submit(screen.getByRole("button", { name: "Giriş yap" }).closest("form")!);
    expect(await screen.findByText(/Giriş yapılamadı/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Giriş yap" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("16) çıkış → giriş ekranı; sonra yeniden giriş → workspace (durum doğru korunur, bootstrap tekrar sorulur)", async () => {
    mocks.session = { user: { email: "u@dijivo.test" } };
    mocks.getUser.mockResolvedValue({ data: { user: { email: "u@dijivo.test" } }, error: null });
    const fetchMock = stubFetch({ get: () => json({ canBootstrap: false }) });
    mocks.signOut.mockImplementation(async () => {
      mocks.session = null;
      mocks.listener?.("SIGNED_OUT", null);
      return { error: null };
    });
    mocks.signIn.mockImplementation(async () => {
      mocks.session = { user: { email: "u@dijivo.test" } };
      mocks.listener?.("SIGNED_IN", mocks.session);
      return { error: null };
    });
    render(<AuthGate />);
    expect(await screen.findByText(/Workspace hazır: u@dijivo.test/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled(); // oturum varken bootstrap sorulmaz
    fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.queryByText(/Workspace hazır/)).toBeNull();
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("E-posta"), { target: { value: "u@dijivo.test" } });
    fireEvent.change(screen.getByLabelText("Şifre"), { target: { value: "123456" } });
    fireEvent.submit(screen.getByRole("button", { name: "Giriş yap" }).closest("form")!);
    expect(await screen.findByText(/Workspace hazır: u@dijivo.test/)).toBeTruthy();
  });

  it("17) çıkış başarısız/istisna: uygulama çökmez, oturum açık kalır", async () => {
    mocks.session = { user: { email: "u@dijivo.test" } };
    mocks.getUser.mockResolvedValue({ data: { user: { email: "u@dijivo.test" } }, error: null });
    stubFetch({});
    mocks.signOut.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<AuthGate />);
    fireEvent.click(await screen.findByRole("button", { name: "Çıkış" }));
    await waitFor(() => expect(mocks.signOut).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Workspace hazır/)).toBeTruthy();
  });

  it("18) sayfa yenileme/sekme yeniden açma (getSession kayıtlı oturum + doğrulanmış): doğrudan workspace; bootstrap sorulmaz", async () => {
    mocks.session = { user: { email: "u@dijivo.test" } };
    mocks.getUser.mockResolvedValue({ data: { user: { email: "u@dijivo.test" } }, error: null });
    const fetchMock = stubFetch({});
    render(<AuthGate />);
    expect(await screen.findByText(/Workspace hazır/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("19) süresi dolmuş/iptal edilmiş oturum (getUser hata): içerik AÇILMAZ; giriş (kullanıcı varsa) ya da ilk hesap ekranı (yoksa)", async () => {
    mocks.session = { user: { email: "stale@dijivo.test" } };
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { status: 401, message: "JWT expired" } });
    stubFetch({ get: () => json({ canBootstrap: false }) });
    render(<AuthGate />);
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.queryByText(/Workspace hazır/)).toBeNull();
  });
});
