// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import AppTopbar from "./AppTopbar";

afterEach(() => cleanup());

function renderTopbar(overrides: Partial<Parameters<typeof AppTopbar>[0]> = {}) {
  const props = {
    view: "overview" as const,
    brands: [{ id: "b1", name: "Marka", username: "marka" }] as Parameters<typeof AppTopbar>[0]["brands"],
    activeBrandId: "b1",
    onSelectBrand: vi.fn(),
    onNewBrand: vi.fn(),
    projects: [] as Parameters<typeof AppTopbar>[0]["projects"],
    activeProjectId: "",
    onSelectProject: vi.fn(),
    onOpenSidebar: vi.fn(),
    userEmail: "kullanici@example.test",
    onLogout: vi.fn(),
    ...overrides,
  };
  render(<AppTopbar {...props} />);
  return props;
}

describe("AppTopbar: Çıkış düğmesi", () => {
  it("işlevi korunur: 'Çıkış' adıyla bulunur, type=button, tıklanınca yalnız onLogout çağrılır; e-posta title'dadır", () => {
    const props = renderTopbar();
    const button = screen.getByRole("button", { name: "Çıkış" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("title")).toBe("kullanici@example.test");
    fireEvent.click(button);
    expect(props.onLogout).toHaveBeenCalledTimes(1);
    expect(props.onNewBrand).not.toHaveBeenCalled();
  });

  it("tasarım koruması: dokunma hedefi en az h-10 × min-w-11 (40×44 px), klavye odak halkası ve md altında gizli (mobilde çekmece kullanılır)", () => {
    renderTopbar();
    const classes = screen.getByRole("button", { name: "Çıkış" }).className.split(/\s+/);
    for (const token of ["h-10", "min-w-11", "px-3", "rounded-lg", "focus-visible:outline-2", "focus-visible:outline-sky-600", "hidden", "md:inline-flex"]) {
      expect(classes).toContain(token);
    }
  });

  it("diğer kontroller yerinde: marka seçici, 'Yeni Marka' ve menü düğmesi bozulmadı", () => {
    renderTopbar();
    expect(screen.getByRole("button", { name: "Menüyü aç" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Yeni Marka/ })).toBeTruthy();
    expect(screen.getByLabelText("Marka")).toBeTruthy();
  });
});
