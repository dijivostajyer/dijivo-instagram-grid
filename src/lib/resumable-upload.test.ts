import { describe, expect, it } from "vitest";

import { describeUploadError, MediaUploadCancelledError, shouldRetryUpload } from "./resumable-upload";

const httpError = (status: number, body = "") =>
  Object.assign(new Error("tus"), { originalResponse: { getStatus: () => status, getBody: () => body } });

describe("resumable-upload hata sınıflandırma", () => {
  it("ağ hatası (yanıt yok) ve 5xx/429/409 yeniden denenir; diğer 4xx denenmez", () => {
    expect(shouldRetryUpload(new Error("network"))).toBe(true);
    expect(shouldRetryUpload(httpError(503))).toBe(true);
    expect(shouldRetryUpload(httpError(429))).toBe(true);
    expect(shouldRetryUpload(httpError(409))).toBe(true);
    for (const status of [400, 401, 403, 413, 415]) expect(shouldRetryUpload(httpError(status))).toBe(false);
  });

  it("boyut sınırı hatası anlaşılır mesaj verir, ham gövdeyi sızdırmaz", () => {
    const message = describeUploadError(httpError(400, '{"error":"Payload too large","message":"The object exceeded the maximum allowed size"}'));
    expect(message).toContain("boyut sınırını");
    expect(message).not.toContain("Payload");
    expect(describeUploadError(httpError(413))).toContain("boyut sınırını");
  });

  it("yetki, tür, bağlantı ve iptal mesajları", () => {
    expect(describeUploadError(httpError(403))).toContain("yetkisi");
    expect(describeUploadError(httpError(415))).toContain("dosya türü");
    expect(describeUploadError(new Error("x"))).toContain("Bağlantı");
    expect(describeUploadError(new MediaUploadCancelledError())).toBe("Yükleme iptal edildi.");
    expect(describeUploadError(httpError(500))).toContain("HTTP 500");
  });
});
