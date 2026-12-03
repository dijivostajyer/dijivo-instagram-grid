import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { guardedSupabaseSecret, guardedSupabaseUrl, serverTargetBlockReason } from "./server-supabase-target";

const REF = "yprmrkvikhijxznwvjni";
const base = {
  SUPABASE_URL: `https://${REF}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`,
  SUPABASE_SECRET_KEY: "k",
} as unknown as NodeJS.ProcessEnv;

describe("server-supabase-target", () => {
  it("koruma kapalıyken (ref ve APP_ENV yok) değerleri aynen döndürür", () => {
    const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SECRET_KEY: "k" } as unknown as NodeJS.ProcessEnv;
    expect(guardedSupabaseUrl(env)).toBe("https://x.supabase.co");
    expect(guardedSupabaseSecret(env)).toBe("k");
  });
  it("ref eşleşiyorsa değerleri döndürür", () => {
    const env = { ...base, EXPECTED_SUPABASE_PROJECT_REF: REF } as NodeJS.ProcessEnv;
    expect(serverTargetBlockReason(env)).toBeNull();
    expect(guardedSupabaseUrl(env)).toBe(base.SUPABASE_URL);
    expect(guardedSupabaseSecret(env)).toBe("k");
  });
  it("başka proje URL'sinde url ve secret tanımsız sayılır", () => {
    const env = { ...base, SUPABASE_URL: "https://ydiwvebwqbftxqkxrtls.supabase.co", EXPECTED_SUPABASE_PROJECT_REF: REF } as NodeJS.ProcessEnv;
    expect(guardedSupabaseUrl(env)).toBeUndefined();
    expect(guardedSupabaseSecret(env)).toBeUndefined();
  });
  it("NEXT_PUBLIC_SUPABASE_URL farklı projeyse engeller", () => {
    const env = { ...base, NEXT_PUBLIC_SUPABASE_URL: "https://ydiwvebwqbftxqkxrtls.supabase.co", EXPECTED_SUPABASE_PROJECT_REF: REF } as NodeJS.ProcessEnv;
    expect(guardedSupabaseUrl(env)).toBeUndefined();
  });
  it("APP_ENV=staging ve ref yoksa fail-closed", () => {
    const env = { ...base, APP_ENV: "staging" } as NodeJS.ProcessEnv;
    expect(serverTargetBlockReason(env)).toBe("expected_ref_missing");
    expect(guardedSupabaseSecret(env)).toBeUndefined();
  });
});

describe("SUPABASE_URL/SECRET doğrudan okunmaz", () => {
  const SRC = path.resolve(__dirname, "..");
  const ALLOWED = new Set(["server-supabase-target.ts", "bootstrap-target-guard.ts"]);
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const e of readdirSync(dir)) {
      const full = path.join(dir, e);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.(ts|tsx)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(full);
    }
    return out;
  };
  it("yalnız bootstrap uçları ve yardımcı doğrudan okur", () => {
    const re = /(?:process\.env|\benv)\s*(?:\?\.|\.)\s*SUPABASE_(?:URL|SECRET_KEY)\b/;
    const offenders = walk(SRC)
      .filter((f) => !ALLOWED.has(path.basename(f)) && !f.includes(`${path.sep}auth${path.sep}bootstrap${path.sep}`))
      .filter((f) => re.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});
