import { describe, expect, it } from "vitest";

import {
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
  getMediaSizeAdvisory,
  loadVideoFile,
  looksLikeMp4,
  looksLikeWebm,
  validateImageFile,
  validateVideoFile,
  verifyVideoBytes,
} from "./validators";

function fakeFile(type: string, size: number): File {
  return { type, size } as unknown as File;
}

describe("validateImageFile", () => {
  it("JPEG, PNG ve WebP kabul eder", () => {
    expect(validateImageFile(fakeFile("image/jpeg", 1000)).ok).toBe(true);
    expect(validateImageFile(fakeFile("image/png", 1000)).ok).toBe(true);
    expect(validateImageFile(fakeFile("image/webp", 1000)).ok).toBe(true);
  });

  it("desteklenmeyen tür için Türkçe hata döndürür", () => {
    const result = validateImageFile(fakeFile("image/gif", 1000));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Desteklenmeyen dosya türü");
  });

  it("10 MB üstü için boyut hatası döndürür", () => {
    const result = validateImageFile(
      fakeFile("image/png", MAX_IMAGE_BYTES + 1),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("çok büyük");
  });

  it("tam 10 MB kabul edilir", () => {
    expect(validateImageFile(fakeFile("image/png", MAX_IMAGE_BYTES)).ok).toBe(
      true,
    );
  });

  it("boş dosya için hata döndürür", () => {
    const result = validateImageFile(fakeFile("image/png", 0));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("Boş dosya");
  });
});

/** MP4: `ftyp` kutusu başlığı byte 4-8'de. */
const MP4_MAGIC = [
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
];
/** WebM: EBML başlık baytları 1A 45 DF A3. */
const WEBM_MAGIC = [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88, 0x4d];

function bytesOf(list: number[]): Uint8Array<ArrayBuffer> {
  const arr = new Uint8Array(list.length);
  for (let i = 0; i < list.length; i++) arr[i] = list[i];
  return arr;
}

function blobOf(list: number[], type: string): Blob {
  return new Blob([bytesOf(list)], { type });
}

function fakeVideoFile(type: string, size: number): File {
  return { type, size } as unknown as File;
}

describe("reel video doğrulama (§3/§22)", () => {
  it("geçerli MP4 magic byte'ları kabul edilir", () => {
    expect(looksLikeMp4(bytesOf(MP4_MAGIC))).toBe(true);
    expect(looksLikeMp4(bytesOf([0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70]))).toBe(
      true,
    );
  });

  it("geçerli WebM magic byte'ları kabul edilir", () => {
    expect(looksLikeWebm(bytesOf(WEBM_MAGIC))).toBe(true);
  });

  it("geçersiz magic byte reddedilir (§22: invalid video magic byte)", () => {
    expect(looksLikeMp4(bytesOf(WEBM_MAGIC))).toBe(false);
    expect(looksLikeWebm(bytesOf(MP4_MAGIC))).toBe(false);
    // PNG baytları MP4 olarak reddedilmeli.
    expect(looksLikeMp4(bytesOf([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    // Çok kısa girdiler reddedilmeli.
    expect(looksLikeMp4(bytesOf([0x66, 0x74, 0x79, 0x70]))).toBe(false);
    expect(looksLikeWebm(bytesOf([0x1a, 0x45]))).toBe(false);
  });

  it("MP4/WebM kabul edilir; boyut sınırı 50 MB (varsayılan; Free plan genel limiti) (§22: video size limit)", () => {
    expect(validateVideoFile(fakeVideoFile("video/mp4", 1000)).ok).toBe(true);
    expect(validateVideoFile(fakeVideoFile("video/webm", 1000)).ok).toBe(true);
    expect(
      validateVideoFile(fakeVideoFile("video/mp4", MAX_VIDEO_BYTES)).ok,
    ).toBe(true);
    const tooBig = validateVideoFile(
      fakeVideoFile("video/mp4", MAX_VIDEO_BYTES + 1),
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error).toContain("çok büyük");
  });

  it("desteklenmeyen video türü ve boş dosya reddedilir", () => {
    const wrongType = validateVideoFile(fakeVideoFile("video/x-msvideo", 1000));
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expect(wrongType.error).toContain("Desteklenmeyen");
    const empty = validateVideoFile(fakeVideoFile("video/mp4", 0));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain("Boş dosya");
  });

  it("verifyVideoBytes: MIME ile magic-byte eşleşmesini kontrol eder", async () => {
    expect(await verifyVideoBytes(blobOf(MP4_MAGIC, "video/mp4"))).toBe(true);
    expect(await verifyVideoBytes(blobOf(WEBM_MAGIC, "video/webm"))).toBe(true);
    // Sahte uzantı: WebM baytları MP4 olarak etiketlenmiş.
    expect(await verifyVideoBytes(blobOf(WEBM_MAGIC, "video/mp4"))).toBe(
      false,
    );
    // PNG baytları MP4 olarak etiketlenmiş.
    expect(
      await verifyVideoBytes(
        blobOf([0x89, 0x50, 0x4e, 0x47], "video/mp4"),
      ),
    ).toBe(false);
    // Boş blob.
    expect(await verifyVideoBytes(new Blob([], { type: "video/mp4" }))).toBe(
      false,
    );
  });

  it("loadVideoFile: geçerli MP4 için object URL üretir; bozuk video reddedilir", async () => {
    const valid = new File([bytesOf(MP4_MAGIC)], "reel.mp4", {
      type: "video/mp4",
    });
    const { url } = await loadVideoFile(valid);
    expect(url.startsWith("blob:")).toBe(true);
    URL.revokeObjectURL(url);

    const corrupt = new File([bytesOf(MP4_MAGIC)], "reel.webm", {
      type: "video/webm",
    });
    await expect(loadVideoFile(corrupt)).rejects.toThrow(
      "Video dosyası bozuk",
    );

    const wrongType = new File([bytesOf(MP4_MAGIC)], "reel.gif", {
      type: "video/gif",
    });
    await expect(loadVideoFile(wrongType)).rejects.toThrow(
      "Desteklenmeyen dosya türü",
    );
  });
});

describe("getMediaSizeAdvisory (engellemeyen boyut önerisi)", () => {
  it("1080×1350 Post ve 1080×1920 Reel için uyarı üretmez", () => {
    expect(getMediaSizeAdvisory(1080, 1350, "post")).toBeNull();
    expect(getMediaSizeAdvisory(1080, 1920, "reel")).toBeNull();
    expect(getMediaSizeAdvisory(2160, 2700, "post")).toBeNull(); // aynı oran, 2x
  });

  it("farklı oranda önerilen boyutu söyler", () => {
    expect(getMediaSizeAdvisory(1080, 1080, "post")).toContain("1080 × 1350 px (4:5)");
    expect(getMediaSizeAdvisory(1080, 1350, "reel")).toContain("1080 × 1920 px (9:16)");
  });

  it("boyut bilinmiyorsa sessizdir", () => {
    expect(getMediaSizeAdvisory(undefined, undefined, "post")).toBeNull();
    expect(getMediaSizeAdvisory(0, 0, "reel")).toBeNull();
  });
});

describe("getMediaSizeAdvisory – düşük çözünürlük", () => {
  it("oran doğru ama genişlik 1080'den küçükse çözünürlük uyarısı verir", () => {
    expect(getMediaSizeAdvisory(540, 675, "post")).toContain("çözünürlük düşük");
    expect(getMediaSizeAdvisory(720, 1280, "reel")).toContain("çözünürlük düşük");
  });
  it("1080 ve üzeri doğru oranda uyarı yok", () => {
    expect(getMediaSizeAdvisory(1080, 1350, "post")).toBeNull();
    expect(getMediaSizeAdvisory(2160, 3840, "reel")).toBeNull();
  });
});

describe("MOV (iPhone/QuickTime) desteği", () => {
  it("video/quicktime kabul edilir", () => {
    expect(validateVideoFile(fakeVideoFile("video/quicktime", 1000)).ok).toBe(true);
  });

  it(".mov uzantılı dosya (boş MIME) kabul edilir", () => {
    const file = { type: "", size: 1000, name: "Klip.MOV" } as unknown as File;
    expect(validateVideoFile(file).ok).toBe(true);
  });

  it(".mov ama MIME başka bir tür (ör. text/plain) reddedilir", () => {
    const file = { type: "text/plain", size: 1000, name: "Klip.mov" } as unknown as File;
    expect(validateVideoFile(file).ok).toBe(false);
  });

  it("boş MOV ve boyut sınırını aşan MOV reddedilir", () => {
    expect(validateVideoFile(fakeVideoFile("video/quicktime", 0)).ok).toBe(false);
    const big = validateVideoFile(fakeVideoFile("video/quicktime", 50 * 1024 * 1024 + 1));
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error).toContain("50 MB");
  });

  it("gerçek içerik kontrolü: ftyp'li ve eski stil (moov/mdat/wide) MOV geçer, düz metin geçmez", async () => {
    const mk = (bytes: number[] | string, type: string) => new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], { type });
    const atom = (name: string) => [0, 0, 0, 20, ...name.split("").map((c) => c.charCodeAt(0)), 0, 0, 0, 0, 0, 0, 0, 0];
    expect(await verifyVideoBytes(mk(atom("ftyp"), "video/quicktime"))).toBe(true);
    expect(await verifyVideoBytes(mk(atom("moov"), "video/quicktime"))).toBe(true);
    expect(await verifyVideoBytes(mk(atom("wide"), ""))).toBe(true);
    expect(await verifyVideoBytes(mk("düz metin, video değil", "video/quicktime"))).toBe(false);
  });

  it("mp4 olarak etiketli ama moov ile başlayan dosya (ftyp yok) mp4 için reddedilir", async () => {
    const bytes = new Uint8Array([0, 0, 0, 20, 109, 111, 111, 118, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(await verifyVideoBytes(new Blob([bytes], { type: "video/mp4" }))).toBe(false);
  });
});
