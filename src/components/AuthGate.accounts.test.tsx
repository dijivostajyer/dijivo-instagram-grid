// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

/**
 * B7 #11: çıkış/giriş sonrası oturum tutarlılığı — özellikle FARKLI hesapla giriş: önceki hesabın bilgisi görünmemeli.
 * Gerçek Supabase/ağ YOK.
 */
const mocks = vi.hoisted(() => ({
  session: null as null | { user: { email: string } },
  listener: undefined as undefined | ((event: string, session: unknown) => void),
  signIn: vi.fn(),
  signOut: vi.fn(),
  getUser: vi.fn(),
}));

vi.mock("@/components/GridManager", () => ({
  default: ({ userEmail, onLogout }: { userEmail: string; onLogout: () => void }) => (
    <div>
      <span data-testid="who">{userEmail}</span>
      <button type="button" onClick={onLogout}>Çıkış</button>
    </div>
  ),
}));
vi.mock("@/lib/supabase-browser", () => {
  const client = {
    auth: {
      getSession: async () => ({ data: { session: mocks.session } }),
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
  mocks.session = { user: { email: "ilk@dijivo.test" } };
  mocks.getUser.mockImplementation(async () => ({ data: { user: mocks.session?.user ?? null }, error: mocks.session ? null : { status: 401 } }));
  mocks.signOut.mockImplementation(async () => {
    mocks.session = null;
    mocks.listener?.("SIGNED_OUT", null);
    return { error: null };
  });
  mocks.signIn.mockImplementation(async ({ email }: { email: string }) => {
    mocks.session = { user: { email } };
    mocks.listener?.("SIGNED_IN", mocks.session);
    return { error: null };
  });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ canBootstrap: false }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.signIn.mockReset(); mocks.signOut.mockReset(); mocks.getUser.mockReset();
  mocks.listener = undefined;
});

async function login(email: string) {
  fireEvent.change(await screen.findByLabelText("E-posta"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("Şifre"), { target: { value: "123456" } });
  fireEvent.submit(screen.getByRole("button", { name: "Giriş yap" }).closest("form")!);
}

describe("AuthGate: hesaplar arası geçişte oturum tutarlılığı", () => {
  it("1. hesap çıkış yapar; FARKLI hesapla girilince yalnız yeni hesap görünür (eski e-posta ve form alanları kalmaz)", async () => {
    render(<AuthGate />);
    expect((await screen.findByTestId("who")).textContent).toBe("ilk@dijivo.test");
    fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.queryByTestId("who")).toBeNull();
    await login("ikinci@dijivo.test");
    expect((await screen.findByTestId("who")).textContent).toBe("ikinci@dijivo.test");
    expect(screen.queryByText("ilk@dijivo.test")).toBeNull();
    expect(mocks.signIn).toHaveBeenCalledTimes(1);
  });

  it("çıkış sonrası giriş ekranında eski oturum içeriği ve token'a bağlı hiçbir ekran kalmaz; yeniden girişte tek oturum açılır", async () => {
    render(<AuthGate />);
    await screen.findByTestId("who");
    fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    await screen.findByRole("button", { name: "Giriş yap" });
    expect(document.body.textContent).not.toContain("ilk@dijivo.test");
    await login("ilk@dijivo.test");
    expect(await screen.findAllByTestId("who")).toHaveLength(1);
  });

  it("çıkış sırasında başka sekmeden gelen SIGNED_OUT olayı (oturum yok) giriş ekranına götürür; içerik açık kalmaz", async () => {
    render(<AuthGate />);
    await screen.findByTestId("who");
    mocks.session = null;
    mocks.listener?.("SIGNED_OUT", null);
    expect(await screen.findByRole("button", { name: "Giriş yap" })).toBeTruthy();
    expect(screen.queryByTestId("who")).toBeNull();
  });
});
