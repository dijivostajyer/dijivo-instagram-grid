import { describe, expect, it } from "vitest";

import { redactSensitiveText, safeErrorDetails, safeErrorMessage } from "./log-redaction";

// Sentetik değerler; gerçek token değildir.
const TOKEN = "abc123";
const LONG = "zq9fixture7token";

describe("redactSensitiveText: yol ve parametre maskeleme", () => {
  it.each([
    ["/share/abc123", "/share/[REDACTED]"],
    ["GET https://app.test/grid/share/abc123 başarısız", "GET https://app.test/grid/share/[REDACTED] başarısız"],
    ["/api/shares/abc123", "/api/shares/[REDACTED]"],
    ["/api/shares/abc123/feedback", "/api/shares/[REDACTED]/feedback"],
    ["shares/abc123/file.jpg", "shares/[REDACTED]/file.jpg"],
    ["storage:shares/abc123/0-x.png okunamadı", "storage:shares/[REDACTED]/0-x.png okunamadı"],
    ["media/11111111-1111-4111-8111-111111111111/0-a.mp4", "media/[REDACTED]/0-a.mp4"],
  ])("%s", (input, expected) => {
    const output = redactSensitiveText(input);
    expect(output).toBe(expected);
    expect(output).not.toContain(TOKEN);
  });

  it.each(["token", "signature", "sig", "access_token", "apikey", "TOKEN"])("?%s=… değeri maskelenir, parametre adı kalır", (name) => {
    for (const url of [`https://x.test/p?${name}=${LONG}`, `https://x.test/p?a=1&${name}=${LONG}&b=2`]) {
      const output = redactSensitiveText(url);
      expect(output).not.toContain(LONG);
      expect(output).toContain(`${name}=[REDACTED]`);
    }
    expect(redactSensitiveText(`https://x.test/p?a=1&${name}=${LONG}&b=2`)).toContain("&b=2"); // diğer parametreler korunur
  });

  it("signed URL: yol içindeki token ve token/signature sorgusu birlikte maskelenir", () => {
    const url = `https://proj.supabase.co/storage/v1/object/sign/share-images/shares/${TOKEN}/0-a.png?token=${LONG}.part2.part3`;
    const output = redactSensitiveText(`Hata: ${url}`);
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(LONG);
    expect(output).not.toContain("part2");
    expect(output).toContain("/storage/v1/object/sign/share-images/shares/[REDACTED]/0-a.png");
  });

  it("Authorization: Bearer … ve çıplak Bearer maskelenir", () => {
    const output = redactSensitiveText(`Authorization: Bearer ${LONG}.pay.sig ve bearer ${LONG}`);
    expect(output).not.toContain(LONG);
    expect(output).toMatch(/Authorization: Bearer \[REDACTED\]/);
  });

  it("Postgres benzersizlik hatasındaki Key (token)=(…) maskelenir, kod ve kısıt adı korunur", () => {
    const output = redactSensitiveText(`duplicate key value violates unique constraint "share_snapshots_pkey" Key (token)=(${LONG}) already exists`);
    expect(output).not.toContain(LONG);
    expect(output).toContain("duplicate key value violates unique constraint");
    expect(output).toContain("share_snapshots_pkey");
  });

  it("çıktının hiçbir bölümü tokenı (tam veya kısmi) içermez", () => {
    const secret = "k7m2p9x4qv";
    const output = redactSensitiveText(`/share/${secret} /api/shares/${secret}/x shares/${secret}/a.jpg ?token=${secret} Bearer ${secret}`);
    for (let size = 4; size <= secret.length; size += 1) {
      for (let start = 0; start + size <= secret.length; start += 1) {
        expect(output).not.toContain(secret.slice(start, start + size));
      }
    }
  });

  it("normal dosya yolları ve teşhis bilgisi bozulmaz", () => {
    for (const text of [
      "ENOENT: no such file or directory, open '/home/u/grid-backups/backup-2026.zip'",
      "workspace-media/user-1/brand-1/img.png",
      "media/photos/a.jpg",
      "/api/calendar/items?brandId=b1&projectId=p1",
      "Takvim kayıtları okunamadı. code=PGRST116 status=500",
      "share-images bucket'ı bulunamadı",
      "/api/shares",
    ]) {
      expect(redactSensitiveText(text)).toBe(text);
    }
  });

  it("idempotent: ikinci kez maskelemek çıktıyı değiştirmez", () => {
    const once = redactSensitiveText(`/share/${TOKEN}?token=${LONG} Bearer ${LONG}`);
    expect(redactSensitiveText(once)).toBe(once);
  });

  it("metin olmayan girdide ve bozuk URL'de exception üretmez", () => {
    for (const bad of [undefined, null, 42, {}, [], Symbol("x"), "%E0%A4%A", "http://[::1", "?token=", "/share/", "shares//"]) {
      expect(() => redactSensitiveText(bad)).not.toThrow();
    }
    expect(redactSensitiveText("http://[::1 /share/abc123")).not.toContain("abc123");
  });
});

describe("safeErrorDetails / safeErrorMessage", () => {
  it("Error: ad ve kod korunur, mesaj maskelenir, ham nesne/stack dönmez", () => {
    const error = Object.assign(new Error(`Object not found shares/${TOKEN}/0-a.png ?token=${LONG}`), { code: "404" });
    const details = safeErrorDetails(error);
    expect(details).toEqual({ name: "Error", message: "Object not found shares/[REDACTED]/0-a.png ?token=[REDACTED]", code: "404" });
    expect(JSON.stringify(details)).not.toContain(TOKEN);
    expect(JSON.stringify(details)).not.toContain(LONG);
    expect(Object.keys(details)).not.toContain("stack");
  });

  it("Supabase/Storage tarzı düz hata nesnesi desteklenir", () => {
    const details = safeErrorDetails({ name: "StorageApiError", message: `The resource /share/${TOKEN} was not found`, code: "PGRST" });
    expect(details.name).toBe("StorageApiError");
    expect(details.message).toBe("The resource /share/[REDACTED] was not found");
    expect(details.code).toBe("PGRST");
  });

  it("beklenmeyen değerlerde güvenli varsayılana düşer ve fırlatmaz", () => {
    const hostile = { get message(): string { throw new Error("boom"); } };
    expect(() => safeErrorDetails(hostile)).not.toThrow();
    expect(safeErrorMessage(hostile)).toBeTypeOf("string");
    expect(safeErrorMessage(null)).toBe("bilinmeyen hata");
    expect(safeErrorMessage(undefined, "yok")).toBe("yok");
    expect(safeErrorMessage(`GET /share/${TOKEN} failed`)).toBe("GET /share/[REDACTED] failed");
    expect(safeErrorMessage(12345)).toBe("bilinmeyen hata");
  });

  it("orijinal hata nesnesini DEĞİŞTİRMEZ (kullanıcıya dönen hata aynı kalır)", () => {
    const error = new Error(`/share/${TOKEN}`);
    safeErrorMessage(error);
    expect(error.message).toBe(`/share/${TOKEN}`);
  });
});
