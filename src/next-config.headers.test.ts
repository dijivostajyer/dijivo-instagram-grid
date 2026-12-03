import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

type HeaderRule = { source: string; headers: Array<{ key: string; value: string }> };
const require = createRequire(import.meta.url);
const config = require("../next.config.js") as { basePath: string; headers?: () => Promise<HeaderRule[]> };

// Next.js'in kendi yönlendirme eşleyicisi (path-to-regexp) ile gerçek `source` eşleşmesi doğrulanır.
const { pathToRegexp } = require("next/dist/compiled/path-to-regexp") as { pathToRegexp: (path: string) => RegExp };
function matches(source: string, pathname: string): boolean {
  return pathToRegexp(source).test(pathname);
}
const headerFor = (rules: HeaderRule[], pathname: string, key: string) =>
  rules.filter((rule) => matches(rule.source, pathname)).flatMap((rule) => rule.headers).find((header) => header.key === key)?.value;

describe("next.config.js headers: Referrer-Policy", () => {
  it("/share/* için Referrer-Policy: no-referrer", async () => {
    const rules = await config.headers!();
    for (const path of ["/share/abc123", "/share/abc123/", "/share/abc123/ek"]) {
      expect(headerFor(rules, path, "Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("diğer sayfalar ve API yolları etkilenmez (global davranış değişmedi)", async () => {
    const rules = await config.headers!();
    for (const path of ["/", "/api/shares", "/api/shares/abc123", "/api/calendar/config", "/sharex/abc", "/shared/abc"]) {
      expect(headerFor(rules, path, "Referrer-Policy")).toBeUndefined();
    }
  });

  it("yalnız tek kural var, başka güvenlik başlığı silinmedi/eklenmedi ve basePath korunur", async () => {
    const rules = await config.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0].headers).toEqual([{ key: "Referrer-Policy", value: "no-referrer" }]);
    expect(typeof config.basePath).toBe("string");
  });
});
