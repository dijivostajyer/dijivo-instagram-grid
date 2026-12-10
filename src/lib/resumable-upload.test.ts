import { describe, expect, it } from "vitest";

import { describeUploadError, isDuplicateObjectError, MediaUploadCancelledError, shouldRetryUpload } from "./resumable-upload";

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

  it("'nesne zaten var' 409'u tanınır ve yeniden denenmez; offset uyuşmazlığı 409'u denenmeye devam eder", () => {
    const duplicate = httpError(409, '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}');
    expect(isDuplicateObjectError(duplicate)).toBe(true);
    expect(shouldRetryUpload(duplicate)).toBe(false);
    expect(isDuplicateObjectError(httpError(409, "conflict: offset mismatch"))).toBe(false);
    expect(shouldRetryUpload(httpError(409, "conflict: offset mismatch"))).toBe(true);
    // Gövdede "already exists" geçse de durum 409 değilse çakışma sayılmaz.
    expect(isDuplicateObjectError(httpError(403, "The resource already exists"))).toBe(false);
    expect(isDuplicateObjectError(new Error("network"))).toBe(false);
    expect(isDuplicateObjectError(null)).toBe(false);
  });
});
