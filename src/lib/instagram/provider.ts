import type { InstagramProvider } from "./types";
import { BrightDataInstagramProvider } from "./brightdata";
import { ApifyInstagramProvider, normalizeActorId } from "./apify";

/**
 * Instagram provider interface'i.
 * Gerçek provider implementation'ları bu interface'i implement eder.
 * Yapılandırılmamış durumda asla mock/sahte profil dönülmez.
 *
 * Seçim `INSTAGRAM_PROVIDER` ile yapılır. Her sağlayıcının anahtarı ayrı
 * değişkende durur; böylece sağlayıcı değiştirmek diğerinin ayarını silmez:
 *  - brightdata: INSTAGRAM_PROVIDER_API_KEY + INSTAGRAM_PROFILE_DATASET_ID
 *  - apify:      INSTAGRAM_APIFY_TOKEN (+ isteğe bağlı INSTAGRAM_APIFY_ACTOR)
 */
export function createInstagramProvider(): InstagramProvider | null {
  const providerType = process.env.INSTAGRAM_PROVIDER?.trim().toLowerCase();
  if (!providerType) return null;

  if (providerType === "brightdata") {
    const apiKey = process.env.INSTAGRAM_PROVIDER_API_KEY?.trim();
    if (!apiKey) return null;
    const datasetId = process.env.INSTAGRAM_PROFILE_DATASET_ID?.trim();
    if (!datasetId) {
      console.error("[instagram] Bright Data profil dataset yapılandırması eksik.");
      return null;
    }
    return new BrightDataInstagramProvider({ apiKey, datasetId });
  }

  if (providerType === "apify") {
    const token = process.env.INSTAGRAM_APIFY_TOKEN?.trim();
    if (!token) {
      console.error("[instagram] Apify token yapılandırması eksik.");
      return null;
    }
    const actorId = normalizeActorId(process.env.INSTAGRAM_APIFY_ACTOR);
    if (!actorId) {
      console.error("[instagram] Apify Actor kimliği geçersiz (beklenen: sahip~ad).");
      return null;
    }
    return new ApifyInstagramProvider({ token, actorId });
  }

  // Yeni sağlayıcılar burada açıkça eklenir. Her implementation yalnız
  // server-side ortam değişkenlerinden anahtar almalı ve raw response'u
  // normalize katmanından önce tarayıcıya asla göndermemelidir.
  console.warn("[instagram] Desteklenmeyen provider yapılandırması", { providerType });
  return null;
}

