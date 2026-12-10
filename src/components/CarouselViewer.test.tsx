// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import CarouselViewer from "./CarouselViewer";

afterEach(cleanup);
const imgs = ["a.jpg", "b.jpg", "c.jpg"];

describe("CarouselViewer", () => {
  it("tek fotoğrafta ok ve sayaç çizilmez", () => {
    render(<CarouselViewer images={["a.jpg"]} alt="Gönderi" />);
    expect(screen.queryByLabelText("Sonraki fotoğraf")).toBeNull();
    expect(screen.queryByTestId("carousel-counter")).toBeNull();
  });

  it("oklar sırayla gezer; ilk/son sınırda ilgili ok devre dışıdır", () => {
    render(<CarouselViewer images={imgs} alt="Gönderi" />);
    const prev = screen.getByLabelText("Önceki fotoğraf") as HTMLButtonElement;
    const next = screen.getByLabelText("Sonraki fotoğraf") as HTMLButtonElement;
    expect(screen.getByTestId("carousel-counter").textContent).toBe("1/3");
    expect(prev.disabled).toBe(true);
    fireEvent.click(next);
    expect(screen.getByRole("img").getAttribute("src")).toBe("b.jpg");
    fireEvent.click(next);
    expect(screen.getByRole("img").getAttribute("src")).toBe("c.jpg");
    expect(screen.getByTestId("carousel-counter").textContent).toBe("3/3");
    expect(next.disabled).toBe(true);
    fireEvent.click(prev);
    expect(screen.getByRole("img").getAttribute("src")).toBe("b.jpg");
  });

  it("klavye sol/sağ okları da gezdirir", () => {
    render(<CarouselViewer images={imgs} alt="Gönderi" />);
    const group = screen.getByRole("group");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(screen.getByRole("img").getAttribute("src")).toBe("b.jpg");
    fireEvent.keyDown(group, { key: "ArrowLeft" });
    expect(screen.getByRole("img").getAttribute("src")).toBe("a.jpg");
  });
});
