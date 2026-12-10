# Dijivo Kurulum Rehberi

Bu dosya, Dijivo Instagram Grid Preview Tool projesini yerel ve production ortamlarında kurulum ve çalışması için gereken adımları içerir.

## İçindekiler

1. [Proje Hakkında](#proje-hakkinda)
2. [Ön Gereksinimler](#on-gereksinimler)
3. [Yerel Geliştirme Kurulumu](#yerel-gelistirme-kurulumu)
4. [Çevre Değişkenleri](#cevre-degiskenleri)
5. [Supabase Entegrasyonu](#supabase-entegrasyonu)
6. [Migration Olarak Çıkmak Istenedigini Unutmayin](#migration-olarak-cikmak-isteneyni-unutmayin)
7. [Test ve Doğrulama](#test-ve-dogrulama)
8. [Production Deployment](#production-deployment)

---

## Proje Hakkında

Dijivo, Instagram profil grid görünümünü planlamanızı ve A4 PDF/JPG olarak dışa aktarmanızı sağlayan bir araçtır. Mevcut ve planlanan içerikleri tek bir 3 sütunlu gridde göstererek, müşterilere göndermeden önce içeriklerin kapaklarını kontrol etmenizi sağlar.

**Kapsam:**
- Ay/Hafta/Gün takvim görünümleri ile içerik planlama
- Post/Reel/Story/Not/Görev türleri
- Sürükle-bırak ile sıralama, düzenleme, silme
- Checklist yönetimi
- Grid Planner bağlantısı
- Dashboard: Bugünkü Plan, Yaklaşanlar
- Marka/projesi izolasyonu
- Supabase calendar persistence

**Kapsam Dışı (Kaldırılmıştır):**
- Bildirim sistemi ve hatırlatmalar
- Push notification altyapısı
- Reminder dispatch mekanizmaları
- Tüm notification/reminder türleri ve UI bileşenleri

---

## Ön Gereksinimler

- **Node.js**: Next.js 15 için >= 18.18; CI ve test ortamı (jsdom 30) için **Node 24.15 veya üzeri (24.x)** önerilir. Production sunucusunda da Node çalışma ortamı gerekir (bkz. [Production Deployment](#production-deployment)).
- **npm** >= 9.x
- **Git** >= 2.x
- **Supabase** projesi (production persistence için opsiyonel — takvim kalıcılığı için ihtiyaç duyulabilir; yoksa localStorage fallback ile çalışır)

---

## Yerel Geliştirme Kurulumu

```bash
# 1. Depoyu klonlayın
git clone https://github.com/<kullanici>/dijivo-instagram-grid.git
cd dijivo-instagram-grid

# 2. Bağımlılıkları yükleyin
npm install

# 3. Geliştirme sunucusunu başlatın
npm run dev
```

Uygulama `http://localhost:3000` adresinde çalışır.

---

## Çevre Değişkenleri

`.env.example` dosyası şablonu içerir:

```env
# Supabase (opsiyonel - yoksa local fallback kullanılır)
SUPABASE_URL=
SUPABASE_SECRET_KEY=
```

**Not:** Supabase yapılandırılmamışsa, tüm takvim verileri localStorage fallback ile çalışır. Production için Supabase yapılandırması önerilir.

### Build zamanı ve runtime değişkenleri

`NEXT_PUBLIC_*` değişkenleri `npm run build` sırasında pakete **gömülür** (sunucu route'larına dahil). Build'den sonra değiştirilmeleri etkisizdir; değiştirirseniz **yeniden build** alın. Diğer değişkenler sunucu başlarken okunur; değişince uygulamayı yeniden başlatmak yeterlidir.

| Değişken | Ne zaman okunur | Not |
| --- | --- | --- |
| `NEXT_PUBLIC_BASE_PATH` | Build | `next.config.js` basePath'i belirler (cPanel'de `/grid`). |
| `NEXT_PUBLIC_SUPABASE_URL` | Build | Tarayıcıya gömülür; runtime `SUPABASE_URL` ile aynı proje olmalı. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Build | Public/anon anahtar; gizli değildir. |
| `SUPABASE_URL` | Runtime | Yalnız sunucu. |
| `SUPABASE_SECRET_KEY` | Runtime | Yalnız sunucu; asla `NEXT_PUBLIC_` yapılmaz. |
| `EXPECTED_SUPABASE_PROJECT_REF` | Runtime | Yanlış projeye bağlanmayı önleyen koruma (aşağıya bakın). |
| `SUPABASE_SHARE_BUCKET`, `SUPABASE_SHARE_MEDIA_BUCKET`, `SUPABASE_WORKSPACE_MEDIA_BUCKET`, `SHARE_TTL_DAYS` | Runtime | Sunucu tarafı. |
| `INSTAGRAM_PROVIDER`, `INSTAGRAM_PROVIDER_API_KEY`, `INSTAGRAM_PROFILE_DATASET_ID`, `INSTAGRAM_APIFY_TOKEN`, `INSTAGRAM_APIFY_ACTOR` | Runtime | Yalnız sunucu. |
| `BACKUP_DIR`, `BACKUP_CRON_SECRET` | Runtime | Yalnız sunucu. |
| `PORT`, `HOST` | Runtime | `server.js` tarafından okunur. |

**Önemli:** Build alınan ortamdaki `NEXT_PUBLIC_SUPABASE_URL`, çalışma anındaki `SUPABASE_URL` ile aynı Supabase projesini göstermelidir. Yanlış (ör. staging) değerle build alıp production'da çalıştırmak istemciyi yanlış projeye bağlar; public değişkenleri build'den önce doğru ayarlayın.

#### `EXPECTED_SUPABASE_PROJECT_REF`

Supabase proje adresindeki `<ref>` kısmıdır (`https://<ref>.supabase.co`, 20 küçük harf/rakam). Her ortamda o ortamın projesi için tanımlayın. `SUPABASE_URL` tam olarak `https://<ref>.supabase.co` olmalı ve `NEXT_PUBLIC_SUPABASE_URL` aynı host'u göstermelidir. Değer eksik, yanlış biçimli veya uyumsuzsa ilk kurulum ucu (`/api/auth/bootstrap`) 503 döner ve giriş ekranı yapılandırma hatası gösterir (fail-closed); mevcut oturumlar etkilenmez.

### Workspace giriş ve cross-device kalıcılığı

Grid workspace’i Supabase Auth ile korunur. `.env.local` ve deployment ortamına şunları ekleyin:

```env
NEXT_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<Supabase Publishable/anon key>
SUPABASE_WORKSPACE_MEDIA_BUCKET=workspace-media
```

`SUPABASE_SECRET_KEY` veya `service_role` anahtarını `NEXT_PUBLIC_` ile başlayan bir değişkene koymayın. Workspace CRUD ve Storage erişimi, tarayıcıdaki Auth oturumu ile RLS üzerinden yapılır.
`NEXT_PUBLIC_SUPABASE_ANON_KEY` adı Supabase'in public/anon API anahtarının teknik adıdır; **anonymous sign-in değildir**. Tarayıcıdaki uygulama yalnız e-posta + şifre ile `signInWithPassword` (ve oturum için `getSession`, `getUser`, `onAuthStateChange`, `signOut`) çağırır; **`signUp` çağrısı yoktur** (kaldırıldı). Kullanıcı hesabı yalnız sunucuda, `/api/auth/bootstrap` içinde Admin API ile oluşturulur (bkz. “İlk hesap ve teslim öncesi reset”).

1. Supabase Dashboard → Authentication → Sign In / Providers bölümünde **Email** sağlayıcısını etkinleştirin ve “User Signups” altındaki **Allow new users to sign up** anahtarını **kapalı** tutun (ayrıntı ve neden: “İlk hesap ve teslim öncesi reset”). Staging ve production ayrı Supabase projeleridir; bu ayarı her birinde ayrı yapın ve ayrı doğrulayın.
2. Yeni kurulumda `supabase/migrations/202610080002_create_workspace_persistence.sql` migration'ını SQL Editor’da çalıştırın. Daha önce bu migration uygulanmışsa ayrıca `202610080003_reconcile_workspace_brand_fields.sql` migration'ını çalıştırın. Bunlar workspace tablolarını, `user_id` ilişkisini, RLS politikalarını, brand hashtag alanlarını ve private `workspace-media` bucket’ını oluşturur/günceller.
3. Uygulamayı açın ve giriş ekranındaki **İlk Hesabı Oluştur** ile e-posta/şifre hesabını oluşturun (şifre en az 6 karakter). Hesap sunucuda e-posta onayı gerektirmeden (`email_confirm: true`) oluşturulur; onay e-postası gönderilmez ve onay bağlantısı beklenmez. Bu adım yalnız sistemde hiç Auth kullanıcısı yokken görünür.
4. Girişten sonra mevcut localStorage/IndexedDB grid verisi yalnızca kullanıcının uzak workspace’i boşsa aynı kullanıcıya aktarılır. Yerel kopya silinmez; aktarımdan sonra sync başarısız olsa da fallback olarak kalır.

Medya nesneleri `<auth.uid()>/<brandId>/<...>` mantığında private bucket’a yazılır. Image/video için kısa ömürlü signed URL kullanılır; 100 MB Reel yüklemeleri JSON/base64 yerine doğrudan signed binary upload ile aktarılır.

### Instagram profil içe aktarma (Bright Data)

Bright Data ile profil içe aktarma, uzun süren tarama isteklerinde tarayıcı bağlantısını açık tutmaz. `202610090001_create_instagram_import_jobs.sql` migration'ını da SQL Editor'da çalıştırın; snapshot kimliği yalnız server-side job tablosunda saklanır.

```env
INSTAGRAM_PROVIDER=brightdata
INSTAGRAM_PROVIDER_API_KEY=<Bright Data server-side API key>
INSTAGRAM_PROFILE_DATASET_ID=<Instagram Profiles dataset id>
```

Bu değişkenlerin hiçbirini `NEXT_PUBLIC_` ile başlatmayın. Kullanıcı arayüzü yalnız uygulamanın kendi iş kimliğini görür; Bright Data anahtarı ve snapshot kimliği tarayıcıya gönderilmez.

### Instagram profil içe aktarma (Apify)

Apify, aynı iş tablosunu (`instagram_import_jobs`) kullanır; ek migration gerekmez. Actor çalıştırması başlatılır, iş referansı `apify:<runId>` olarak yalnız sunucuda saklanır ve arayüz bitene kadar yoklar.

```env
INSTAGRAM_PROVIDER=apify
INSTAGRAM_APIFY_TOKEN=<Apify API token>
# İsteğe bağlı; boşsa apify~instagram-profile-scraper
INSTAGRAM_APIFY_ACTOR=
```

- Her çalıştırma `maxItems=1` ve `maxTotalChargeUsd=0.02` ile sınırlanır; otomatik tekrar deneme yoktur. Apify Console → Billing → Limits'te aylık üst sınır ayrıca tanımlanmalıdır.
- Bright Data değişkenleri silinmez; sağlayıcıya geri dönmek için yalnız `INSTAGRAM_PROVIDER=brightdata` yapılır.
- Resmî Actor öne çıkan (highlight) içeriklerini vermez; içe aktarmada öne çıkanlar boş gelir. Carousel gönderilerin tüm görselleri (en fazla 10) aktarılır.
- Instagram CDN bağlantıları imzalıdır ve süreleri dolar (görsel ~4-5 gün, video ~1-2 gün). Marka oluşturulduktan sonraki ilk kayıtta profil görseli, gönderi görselleri, carousel'in tüm görselleri ve reel videoları indirilip doğrulanır (tür imzası, MIME, boyut) ve `workspace-media` bucket'ında `<kullanıcı>/<marka>/<amaç>/ig-<özet>.<uzantı>` yoluna kopyalanır. Aynı medya aynı markaya yeniden aktarılırsa mevcut nesne kullanılır.
- Kopyalanamayan görsel (süresi dolmuş, 4xx, desteklenmeyen tür) özgün bağlantısıyla saklanır ve kayıt sürer; kopyalanamayan reel videosu kapak + Instagram bağlantısı yedeğine düşer. Kalıcı hatalar aynı oturumda yeniden denenmez.
- Aynı kullanıcı aynı profili içe aktarırken süren bir iş varsa yeni ücretli çalıştırma başlatılmaz, mevcut iş kullanılır.
- Hata durumunda sunucu logunda yalnız HTTP durumu ve Apify hata türü yazılır; token ve yanıt gövdesi yazılmaz.

### İlk hesap ve teslim öncesi reset

İlk hesap yalnızca sistemde hiç Supabase Auth kullanıcısı yokken gösterilir (`GET /api/auth/bootstrap` → `canBootstrap: true`; arayüzde **İlk Hesabı Oluştur**). Hesap tarayıcıdan değil **sunucuda**, `/api/auth/bootstrap` içinde Supabase **Admin API** (`auth.admin.createUser`, `email_confirm: true`) ile oluşturulur; `SUPABASE_SECRET_KEY` (service-role) tarayıcıya gönderilmez. İlk kullanıcı oluşturulunca `canBootstrap` `false` olur ve **İlk Hesabı Oluştur** görünmez; uygulamada başka bir hesap oluşturma yolu yoktur (`signUp` kaldırıldı). Sonraki kullanıcılar yalnız Supabase Dashboard veya Admin API ile eklenir.

#### Genel kullanıcı kaydı kapalı olmalı

Uygulama kendi içinde kayıt sunmasa da Supabase Auth’un genel kayıt uç noktası, tarayıcıya giden herkese açık `NEXT_PUBLIC_SUPABASE_ANON_KEY` ile çağrılabilir. Bu yüzden **genel kullanıcı kaydını kapalı tutun**: Supabase Dashboard → Authentication → Sign In / Providers → **User Signups** → **Allow new users to sign up** kapalı olmalıdır (`GET {SUPABASE_URL}/auth/v1/settings` yanıtında `disable_signup: true`). Açık bırakılırsa dışarıdan açılan hesaplar kayıtlı kullanıcı sayılır, oturum açtıktan sonra yalnız giriş gerektiren uç noktaları kullanabilir ve — bootstrap’tan önce bir hesap açılırsa — `canBootstrap` `false` olduğu için ilk hesap (çalışma alanı sahibi) hiç atanamayabilir. Bu ayar Supabase tarafında tutulur, uygulama kodu tarafından zorlanmaz; kapalıyken gerçek bir kayıt denemesi bu depoda test edilmemiştir.

- **Staging:** ayrı bir Supabase projesidir. Bu projede ayar kapatılmış ve 27 Kasım 2026’da `GET /auth/v1/settings` ile `disable_signup: true` olarak doğrulanmıştır.
- **Production:** staging’den **ayrı** bir Supabase projesidir; ayarlar paylaşılmaz ve staging’deki değişiklik production’ı etkilemez. Production’daki bu ayarın değeri **henüz doğrulanmamıştır**. Canlıya almadan önce production projesinde ayrıca kontrol edin (Dashboard’da yukarıdaki anahtar ve aşağıdaki salt okunur istek):

```powershell
Invoke-RestMethod -Uri "https://<production-ref>.supabase.co/auth/v1/settings" -Headers @{ apikey = "<NEXT_PUBLIC_SUPABASE_ANON_KEY>" } | Select-Object disable_signup
```

#### Bootstrap ve çalışma alanı sahibi (owner)

- **Owner:** ilk hesabı oluşturan kullanıcı `workspace_bootstrap.owner_id` olarak kaydedilir. Yedekleme (`/api/backups/*`) ve `/api/workspace/clear-all` yalnız owner’a açıktır (diğer oturumlu kullanıcılar 403 alır); bağlamı olmayan veya markası silinmiş eski paylaşım kayıtlarının iptali de yalnız owner’a açıktır. `owner_id` boşsa hiç kimse owner sayılmaz.
- **Claim akışı:** `supabase/migrations/20261126100000_harden_definer_and_add_bootstrap_claim.sql` migration’ı, ilk hesap kurulumunu tek bir atomik kilide (claim, 120 sn süreli) bağlayan RPC’leri ekler: eşzamanlı iki istekten yalnız biri hesap oluşturur, yarım kalan kurulum süre dolunca aynı kimlikle güvenle tamamlanır ve tekrar eden istek ikinci hesap oluşturmaz. Kurulum sürerken ikinci istek “başka bir istek yürütülüyor” mesajıyla bekletilir.
- **Migration uygulanmamışsa:** bu RPC’ler veritabanında yoksa sunucu önceki doğrudan-tablo akışına düşer (claim davranışları devreye girmez). Migration’ın staging’de uygulandığı Dashboard sorgularıyla doğrulanmıştır; production için bu belgeyle doğrulanmış bir bilgi yoktur, uygulanıp uygulanmadığını ayrıca kontrol edin.
- **Yetim kullanıcı:** Auth’ta kullanıcı oluşup owner kaydı tamamlanamazsa (ör. bağlantı kopması) uygulama giriş yapabilir, ancak owner’a özel işlemler 403 verir; yetim hesabın sahibi giriş yaptıktan sonra uygulamanın üstünde bir defalık “Kurulum tamamlanmadı / Kurulumu Tamamla” alanı görür ve tek tıkla kurulumu tamamlar (başarıdan sonra çalışma alanı yeniden yüklenir). Alan YALNIZ sunucu `GET /api/auth/bootstrap/complete` ile `eligible:true` derse görünür: owner boş VE oturum sahibi mevcut Auth kullanıcılarının en eskisi olmalıdır (hata, 1000+ kullanıcı veya eşit zaman damgasında güvenli taraf: gizli). Bu GET salt okunurdur ve claim almaz; kesin yetki `POST`’tadır: yalnız bekleyen kurulumun kullanıcısı owner olabilir, başka oturumlu kullanıcılar 403 alır ve claim hiç alınmadığı için gerçek kullanıcıyı bekletemez; tamamlama claim’i en fazla 30 sn tutar; dolu owner ezilmez, owner zaten oturum sahibiyse işlem idempotent başarıdır. İstemci kullanıcı kimliği göndermez (yalnız oturumun Bearer belirteci). Bilinen sınır: kurulum dışında oluşturulmuş tek ve en eski kullanıcı (bekleyen kurulum yok, owner boş) alanı görebilir; tıklarsa “bekleyen kurulum yok” yanıtı alır (kesin görünürlük için salt okunur RPC onaylandı: `supabase/migrations/20261202120000_add_bootstrap_pending_check.sql` yazıldı ve yerel PostgreSQL 19 üzerinde test edildi; hiçbir veritabanına UYGULANMADI. Uygulanana kadar bu en-eski-kullanıcı yolu kullanılır; migration önce staging'de, B2 sonrasında ve ayrı onayla uygulanmalıdır. PostgreSQL 17/PgBouncer/production doğrulanmadı). Aynı işlem API ile de yapılabilir: `Authorization: Bearer <access_token>` ile `POST /api/auth/bootstrap/complete`. Alternatif operatör kurtarması (arayüz/API kullanılamazsa): (1) SQL Editor’da `select owner_id, claim_id, pending_user_id, claim_expires_at from public.workspace_bootstrap;` ile `owner_id`’nin boş, `pending_user_id`’nin Auth’taki bir kullanıcıya ait ve `claim_expires_at`’ın geçmiş olduğunu doğrulayın; (2) sunucuya iyi biçimli bir `POST /api/auth/bootstrap` gönderin (`{"email":"…","password":"…"}`, şifre en az 6 karakter): sunucu claim’i devralır ve bulunan yetim kullanıcıyı owner yapar (yeni kullanıcı oluşturmaz, mevcut kullanıcıyı silmez). Bu davranış yerel testlerle doğrulanmıştır (`SetupCompletionBanner.test.tsx`, `AuthGate.setup-completion.test.tsx`, `bootstrap-eligibility.test.ts`, `route.orphan-f6.test.ts`, `bootstrap-complete.test.ts`, `complete/route.test.ts` ve yerel PostgreSQL 19 üzerinde gerçek bağlantılı testler); PostgreSQL 17 ve PgBouncer altında ve canlı ortamda (staging/production) denenmemiştir. `pending_user_id` boşsa veya kilit satırı yoksa bu yol işe yaramaz ve owner’ı Dashboard üzerinden elle atamak gerekir.

> **Güvenlik uyarısı (ilk kurulum riski):** `/api/auth/bootstrap` kimlik doğrulaması istemez; sistemde hiç kullanıcı yokken ilk gelen ziyaretçi çalışma alanının **sahibi** olur. Bu yüzden ilk kurulum kontrollü yapılmalıdır: uygulamayı herkese açmadan önce (veya hemen ardından, başka biri girmeden) ilk hesabı kendiniz oluşturun; `EXPECTED_SUPABASE_PROJECT_REF` ve Supabase env değerlerini doğru ayarlayın; `GET /api/auth/bootstrap` yanıtındaki `canBootstrap` değeriyle sistemin ilk hesaba açık olup olmadığını kontrol edin; hesabı oluşturduktan sonra `canBootstrap: false` olduğunu doğrulayın.

Yeni müşteriye teslimden önce test verisini temizlemek için:

1. Supabase Dashboard → Authentication → Users’dan test kullanıcısını silin.
2. SQL Editor’da yalnız test kullanıcısına ait satırları temizleyin: `workspace_posts`, `workspace_highlights`, `workspace_projects`, `workspace_brands` ve `workspace_prefs`. `workspace_bootstrap` singleton satırını da silin; böylece yeni müşterinin ilk hesabı oluşturulabilir.
3. Storage → `workspace-media` içinde yalnız test kullanıcısının UUID ön ekli klasörünü silin. Test paylaşım linkleri varsa `share_snapshots`, `share-images` ve `share-media` içindeki test tokenlarını da temizleyin.
4. **Asla** migration dosyalarını, `workspace_*` tablo şemalarını, bucket’ları, RLS politikalarını veya `auth` altyapısını silmeyin. Reset yalnız test satırları/nesneleri için uygulanır.
5. Temiz sistemde uygulamayı açın; görünen **İlk Hesabı Oluştur** düğmesinden müşterinin e-posta ve şifresiyle ilk hesabı oluşturun. Sonrasında düğme görünmez ve normal **Giriş yap** akışı kullanılır.

---

## Supabase Entegrasyonu

### Temizlik Migrationı

Takvim bildirim/hatırlatma sistemi kaldırıldı. Hazır migration listesinde **kullanılmayan infrastructure kalan bir yığın hala bulunur** (reminder dispatch cron jobı, eski VAPID ikon setleri, deprecated yükler). Bunları üretim çevresinde temizlemek için yalnızca **`202610080001_cleanup_calendar_notifications.sql`** kullanılır.

```sql
-- Supabase SQL Editor'da (veya 전담 배포 스크립트 – db parolası olan makinelerden)
-- Bu migration, kullanılmayan bildirim/hatırlatma altyapisini temizler:
--   supabase/migrations/202610080001_cleanup_calendar_notifications.sql
```

### Migration sırası (13–16)

Repodaki dosya adlarına göre sıralama (uygulanmış olup olmadığı bu dosyadan bilinemez; hedef ortamda ayrıca kontrol edin):

1. `202610090003_create_workspace_stories.sql`
2. `20261014102756_add_project_id_to_workspace_stories.sql`
3. `20261014120000_backfill_workspace_stories_project_id.sql`
4. `20261014130000_add_grid_order_to_workspace_posts.sql`
5. `20261014140000_create_share_feedback.sql`
6. `20261014150000_add_feedback_workflow.sql`
7. `20261014160000_create_backup_management.sql`

Migrationlar zaman damgası sırasıyla uygulanır. Uygulama Migration 16 (yedekleme yönetimi) eksikken açılır, ancak yedekleme/geri yükleme özellikleri için gereklidir. `CLEANUP_TEST_DATA.sql` test verisi silen yıkıcı bir betiktir; **asla migration olarak uygulanmamalıdır**.

### Takvim Migrationı

```
supabase/migrations/202610020003_create_calendar_tables.sql
```

Bu migration **kullanılıyor**. Bildirim/hatırlatma sistemi kaldırılmış olsa da, **takvim kalıcılığı (calendar_items)** ve **takvim API** (`/api/calendar/*`) hâlâ bu tablolar tarafından beslenir. Bu dosya kullanılmıyor değil; kaldırılmamıştır — aktif planlama verisini yok etmez.

Takvim verisi iki katmanda saklanabilir:
- Supabase yapılandırılmış ve migration uygulanmamışsa → `/api/calendar/config` `{supabase:false}` döner ve istemci **localStorage fallback** kullanır.

---

## Test ve Doğrulama

```bash
# Tüm testleri çalıştırın
npm test

# Tip kontrolü
npx tsc --noEmit

# Production build
npm run build
```

Bütün yukaridaki komutlar **başarılı** olmalıdır:

- `npm test`: tüm testler PASS (test sayısı değişir; güncel sayı için çıktıya bakın)
- `npx tsc --noEmit`: 0 hata
- `npm run build`: başarılı

### CI (GitHub Actions)

`.github/workflows/ci.yml` her **pull request**'te ve `main`, `feature/cpanel-grid-deployment`, `feature/revizyon-r2-video-yukleme` branch'lerine yapılan **push**'larda çalışır. Node 24 ile `npm ci`, `npx tsc --noEmit --incremental false`, `npx vitest run` ve `npm run build` adımlarını koşar. Secret veya gerçek Supabase bağlantısı kullanmaz; build yalnızca sahte `NEXT_PUBLIC_SUPABASE_*` değerleriyle alınır. Migration ve Supabase şema kontrolleri CI kapsamında değildir.

---

## Production Deployment

### Önerilen Yöntem: Vercel

```bash
# Vercel'e deploy etmek için
vercel --prod
```

Vercel'enSupabase bağlantısı için ortam değişkenlerini ayarlayın:

1. Vercel Dashboard → Project Settings → Environment Variables
2. [Build zamanı ve runtime tablosundaki](#build-zamani-ve-runtime-degiskenleri) değişkenlerin tümünü ekleyin (`NEXT_PUBLIC_*` değerleri build'den önce tanımlı olmalıdır; `EXPECTED_SUPABASE_PROJECT_REF` dahil).

### cPanel / Node sunucusu

Uygulama `src/app/api/**` altında API route'ları içerir ve kökteki `server.js` ile bir Node sunucusu olarak çalışır (`next({ dev: false })`; `PORT`/`HOST` ortam değişkenleri). Bu nedenle **Node.js çalışma ortamı gerekir**; cPanel'de "Setup Node.js App" benzeri bir Node uygulaması olarak kurulmalıdır.

1. Ortam değişkenlerini (özellikle `NEXT_PUBLIC_*` ve `NEXT_PUBLIC_BASE_PATH=/grid`) **build'den önce** doğru ayarlayın.
2. `npm ci` ve `npm run build` çalıştırın.
3. Runtime değişkenlerini (`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `EXPECTED_SUPABASE_PROJECT_REF`, `BACKUP_DIR` vb.) sunucuda tanımlayıp `server.js`'i başlatın/yeniden başlatın.
4. `BACKUP_DIR` mutlak yol olmalı ve `public_html` dışında yer almalıdır.

### Static Export desteklenmez

`next.config.js` `output: 'export'` kullanmaz; API route'ları, bootstrap ve server-side Supabase erişimi bir Node sunucusu gerektirdiğinden **statik export / yalnızca statik dosya barındırma uygun değildir**. Yalnızca statik dosya sunan bir hosting'e `out/` benzeri bir çıktı yüklemeyin.

---

## Bilinen Sorunlar ve Riskler

1. **Supabase migration erişimi:** Bu ortamdan Supabase migration'ları çalıştırılamaz (DB parolası yok). Production deployment öncesi Supabase SQL Editor kullanın.

2. **Bildirim sistemi kaldırıldı:** Artık herhangi bir hatırlatma veya push bildirimi gönderilmez. Saf planlama sistemi kullanılmaktadır.

3. **Çoklu marka Blob referansları:** Aylık plan kopyasında görsel Blob referansları ortak kullanılır. Aktif proje silinmediği sürece güvenlidir.

4. **Paylaşım iptali (revoke):** `DELETE /api/shares/[token]` oturum ve sahiplik doğrulaması ister; başkasına ait, süresi dolmuş veya bulunamayan bağlantılar bilgi sızdırmamak için 404 döner. Müşterinin paylaşım bağlantısını **görüntülemesi** ise capability-token modelindedir (bağlantıyı bilen açar).

5. **Çok sayfalı JPG:** ~10+ sayfada tarayıcı tuval sınırı sorunu çıkabilir.

---

## Dosya Yapısı

```
/
├── src/
│   ├── app/                    # Next.js App Router sayfaları
│   │   ├── api/               # API route'ları
│   │   │   └── calendar/      # Calendar API (items, brand-items, config)
│   │   ├── share/            # Share sayfaları
│   │   └── page.tsx          # Ana sayfa
│   ├── components/
│   │   ├── calendar/         # Takvim bileşenleri (Ay/Hafta/Gün)
│   │   ├── BrandEditor.tsx, BrandHub.tsx, DashboardOverview.tsx
│   │   ├── GridManager.tsx   # Ana uygulama kontrolleri
│   │   └── ...
│   ├── lib/                  # Saf fonksiyonlar ve depolama
│   │   ├── calendar-types.ts # Takvim veri tipleri
│   │   ├── calendar-utils.ts # Takvim yardımcı fonksiyonlar
│   │   ├── calendar-store.ts # Depolama soyutlaması
│   │   ├── supabase-calendar-store.ts
│   │   ├── api-calendar-store.ts
│   │   └── ...
│   └── hooks/
│       ├── use-calendar-store.ts  # Takvim hook'u
│       └── use-persisted-grid.ts  # Kalıcılık hook'u
├── supabase/
│   └── migrations/           # Supabase migration dosyaları
└── package.json
```

---

## İletişim ve Destek

- Proje: [GitHub Repository](https://github.com/dijivostajyer/dijivo-instagram-grid)
- Sorun Bildir: GitHub Issues üzerinden

---

*Bu dosya AI tarafından oluşturulmuştur ve manuel olarak düzenlenmelidir.*
