import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Next.js (App Router) `route.ts` dosyaları YALNIZ HTTP yöntemlerini ve belirli yapılandırma değerlerini export edebilir;
 * başka bir export `next build` tip denetiminde HATA verir ("Property 'X' is incompatible with index signature") —
 * `tsc --noEmit` ve vitest bunu YAKALAMAZ. (B8'de bir üretim derlemesinde bulundu: süre sınırı sabitleri route.ts'den
 * export edilmişti.) Bu test aynı sınıf hatayı derlemeden önce yakalar.
 */
const API_DIR = __dirname;
const ALLOWED = new Set([
  "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS",
  "runtime", "dynamic", "dynamicParams", "revalidate", "fetchCache", "maxDuration", "preferredRegion", "generateStaticParams",
]);

function routeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) routeFiles(full, out);
    else if (entry === "route.ts" || entry === "route.tsx") out.push(full);
  }
  return out;
}

function exportedNames(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) names.push(m[1]);
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) names.push(...m[1].split(",").map((n) => n.trim().split(/\s+as\s+/).pop()!).filter(Boolean));
  return names;
}

describe("Next.js route dosyalarının export'ları", () => {
  const files = routeFiles(API_DIR);

  it("tarama boş değil (tüm api route dosyaları bulunur)", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("hiçbir route.ts izin verilmeyen bir değer export etmez (üretim derlemesini kırar)", () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const name of exportedNames(readFileSync(file, "utf8"))) {
        if (!ALLOWED.has(name)) offenders.push(`${path.relative(API_DIR, file)} → export ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("export'u yalnız tür olan (type/interface) bildirimler izinlidir; testler bu denetimin dışındadır", () => {
    for (const file of files) expect(/\.test\./.test(file)).toBe(false);
  });
});
