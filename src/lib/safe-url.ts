/**
 * Kullanıcı/sağlayıcı kaynaklı bir bağlantıyı `<a href>` olarak çizmeden önce protokolünü doğrular.
 * Yalnız http(s) kabul edilir; `javascript:`, `data:`, `vbscript:`, `blob:` vb. reddedilir (undefined döner).
 * Geçerli http(s) bağlantı DEĞİŞTİRİLMEDEN (aynı dize) döner.
 */
export function httpUrlOrUndefined(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}
