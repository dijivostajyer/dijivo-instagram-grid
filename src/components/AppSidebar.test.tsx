// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import AppSidebar from "./AppSidebar";

afterEach(() => cleanup());

describe("AppSidebar: mobil drawer'da çıkış", () => {
  it("onLogout verilmezse (masaüstü kenar çubuğu) 'Çıkış' çizilmez; mevcut gezinme korunur", () => {
    render(<AppSidebar view="overview" onNavigate={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Çıkış" })).toBeNull();
    expect(screen.getByRole("button", { name: "Genel Bakış" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ayarlar" })).toBeTruthy();
  });

  it("onLogout verilince 'Çıkış' görünür ve tıklanınca yalnız onLogout çağrılır", () => {
    const onLogout = vi.fn();
    const onNavigate = vi.fn();
    render(<AppSidebar view="overview" onNavigate={onNavigate} onLogout={onLogout} userEmail="a@example.com" />);
    fireEvent.click(screen.getByRole("button", { name: "Çıkış" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("oturum e-postası yalnız çıkış ile birlikte gösterilir", () => {
    const { rerender } = render(<AppSidebar view="overview" onNavigate={vi.fn()} userEmail="a@example.com" />);
    expect(screen.queryByText("a@example.com")).toBeNull();
    rerender(<AppSidebar view="overview" onNavigate={vi.fn()} userEmail="a@example.com" onLogout={vi.fn()} />);
    expect(screen.getByText("a@example.com")).toBeTruthy();
  });

  it("çıkış, gezinme öğelerinin sırasını ve sayısını değiştirmez", () => {
    render(<AppSidebar view="overview" onNavigate={vi.fn()} onLogout={vi.fn()} />);
    const nav = screen.getByRole("navigation", { name: "Ana gezinme" });
    expect(nav.querySelectorAll("button").length).toBe(11);
    expect(nav.textContent).not.toContain("Çıkış");
  });
});
