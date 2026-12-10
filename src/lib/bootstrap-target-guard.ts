/**
 * Hedef proje koruması (bootstrap ve sahiplik tamamlama uçları ortak kullanır): yalnız EXPECTED_SUPABASE_PROJECT_REF ile
 * belirtilen projeye karşı çalışılır. Ref eksik/geçersizse, SUPABASE_URL `<ref>.supabase.co` değilse veya
 * NEXT_PUBLIC_SUPABASE_URL aynı host'u göstermiyorsa neden kodu döner (fail-closed). Anahtar/URL değeri DÖNMEZ.
 */
const PROJECT_REF_PATTERN = /^[a-z0-9]{20}$/;

function projectHost(value: string | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.hostname;
}

export function bootstrapTargetGuardReason(env: NodeJS.ProcessEnv = process.env): string | null {
  const ref = env.EXPECTED_SUPABASE_PROJECT_REF?.trim();
  if (!ref) return "expected_ref_missing";
  if (!PROJECT_REF_PATTERN.test(ref)) return "expected_ref_invalid";
  const serverHost = projectHost(env.SUPABASE_URL);
  if (!serverHost) return "server_url_invalid";
  if (serverHost !== `${ref}.supabase.co`) return "server_url_ref_mismatch";
  const publicHost = projectHost(env.NEXT_PUBLIC_SUPABASE_URL);
  if (!publicHost) return "public_url_invalid";
  if (publicHost !== serverHost) return "public_url_mismatch";
  return null;
}
