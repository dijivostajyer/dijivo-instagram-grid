import { describe, expect, it } from "vitest";

import { MAX_CAROUSEL_IMAGES, appendGalleryImages, postGallery, removeGalleryImage, stepGalleryIndex } from "./carousel";
import { computeGrid } from "./grid";
import { shareInputFromGrid, validateShareCreateInput, validateShareSnapshotInput } from "./share";
import type { Brand, ExistingPost } from "./types";

const brand: Brand = { id: "b1", name: "Marka", username: "marka" };
const IMG = (n: number) => `https://cdn.test/${n}.jpg`;
const carousel = (extras?: string[]): ExistingPost => ({
  id: "c1", source: "mevcut", imageUrl: IMG(1), recencyIndex: 0, pinned: false, postType: "carousel", extraImageUrls: extras,
});

describe("carousel yardımcıları", () => {
  it("tek fotoğraflı gönderi (eski kayıt) tek öğelik galeridir", () => {
    expect(postGallery({ imageUrl: IMG(1) })).toEqual([IMG(1)]);
    expect(postGallery({ imageUrl: IMG(1), extraImageUrls: [] })).toEqual([IMG(1)]);
  });

  it("galeri sırası: ana görsel + ek fotoğraflar", () => {
    expect(postGallery(carousel([IMG(2), IMG(3)]))).toEqual([IMG(1), IMG(2), IMG(3)]);
  });

  it("ok gezintisi sınırda durur (sarmalama yok)", () => {
    expect(stepGalleryIndex(0, 3, -1)).toBe(0);
    expect(stepGalleryIndex(0, 3, 1)).toBe(1);
    expect(stepGalleryIndex(2, 3, 1)).toBe(2);
    expect(stepGalleryIndex(0, 1, 1)).toBe(0);
  });

  it("toplam fotoğraf sayısı üst sınırla kesilir", () => {
    const post = carousel(Array.from({ length: 7 }, (_, i) => IMG(i + 2))); // 8 toplam
    const added = appendGalleryImages(post, [IMG(90), IMG(91), IMG(92), IMG(93)]);
    expect(added.length + 1).toBe(MAX_CAROUSEL_IMAGES);
  });

  it("ilk fotoğraf kaldırılınca sıradaki ana görsel olur; son fotoğraf kaldırılamaz", () => {
    expect(removeGalleryImage(carousel([IMG(2), IMG(3)]), 0)).toEqual({ imageUrl: IMG(2), extraImageUrls: [IMG(3)] });
    expect(removeGalleryImage(carousel([IMG(2)]), 1)).toEqual({ imageUrl: IMG(1), extraImageUrls: undefined });
    expect(removeGalleryImage(carousel(), 0)).toBeNull();
  });

  it("5 fotoğraflı carousel gridde tek hücre sayılır", () => {
    const grid = computeGrid([carousel([IMG(2), IMG(3), IMG(4), IMG(5)])], []);
    expect(grid.cells).toHaveLength(1);
  });
});

describe("carousel paylaşım ve yerel kayıt", () => {
  it("paylaşım girdisi ek fotoğrafları sırayla taşır ve doğrulanır", () => {
    const extras = [IMG(2), IMG(3), IMG(4), IMG(5)];
    const grid = computeGrid([carousel(extras)], []);
    const input = shareInputFromGrid(brand, grid);
    expect(input.cells[0].extraImageUrls).toEqual(extras);
    expect(validateShareCreateInput(input)).not.toBeNull();
    expect(validateShareSnapshotInput(input)).not.toBeNull();
  });

  it("tek fotoğraflı paylaşımda extraImageUrls alanı yoktur (geriye uyum)", () => {
    const post: ExistingPost = { id: "p1", source: "mevcut", imageUrl: IMG(1), recencyIndex: 0, pinned: false, postType: "post" };
    const input = shareInputFromGrid(brand, computeGrid([post], []));
    expect("extraImageUrls" in input.cells[0]).toBe(false);
  });

  it("post türü carousel olmayan gönderide ek fotoğraf paylaşıma sızmaz", () => {
    const post = { ...carousel([IMG(2)]), postType: "post" as const };
    const input = shareInputFromGrid(brand, computeGrid([post], []));
    expect(input.cells[0].extraImageUrls).toBeUndefined();
  });

  it("izin verilmeyen ek fotoğraf URL'si (javascript:) paylaşım doğrulamasını geçemez", () => {
    const input = shareInputFromGrid(brand, computeGrid([carousel([IMG(2)])], []));
    const bad = { ...input, cells: [{ ...input.cells[0], extraImageUrls: ["javascript:alert(1)"] }] };
    expect(validateShareCreateInput(bad)).toBeNull();
  });
});
