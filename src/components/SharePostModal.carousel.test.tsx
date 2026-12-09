// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import SharePostModal from "./SharePostModal";

/** Paylaşım sayfasında carousel: tüm fotoğraflar sırayla, oklarla gezilir; tek fotoğrafta ok yok. */
const brand = { name: "Marka", username: "marka", profileImageUrl: undefined };
const imgs = (n: number) => Array.from({ length: n }, (_, i) => `https://signed.test/${i + 1}.jpg`);
const carousel = (count: number) =>
  ({ id: "c", source: "mevcut", imageUrl: imgs(count)[0], extraImageUrls: imgs(count).slice(1), alt: "c", postType: "carousel" }) as never;

afterEach(() => cleanup());
const shown = () => screen.getByRole("img", { name: /^c/ }).getAttribute("src");

describe("SharePostModal: carousel", () => {
  it("2 görsel: ileri/geri gezilir, sınırda ok devre dışı", () => {
    render(<SharePostModal post={carousel(2)} brand={brand} onClose={() => undefined} />);
    expect(shown()).toBe("https://signed.test/1.jpg");
    expect((screen.getByLabelText("Önceki fotoğraf") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Sonraki fotoğraf"));
    expect(shown()).toBe("https://signed.test/2.jpg");
    expect((screen.getByLabelText("Sonraki fotoğraf") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("carousel-counter").textContent).toBe("2/2");
  });

  it("10 görsel: hepsi doğru sırada görünür", () => {
    render(<SharePostModal post={carousel(10)} brand={brand} onClose={() => undefined} />);
    const seen: (string | null)[] = [shown()];
    for (let i = 0; i < 9; i += 1) {
      fireEvent.click(screen.getByLabelText("Sonraki fotoğraf"));
      seen.push(shown());
    }
    expect(seen).toEqual(imgs(10));
    expect(screen.getByTestId("carousel-counter").textContent).toBe("10/10");
  });

  it("tek fotoğraflı gönderi: ok ve sayaç yok, görsel aynı", () => {
    const single = { id: "c", source: "mevcut", imageUrl: "https://signed.test/1.jpg", alt: "c", postType: "post" } as never;
    render(<SharePostModal post={single} brand={brand} onClose={() => undefined} />);
    expect(shown()).toBe("https://signed.test/1.jpg");
    expect(screen.queryByLabelText("Sonraki fotoğraf")).toBeNull();
    expect(screen.queryByTestId("carousel-counter")).toBeNull();
  });
});
