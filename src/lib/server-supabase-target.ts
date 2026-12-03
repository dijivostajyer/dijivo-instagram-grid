/**
 * Sunucu tarafı Supabase hedef koruması (service-role kullanan TÜM uçlar ve kütüphaneler ortak kullanır).
 *
 * Koruma, EXPECTED_SUPABASE_PROJECT_REF tanımlıysa (veya APP_ENV=staging ise zorunlu olarak) etkindir.
 * Etkinken SUPABASE_URL `<ref>.supabase.co` değilse ya da NEXT_PUBLIC_SUPABASE_URL aynı projeyi göstermiyorsa
 * URL ve secret "tanımsız" sayılır; çağıranlar mevcut "yapılandırılmamış" yoluna düşer (fail-closed).
 * Koruma etkin değilse davranış değişmez (geriye dönük uyumluluk). Anahtar/URL değeri loglanmaz.
 */
import { bootstrapTargetGuardReason } from "./bootstrap-target-guard";

export function serverTargetGuardActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.EXPECTED_SUPABASE_PROJECT_REF?.trim()) || env.APP_ENV?.trim().toLowerCase() === "staging";
}

/** Koruma etkin ve hedef uyuşmuyorsa neden kodu; aksi halde null. */
export function serverTargetBlockReason(env: NodeJS.ProcessEnv = process.env): string | null {
  return serverTargetGuardActive(env) ? bootstrapTargetGuardReason(env) : null;
}

export function guardedSupabaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return serverTargetBlockReason(env) ? undefined : env.SUPABASE_URL;
}

export function guardedSupabaseSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return serverTargetBlockReason(env) ? undefined : env.SUPABASE_SECRET_KEY;
}
