import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelMediaUpload,
  dismissMediaUpload,
  failMediaUpload,
  finishMediaUpload,
  formatMegabytes,
  getMediaUploadSnapshot,
  isMediaUploadCancelled,
  onMediaUploadRetryRequested,
  resetMediaUploadState,
  retryMediaUpload,
  startMediaUpload,
  subscribeMediaUploads,
  updateMediaUpload,
} from "./media-upload-state";

describe("media-upload-state", () => {
  beforeEach(() => resetMediaUploadState());

  it("ilerleme güncellenir, bitince kayıt kalkar", () => {
    startMediaUpload("k", "Reel videosu", 100, () => undefined);
    updateMediaUpload("k", { loaded: 40 });
    expect(getMediaUploadSnapshot()).toMatchObject([{ key: "k", loaded: 40, total: 100, phase: "uploading" }]);
    finishMediaUpload("k");
    expect(getMediaUploadSnapshot()).toEqual([]);
  });

  it("iptal: abort çağrılır, kaynak iptal edilmiş sayılır", () => {
    const abort = vi.fn();
    startMediaUpload("k", "Video", 10, abort);
    cancelMediaUpload("k");
    expect(abort).toHaveBeenCalledTimes(1);
    expect(isMediaUploadCancelled("k")).toBe(true);
    expect(getMediaUploadSnapshot()[0].phase).toBe("cancelled");
  });

  it("tekrar dene: iptal işareti ve kayıt temizlenir, dinleyici tetiklenir", () => {
    startMediaUpload("k", "Video", 10, () => undefined);
    cancelMediaUpload("k");
    const listener = vi.fn();
    const off = onMediaUploadRetryRequested(listener);
    retryMediaUpload("k");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(isMediaUploadCancelled("k")).toBe(false);
    expect(getMediaUploadSnapshot()).toEqual([]);
    off();
  });

  it("hata durumu mesajla saklanır; abone bilgilendirilir", () => {
    const listener = vi.fn();
    const off = subscribeMediaUploads(listener);
    startMediaUpload("k", "Video", 10, () => undefined);
    failMediaUpload("k", "Bağlantı kesildi");
    expect(getMediaUploadSnapshot()[0]).toMatchObject({ phase: "error", message: "Bağlantı kesildi" });
    expect(listener).toHaveBeenCalled();
    off();
  });

  it("kapat: hata kartı yeniden deneme tetiklemeden kalkar", () => {
    const listener = vi.fn();
    const off = onMediaUploadRetryRequested(listener);
    startMediaUpload("k", "Video", 10, () => undefined);
    failMediaUpload("k", "x");
    dismissMediaUpload("k");
    expect(getMediaUploadSnapshot()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it("MB biçimi", () => {
    expect(formatMegabytes(87 * 1024 * 1024)).toBe("87");
    expect(formatMegabytes(1.5 * 1024 * 1024)).toBe("1.5");
  });
});
