// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/** F6: AuthGate içinde kurulum tamamlama alanı. Gerçek Supabase/ağ YOK. */
const mocks = vi.hoisted(() => ({
  session: null as null | { access_token: string; user: { id: string; email: string } },
  mounts: 0,
  eligible: true,
  ownerAssigned: false,
  postStatus: 200,
}));

vi.mock("@/components/GridManager", async () => {
  const React = await import("react");
  return {
    default: ({ userEmail }: { userEmail: string }) => {
      React.useEffect(() => { mocks.mounts += 1; }, []);
      return <div data-testid="grid">{userEmail}</div>;
    },
  };
});
vi.mock("@/lib/supabase-browser", () => {
  const client = {
    auth: {
      getSession: async () => ({ data: { session: mocks.session } }),
      getUser: async () => ({ data: { user: mocks.session?.user ?? null }, error: mocks.session ? null : { status: 401 } }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      signInWithPassword: vi.fn(),
      signOut: vi.fn(),
    },
  };
  return { getSupabaseBrowserClient: () => client };
});

import AuthGate from "./AuthGate";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchStub = () => vi.fn(async (url: string, init?: RequestInit) => {
  if (String(url).includes("/api/auth/bootstrap/complete")) {
    return init?.method === "POST"
      ? (mocks.postStatus === 200 ? json({ ok: true }) : json({ error: "x", code: "BOOTSTRAP_NOT_PENDING_USER" }, mocks.postStatus))
      : json({ ownerAssigned: mocks.ownerAssigned, eligible: mocks.eligible });
  }
  return json({ canBootstrap: false });
});

beforeEach(() => {
  mocks.session = { access_token: "tok-me", user: { id: "u-me", email: "ben@dijivo.test" } };
  mocks.mounts = 0; mocks.eligible = true; mocks.ownerAssigned = false; mocks.postStatus = 200;
  try { window.sessionStorage.clear(); } catch { /* yoksay */ }
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("AuthGate + SetupCompletionBanner (F6)", () => {
  it("sunucu 'eligible:true' derse: alan görünür, çalışma alanı da yüklü; GET oturum belirteciyle gider", async () => {
    const fn = fetchStub(); vi.stubGlobal("fetch", fn);
    render(<AuthGate />);
    expect(await screen.findByRole("button", { name: "Kurulumu Tamamla" })).toBeTruthy();
    expect(screen.getByTestId("grid").textContent).toBe("ben@dijivo.test");
    const call = fn.mock.calls.find(([u]) => String(u).includes("/bootstrap/complete"))!;
    expect(((call[1] as RequestInit).headers as Record<string, string>).Authorization).toBe("Bearer tok-me");
  });

  it("yetkisiz kullanıcı / owner atanmış: alan HİÇ görünmez, çalışma alanı normal açılır", async () => {
    for (const [eligible, ownerAssigned] of [[false, false], [false, true]] as const) {
      cleanup(); try { window.sessionStorage.clear(); } catch { /* yoksay */ }
      mocks.eligible = eligible; mocks.ownerAssigned = ownerAssigned;
      const fn = fetchStub(); vi.stubGlobal("fetch", fn);
      render(<AuthGate />);
      await screen.findByTestId("grid");
      await waitFor(() => expect(fn.mock.calls.some(([u]) => String(u).includes("/bootstrap/complete"))).toBe(true));
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.queryByText("Kurulum tamamlanmadı")).toBeNull();
      expect(screen.queryByRole("button", { name: "Kurulumu Tamamla" })).toBeNull();
    }
  });

  it("başarıdan sonra çalışma alanı YENİDEN yüklenir (GridManager remount) ve başarı mesajı kalır", async () => {
    vi.stubGlobal("fetch", fetchStub());
    render(<AuthGate />);
    await screen.findByTestId("grid");
    await waitFor(() => expect(mocks.mounts).toBe(1));
    fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText(/Kurulum tamamlandı\./)).toBeTruthy();
    await waitFor(() => expect(mocks.mounts).toBe(2));
  });

  it("API hatasında çalışma alanı YENİDEN yüklenmez; hata gösterilir", async () => {
    mocks.postStatus = 403;
    vi.stubGlobal("fetch", fetchStub());
    render(<AuthGate />);
    await screen.findByTestId("grid");
    fireEvent.click(await screen.findByRole("button", { name: "Kurulumu Tamamla" }));
    expect(await screen.findByText(/bekleyen kurulumun sahibi değil/)).toBeTruthy();
    expect(mocks.mounts).toBe(1);
  });

  it("uygunluk isteği başarısız olsa bile normal açılış etkilenmez (ağ hatası)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (String(url).includes("/bootstrap/complete")) throw new TypeError("Failed to fetch");
      return json({ canBootstrap: false });
    }));
    render(<AuthGate />);
    expect((await screen.findByTestId("grid")).textContent).toBe("ben@dijivo.test");
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText("Kurulum tamamlanmadı")).toBeNull();
  });

  it("oturum yoksa (giriş formu) kurulum alanına dair istek ATILMAZ", async () => {
    mocks.session = null;
    const fn = fetchStub(); vi.stubGlobal("fetch", fn);
    render(<AuthGate />);
    await screen.findByLabelText("E-posta");
    await new Promise((r) => setTimeout(r, 10));
    expect(fn.mock.calls.some(([u]) => String(u).includes("/bootstrap/complete"))).toBe(false);
    expect(screen.queryByTestId("grid")).toBeNull();
  });
});
