import { describe, expect, it } from "vitest";

import { BOOTSTRAP_CODES, BOOTSTRAP_STAY_ON_FORM_CODES } from "./bootstrap-codes";

describe("bootstrap yanıt kodları: sunucu ↔ istemci sözleşmesi", () => {
  it("kod değerleri benzersizdir ve BOOTSTRAP_ önekini taşır", () => {
    const values = Object.values(BOOTSTRAP_CODES);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) expect(value).toMatch(/^BOOTSTRAP_[A-Z_]+$/);
  });

  it("istemcinin 'formda kal' listesi yalnız tanımlı kodlardan oluşur ve OWNER_EXISTS'i İÇERMEZ (o durumda giriş formuna geçilir)", () => {
    const values: readonly string[] = Object.values(BOOTSTRAP_CODES);
    for (const code of BOOTSTRAP_STAY_ON_FORM_CODES) expect(values).toContain(code);
    expect(BOOTSTRAP_STAY_ON_FORM_CODES).not.toContain(BOOTSTRAP_CODES.OWNER_EXISTS);
    expect(BOOTSTRAP_STAY_ON_FORM_CODES).toEqual([BOOTSTRAP_CODES.IN_PROGRESS, BOOTSTRAP_CODES.CONFLICT]);
  });
});
