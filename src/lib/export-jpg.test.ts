import { describe, expect, it } from "vitest";
import { A4_W, JPG_GAP, JPG_MARGIN, buildPostsOnlyFileName, calculateJpgLayout } from "./export";
import type { Brand, GridResult } from "./types";

const brand: Brand = { id: "b", name: "Dijivo Kafe", username: "dijivokafe", bio: "Kısa bir açıklama" };
const cells = Array.from({ length: 7 }, (_, i) => ({
  post: { id: `p${i}`, source: "mevcut", imageUrl: "x", recencyIndex: i, pinned: false },
  row: Math.floor(i / 3),
  column: i % 3,
  position: i,
  pinned: false,
})) as GridResult["cells"];

describe("JPG yerleşimi", () => {
  it("posts-only çıktıda başlık/bio yok, yalnızca kenar boşluğu var", () => {
    const l = calculateJpgLayout(cells, brand, { includeProfile: false });
    expect(l.bioLines).toEqual([]);
    expect(l.headerHeight).toBe(JPG_MARGIN);
    expect(l.rects[0].y).toBe(JPG_MARGIN);
  });

  it("profil görünümünde grid başlığın altında başlar ve avatar kenara yapışmaz", () => {
    const l = calculateJpgLayout(cells, brand, { includeProfile: true });
    expect(l.rects[0].y).toBe(l.headerHeight);
    expect(l.headerHeight).toBeGreaterThan(JPG_MARGIN + 80);
    expect(l.bioLines.length).toBeGreaterThan(0);
  });

  it("hücreler eşit kenar boşluğu ve ince aralıkla genişliğe sığar, 4:5 oran korunur", () => {
    const l = calculateJpgLayout(cells, brand, { includeProfile: false });
    const last = l.rects[2];
    expect(last.x + last.width + JPG_MARGIN).toBeCloseTo(A4_W, 5);
    expect(l.rects[1].x - (l.rects[0].x + l.rects[0].width)).toBeCloseTo(JPG_GAP, 5);
    expect(l.cellHeight / l.cellWidth).toBeCloseTo(5 / 4, 5);
    expect(l.rects[3].y - (l.rects[0].y + l.cellHeight)).toBeCloseTo(JPG_GAP, 5);
  });

  it("tüm hücreler tek görselde (3 satır = 7 hücre)", () => {
    const l = calculateJpgLayout(cells, brand, { includeProfile: false });
    expect(l.rects).toHaveLength(7);
    expect(l.height).toBeCloseTo(JPG_MARGIN * 2 + 3 * l.cellHeight + 2 * JPG_GAP, 5);
  });

  it("posts-only dosya adı profil JPG'sinden ayrıdır", () => {
    expect(buildPostsOnlyFileName(brand)).toBe("dijivo-kafe-gonderiler.jpg");
  });
});
