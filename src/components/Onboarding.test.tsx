// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// BrandForm görsel/Instagram bağımlılıkları taşır; bu testin konusu yalnız çıkış yolu.
vi.mock("@/components/BrandForm", () => ({
  default: ({ submitLabel }: { submitLabel: string }) => <button type="button">{submitLabel}</button>,
}));

import Onboarding from "./Onboarding";

afterEach(() => cleanup());

describe("Onboarding: markasız ekranda oturumu kapatma", () => {
  it("onLogout verilince 'Çıkış' görünür ve tıklanınca onLogout çağrılır", () => {
    const onLogout = vi.fn();
    render(<Onboarding onCreate={vi.fn(() => null)} userEmail="a@example.com" onLogout={onLogout} />);
    fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("oturum e-postası bilgi amaçlı gösterilir", () => {
    render(<Onboarding onCreate={vi.fn(() => null)} userEmail="a@example.com" onLogout={vi.fn()} />);
    expect(screen.getByText("a@example.com")).toBeTruthy();
  });

  it("onLogout verilmezse çıkış butonu çizilmez (geriye dönük uyumluluk)", () => {
    render(<Onboarding onCreate={vi.fn(() => null)} />);
    expect(screen.queryByRole("button", { name: "Çıkış" })).toBeNull();
  });

  it("çıkış butonu marka oluşturma akışını bozmaz: 'Marka oluştur' hâlâ görünür", () => {
    render(<Onboarding onCreate={vi.fn(() => null)} onLogout={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Marka oluştur" })).toBeTruthy();
    expect(screen.getByText("Henüz marka yok")).toBeTruthy();
  });
});
