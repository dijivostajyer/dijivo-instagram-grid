import { describe, expect, it } from "vitest";

import { isInstagramPostUrl } from "./reel-media";
import { httpUrlOrUndefined } from "./safe-url";

describe("httpUrlOrUndefined: <a href> için yalnız http(s)", () => {
  it("geçerli http/https bağlantıyı DEĞİŞTİRMEDEN döner", () => {
    expect(httpUrlOrUndefined("https://www.instagram.com/p/abc/")).toBe("https://www.instagram.com/p/abc/");
    expect(httpUrlOrUndefined("http://example.com/x?y=1#z")).toBe("http://example.com/x?y=1#z");
    expect(httpUrlOrUndefined("  https://example.com  ")).toBe("https://example.com");
  });

  it("tehlikeli şemaları reddeder (javascript:, data:, vbscript:, blob:, file:) — büyük/küçük harf ve boşluk/satır sonu hileleri dahil", () => {
    for (const bad of [
      "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "\tjavascript:alert(1)",
      "javascript://instagram.com/p/x%0Aalert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "blob:https://x/uuid", "file:///etc/passwd",
    ]) expect(httpUrlOrUndefined(bad), bad).toBeUndefined();
  });

  it("geçersiz/boş/dize olmayan girdileri reddeder", () => {
    for (const bad of [undefined, null, 5, {}, [], "", "   ", "not a url", "//example.com", "/relative/path"]) expect(httpUrlOrUndefined(bad as unknown)).toBeUndefined();
  });
});

describe("isInstagramPostUrl: protokol sıkılaştırması (B9-C)", () => {
  it("http(s) Instagram gönderi bağlantıları hâlâ kabul edilir", () => {
    expect(isInstagramPostUrl("https://www.instagram.com/reel/abc/")).toBe(true);
    expect(isInstagramPostUrl("http://instagram.com/p/abc/")).toBe(true);
  });
  it("ana makine adı eşleşse bile http(s) dışı şema reddedilir (javascript://instagram.com/p/...)", () => {
    expect(isInstagramPostUrl("javascript://instagram.com/p/%0Aalert(1)")).toBe(false);
    expect(isInstagramPostUrl("data://instagram.com/p/x")).toBe(false);
    expect(isInstagramPostUrl("ftp://instagram.com/p/x")).toBe(false);
  });
});
