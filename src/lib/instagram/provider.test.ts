import { afterEach, describe, expect, it, vi } from "vitest";

import { ApifyInstagramProvider } from "./apify";
import { BrightDataInstagramProvider } from "./brightdata";
import { createInstagramProvider } from "./provider";

afterEach(() => vi.unstubAllEnvs());

describe("Instagram provider yapılandırması", () => {
  it("sağlayıcı veya anahtar yoksa mock yerine null döner", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "");
    vi.stubEnv("INSTAGRAM_PROVIDER_API_KEY", "");
    expect(createInstagramProvider()).toBeNull();
  });

  it("bilinmeyen sağlayıcıyı sahte veri üretmeden reddeder", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "bilinmeyen");
    vi.stubEnv("INSTAGRAM_PROVIDER_API_KEY", "secret-degil");
    expect(createInstagramProvider()).toBeNull();
  });

  it("brightdata için yalnız server-side anahtar ve dataset kimliğiyle provider oluşturur", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "brightdata");
    vi.stubEnv("INSTAGRAM_PROVIDER_API_KEY", "secret-degil");
    vi.stubEnv("INSTAGRAM_PROFILE_DATASET_ID", "gd_test");
    expect(createInstagramProvider()).toBeInstanceOf(BrightDataInstagramProvider);
  });

  it("brightdata anahtarı yoksa null döner", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "brightdata");
    vi.stubEnv("INSTAGRAM_PROVIDER_API_KEY", "");
    vi.stubEnv("INSTAGRAM_PROFILE_DATASET_ID", "gd_test");
    expect(createInstagramProvider()).toBeNull();
  });

  it("apify için ayrı token değişkeniyle provider oluşturur; Bright Data anahtarı gerekmez", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "apify");
    vi.stubEnv("INSTAGRAM_PROVIDER_API_KEY", "");
    vi.stubEnv("INSTAGRAM_APIFY_TOKEN", "secret-degil");
    expect(createInstagramProvider()).toBeInstanceOf(ApifyInstagramProvider);
  });

  it("apify token yoksa veya Actor kimliği geçersizse null döner", () => {
    vi.stubEnv("INSTAGRAM_PROVIDER", "apify");
    vi.stubEnv("INSTAGRAM_APIFY_TOKEN", "");
    expect(createInstagramProvider()).toBeNull();
    vi.stubEnv("INSTAGRAM_APIFY_TOKEN", "secret-degil");
    vi.stubEnv("INSTAGRAM_APIFY_ACTOR", "https://evil.example/x");
    expect(createInstagramProvider()).toBeNull();
  });
});
