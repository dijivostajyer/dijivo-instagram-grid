import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * B7 #10: service role / secret anahtarı yalnız SUNUCUDA kalır. Statik tarama (derleme çıktısına bakmaz):
 *  - Gizli env adlarını okuyan hiçbir dosya "use client" olmamalı veya src/components, src/hooks altında olmamalı.
 *  - "use client" dosyalarından (geçişli) erişilen hiçbir dosya gizli env adını okumamalı.
 *  - NEXT_PUBLIC_ önekli bir gizli/servis anahtarı adı olmamalı; next.config.js env ile gizli değer yaymamalı.
 */
const ROOT = path.resolve(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");
// Yalnız env OKUMASI sayılır (process.env.X / env.X / env["X"]); kullanıcıya gösterilen metindeki değişken ADI sayılmaz.
const SECRET_NAMES = /(?:process\.env|\benv)\s*(?:\?\.|\.|\[\s*["'])\s*(?:SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY|INSTAGRAM_PROVIDER_API_KEY|INSTAGRAM_APIFY_TOKEN|BACKUP_CRON_SECRET)\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

const files = walk(SRC);
const text = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));
const isClient = (f: string) => /^\s*(?:\/\*[\s\S]*?\*\/\s*)?["']use client["']/.test(text.get(f)!.replace(/^﻿/, ""));

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = path.join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (text.has(candidate)) return candidate;
  }
  return null;
}

function importsOf(file: string): string[] {
  const out: string[] = [];
  for (const m of text.get(file)!.matchAll(/(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
    const resolved = resolveImport(file, m[1] ?? m[2]);
    if (resolved) out.push(resolved);
  }
  return out;
}

describe("gizli anahtarlar yalnız sunucuda", () => {
  const secretFiles = files.filter((f) => SECRET_NAMES.test(text.get(f)!));

  it("gizli env adlarını okuyan dosyalar bulunur (tarama boş değil)", () => {
    expect(secretFiles.length).toBeGreaterThanOrEqual(3); // SUPABASE_SECRET_KEY artık yalnız server-supabase-target.ts ve bootstrap uçlarında okunur
  });

  it("gizli env adı okuyan hiçbir dosya 'use client' değildir ve components/hooks altında değildir", () => {
    const offenders = secretFiles.filter((f) => isClient(f) || /[\\/]src[\\/](components|hooks)[\\/]/.test(f));
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it("'use client' dosyalarından GEÇİŞLİ olarak erişilen hiçbir dosya gizli env adı okumaz", () => {
    const seen = new Set<string>();
    const leaks: string[] = [];
    const visit = (file: string, chain: string[]) => {
      if (seen.has(file)) return;
      seen.add(file);
      if (SECRET_NAMES.test(text.get(file)!)) leaks.push([...chain, file].map((f) => path.relative(ROOT, f)).join(" → "));
      for (const next of importsOf(file)) visit(next, [...chain, file]);
    };
    for (const file of files.filter(isClient)) visit(file, []);
    expect(leaks).toEqual([]);
  });

  it("NEXT_PUBLIC_ önekli gizli/servis anahtarı adı yok (kaynak, .env.example, next.config.js)", () => {
    const sources = [...files.map((f) => text.get(f)!), readFileSync(path.join(ROOT, ".env.example"), "utf8"), readFileSync(path.join(ROOT, "next.config.js"), "utf8")];
    for (const source of sources) {
      expect(source).not.toMatch(/NEXT_PUBLIC_[A-Z0-9_]*(SECRET|SERVICE_ROLE|API_KEY_PRIVATE)/);
    }
  });

  it("next.config.js `env:` ile gizli değer tarayıcıya yaymaz", () => {
    const config = readFileSync(path.join(ROOT, "next.config.js"), "utf8");
    expect(config).not.toMatch(/\benv\s*:\s*\{[^}]*(SECRET|SERVICE_ROLE)/);
  });

  it("route.ts, hata ve log çıktılarında gizli env değerini veya anahtar öneklerini yazmaz", () => {
    const route = text.get(path.join(SRC, "app", "api", "auth", "bootstrap", "route.ts"))!;
    expect(route).not.toMatch(/console\.\w+\([^)]*process\.env/);
    expect(route).not.toMatch(/sb_secret_/);
  });
});
