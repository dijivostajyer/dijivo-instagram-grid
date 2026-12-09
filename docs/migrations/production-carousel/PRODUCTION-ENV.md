# Vercel Production ortam değişkenleri (HAZIRLIK — Vercel'e hiçbir şey eklenmedi)

Proje: `dijivo-instagram-grid` (team Dijivo). Hedef kapsam: **Production**. Preview değişkenlerine (staging, dal `feature/revizyon-r2-video-yukleme`) dokunulmaz. Değerler bu belgeye yazılmaz. Staging anahtarı production'a kopyalanmaz.

| Değişken | Tür / kapsam | Değer kaynağı | Not |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Plain, Production | `https://ydiwvebwqbftxqkxrtls.supabase.co` | **Build zamanı**; değişirse yeniden build/deploy |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Production | Production projesi → Settings → API (publishable/anon) | **Build zamanı**; tarayıcıya gömülür (genel anahtar) |
| `SUPABASE_URL` | Plain, Production | Aynı proje URL'si | Çalışma zamanı |
| `SUPABASE_SECRET_KEY` | **Sensitive**, Production | Production projesi → Settings → API (secret/service_role) | Yalnız sunucu; loglanmaz |
| `EXPECTED_SUPABASE_PROJECT_REF` | Plain, Production | `ydiwvebwqbftxqkxrtls` | Hedef korumasını açar; olmazsa koruma kapalı kalır |
| `SUPABASE_SHARE_BUCKET` | Plain, Production | `share-images` | Production'da bucket'ın var olduğu doğrulanmalı |
| `SUPABASE_SHARE_MEDIA_BUCKET` | Plain, Production | `share-media` | aynı |
| `SUPABASE_WORKSPACE_MEDIA_BUCKET` | Plain, Production | `workspace-media` | aynı |
| `SHARE_TTL_DAYS` | İsteğe bağlı | karar | Boşsa kod varsayılanı |
| `NEXT_PUBLIC_MAX_VIDEO_MB` | İsteğe bağlı | karar (≤ 100) | Build zamanı |
| `INSTAGRAM_PROVIDER`, `INSTAGRAM_PROVIDER_API_KEY`, `INSTAGRAM_PROFILE_DATASET_ID` | Gerekirse (Sensitive anahtar) | Sağlayıcı hesabı | Yoksa profil içe aktarma kontrollü 503 verir |
| `INSTAGRAM_APIFY_TOKEN`, `INSTAGRAM_APIFY_ACTOR` | `INSTAGRAM_PROVIDER=apify` ise (Sensitive token) | Apify hesabı | Token yoksa kontrollü 503; Actor boşsa `apify~instagram-profile-scraper` |
| `BACKUP_DIR`, `BACKUP_CRON_SECRET` | Yalnız cPanel/kalıcı diskli ortam | — | Vercel'de kalıcı disk yok; uygulama içi yedek orada kullanılamaz |

Koyulmayacaklar: `APP_ENV=staging` (production'da asla), `NEXT_PUBLIC_BASE_PATH` (Vercel kökünde boş; `/grid` yalnız cPanel alt dizin dağıtımı içindir — bu değer yanlış girilirse tüm yollar bozulur).

Ön koşullar (production Supabase'de elle doğrulanacak): üç bucket mevcut ve private; auth ayarları (site URL, redirect URL'leri production alan adı); bootstrap/yönetici hesabı durumu.
Giriş sırası: önce ref ve URL'ler, sonra anahtarlar; ardından **yeni build** (NEXT_PUBLIC değişkenleri build'e gömüldüğü için env'den sonra deploy şart). Girişten sonra `filter_project_envs` ile adlar/kapsamlar (değer değil) doğrulanır.
