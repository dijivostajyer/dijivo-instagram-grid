/**
 * Sunucu açılış koruması: EXPECTED_SUPABASE_PROJECT_REF tanımlıysa (veya APP_ENV=staging) hedef proje
 * uyuşmuyorsa uygulama BAŞLAMAZ (yanlış Supabase projesine sessizce bağlanmaz). Değer loglanmaz.
 * Koruma kapalıysa (ref ve APP_ENV tanımsız) davranış değişmez.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "edge") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { serverTargetBlockReason } = await import("./lib/server-supabase-target");
  const reason = serverTargetBlockReason(process.env);
  if (reason) throw new Error(`Supabase hedef koruması: başlatma durduruldu (${reason}).`);
}
