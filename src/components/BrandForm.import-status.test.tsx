// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("@/lib/supabase-browser", () => ({
  getSupabaseBrowserClient: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) },
  }),
}));

import BrandForm from "./BrandForm";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("BrandForm Instagram içe aktarma durumu", () => {
  it("bekleme sırasında buton kısa etiket gösterir; sonuç gelince 'hazırlanıyor' metni kalmaz", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, status: "preparing", jobId: "job-1" }, 202))
      .mockResolvedValueOnce(json({ ok: true, status: "preparing" }, 202))
      .mockResolvedValueOnce(json({ ok: true, profile: { username: "dijivocom", displayName: "Dijivo", recentPosts: [], highlights: [] }, warnings: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<BrandForm onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Instagram Profil Linki"), { target: { value: "https://instagram.com/dijivocom" } });
    fireEvent.click(screen.getByRole("button", { name: "Çek" }));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const busy = screen.getByRole("button", { name: /Çekiliyor/ });
    expect(busy.textContent).not.toMatch(/Instagram bilgileri/);
    expect(busy.className).toMatch(/whitespace-nowrap/);
    expect(screen.getByText("Instagram bilgileri hazırlanıyor...")).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/hazırlanıyor/)).toBeNull();
    expect(screen.getByRole("button", { name: "Çek" })).toBeTruthy();
    expect(screen.getByText("@dijivocom")).toBeTruthy();
  });

  it("sonuçla birlikte uyarı gelirse durum metninin yerine uyarı gösterilir", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ ok: true, profile: { username: "u", recentPosts: [], highlights: [] }, warnings: ["Öne çıkanlar alınamadı."] })));
    render(<BrandForm onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Instagram Profil Linki"), { target: { value: "https://instagram.com/u" } });
    fireEvent.click(screen.getByRole("button", { name: "Çek" }));
    expect(await screen.findByText("Öne çıkanlar alınamadı.")).toBeTruthy();
    expect(screen.queryByText(/hazırlanıyor/)).toBeNull();
  });
});
