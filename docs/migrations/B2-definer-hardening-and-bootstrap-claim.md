# Paket B2: SECURITY DEFINER pekiştirme + bootstrap claim altyapısı

**Migration:** `supabase/migrations/20261126100000_harden_definer_and_add_bootstrap_claim.sql`

> **Durum:** Dosya hazırlandı; **hiçbir veritabanına uygulanmadı ve bu belge uygulanmış olduğunu iddia etmez.**
> **Yerel testlerin geçmesi, migration'ın gerçek Supabase ortamında kesinlikle güvenli çalışacağı anlamına gelmez.**
> Dosya yalnızca metin/yapı olarak (`src/lib/migration-b2.static.test.ts`) ve SQL/PL/pgSQL *sözdizimi* ayrıştırıcısıyla denetlendi;
> gerçek PostgreSQL/Supabase üzerinde çalıştırılmadı. Anlamsal hatalar (katalog alanları, rol/ACL davranışı, kilitleme) ancak staging'de görülür.

## 1. Amaç ve kapsam

1. Eski INVOKER trigger fonksiyonlarında `search_path` sabitleme ve gereksiz `EXECUTE` kaldırma (yalnız gövdesi doğrulanabilenler).
2. Migration 15/16 ile veritabanı durumunu **ileri yönlü** uzlaştırma/doğrulama (eski dosyalar değiştirilmedi).
3. **Paket B1** (bootstrap idempotency/claim) için veritabanı sözleşmesi. B1 kodu bu pakette yazılmadı.

Migration tek işlemde çalışır ve altı bloktur: **0** preflight · **A** trigger fonksiyonları · **B** FK · **C** Migration 16 doğrulaması · **D** claim kolonları/kısıtları/RPC'ler · **E** son doğrulama.
Herhangi bir kontrol başarısız olursa `RAISE EXCEPTION` ile durur ve hiçbir değişiklik kalmaz.

## 2. Ön koşullar ve owner/yetki beklentileri

* Migration'ı çalıştıran rol (Supabase'de genellikle `postgres`):
  * `to_regrole(quote_ident(current_user))` ile çözümlenir (çözülemezse hata). Rol özellikleri (`rolsuper`, `rolbypassrls`) `pg_roles`'tan **rol adıyla** okunur;
    kod `pg_roles`'un `oid` alanına bağımlı değildir (`pg_roles%rowtype` ve `v_role.oid` kaldırıldı).
  * `auth` şemasında USAGE, `auth.users` üzerinde SELECT, `workspace_bootstrap` üzerinde SELECT/INSERT/UPDATE/DELETE.
  * RLS'yi aşabilmeli: superuser **veya** `BYPASSRLS` **veya** (tablo sahibi **ve** `FORCE ROW LEVEL SECURITY` kapalı). `auth.users` üzerinde RLS açıksa yalnız superuser/bypassrls kabul edilir.
* `service_role` rolü var ve `public` şemasında USAGE'ı var.
* **Yeni fonksiyonların sahibi migration rolüdür.** `CREATE OR REPLACE FUNCTION` mevcut fonksiyonun sahibini değiştirmez; bu yüzden (i) preflight, başka bir sahibe ait
  mevcut `workspace_bootstrap_claim_*` fonksiyonu varsa durur, (ii) E bloğu her fonksiyonun **gerçek** sahibini migration rolüyle karşılaştırır ve o sahibin yukarıdaki yetkilerini ayrıca doğrular.
* Migration 16 ve Migration 15, B2'den **önce** uygulanmış olmalıdır (Migration 16 için bölüm 6'ya bakın).

## 3. Alanlar ve kısıtlar (`public.workspace_bootstrap`)

| Kolon | Tip | Anlam |
| --- | --- | --- |
| `claim_id` | `uuid` null | Kilidi tutan isteğin tahmin edilemez kimliği (`gen_random_uuid()`) |
| `pending_user_id` | `uuid` null | Bu claim'in oluşturmayı planladığı Auth kullanıcı kimliği (FK **yok**: kullanıcı henüz yok olabilir) |
| `claim_expires_at` | `timestamptz` null | Son kullanma (**veritabanı saati**); `NULL` = eski sürüm kilidi |

Hepsi nullable ve varsayılansız; mevcut satırlar tahminle doldurulmaz. Eski uygulama bu kolonları kullanmadan çalışır.

**CHECK kısıtları** (D1): `workspace_bootstrap_claim_consistency` = `claim_expires_at IS NULL OR claim_id IS NOT NULL`;
`workspace_bootstrap_pending_requires_claim` = `pending_user_id IS NULL OR claim_id IS NOT NULL`.
Aynı adlı kısıt zaten varsa **atlanmaz**: `contype = 'c'`, `convalidated = true` ve tanımı (`pg_get_constraintdef` çıktısı parantez/boşluk silinip büyük harfe çevrilerek) tam beklenen değerle eşleşmelidir; aksi halde migration durur.
Normalleştirilmiş karşılaştırma, PostgreSQL sürümüne bağlı biçimlendirme farklarını tolere eder ama mantık farkını (ör. `AND`, ters koşul, `NOT VALID`) tolere etmez.
`pending_user_id ⇒ claim_id` kısıtı **eklendi**, çünkü geriye uyumludur: eski sürüm yalnız `id/owner_id` yazar (NULL/NULL/NULL satır kısıtları sağlar) ve RPC'ler `claim_id`'yi hiçbir yolda NULL yapmaz.
Elle `claim_id`'yi NULL'a çekmek (pending doluyken) bilerek engellenir.

**FK değişmezleri** (B): `share_feedback_workflow_events.feedback_id → public.share_feedback(id)` ve `.user_id → auth.users(id)`; yerel kolonu içeren FK sayısı tam 1; `conkey`/`confkey`/`confrelid` tam beklenen değer;
kısıt validated ve ertelenemez olmalı. 0 eşleşme, >1 eşleşme, yanlış hedef/kolon ya da başka `ON DELETE` davranışı **hata**; yalnız doğrulanmış `CASCADE` (`confdeltype = 'c'`) tek `ALTER TABLE … DROP CONSTRAINT, ADD CONSTRAINT … ON DELETE RESTRICT` ile yeniden kurulur ve yeniden doğrulanır.
Sonuç: üst satır silinirken olay satırı varsa silme reddedilir (`clear-all` olayları önce siler).

## 4. Trigger fonksiyonları: `search_path` yaklaşımı (A bloğu)

Gerçek gövdeler incelendi (`202610020003`, `202610070005`, `202610080002`, `202610090001`, `20261014150000`): yalnız `now()`, `make_interval()`, `NEW/OLD` alan erişimi, `is distinct from` ve `raise exception`; tablo/fonksiyon/tür başvurusu yok.
Bu yüzden `search_path = pg_catalog, pg_temp` ile uyumludur. Migration, yalnız regex'e güvenmez: gövdede (distinct from çıkarıldıktan sonra) SQL anahtar sözcüğü
(`select/insert/update/delete/from/join/execute/perform/call/set_config/current_setting`) veya `public.`/`auth.`/`extensions.`/`storage.` başvurusu görülürse, fonksiyon SECURITY DEFINER ise,
plpgsql değilse, beklenmeyen bir `search_path` ile zaten sabitlenmişse ya da sahibi bu rol değilse **durur** (doğrulanamayan fonksiyon sessizce kabul edilmez). Yalnız var olan fonksiyonlar işlenir
(`dijivo_touch_updated_at`, `dijivo_touch_calendar_row`, `dijivo_workspace_touch_updated_at`, `dijivo_workspace_prefs_touch`, `dijivo_instagram_import_jobs_touch_updated_at`, `share_feedback_protect_customer_fields`).

**EXECUTE REVOKE'unun etkisi:** trigger ateşlenmesi fonksiyon üzerinde EXECUTE yetkisi aramaz (yetki yalnız `CREATE TRIGGER` anında, oluşturan rol için denetlenir); sahip yetkisi REVOKE edilmez.
Mevcut trigger'lar çalışmaya devam eder. Gelecekte trigger'ı **başka bir rol** yeniden kuracaksa ona EXECUTE ayrıca verilmelidir; sahip rolle yapılan `DROP/CREATE TRIGGER` etkilenmez.
`CREATE OR REPLACE FUNCTION` ACL'i korur; fonksiyon `DROP`+`CREATE` edilirse Supabase varsayılan ayrıcalıkları yeniden verebilir (bu migration'ın REVOKE'u tekrar uygulanmalı).

**`dispatch_due_reminders` kapsam dışıdır:** `202610080001` onu (ve tablosunu) kaldırır; INVOKER'dır ve EXECUTE yalnız `service_role, postgres`'tedir. (Gövdesi şema nitelikli olduğundan pinleme teknik olarak mümkün olurdu; kaldırılacak bir fonksiyonu değiştirmemek tercih edildi.)
Hâlâ varsa veritabanı beklenen sırada değildir: değiştirilmez ama `RAISE WARNING` verilir.

## 5. Claim RPC'leri (B1 sözleşmesi)

Beşi de `SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, **yalnız `service_role`** `EXECUTE` (sahip ve `service_role` dışındaki hiçbir alıcı — PUBLIC/anon/authenticated dahil — kabul edilmez; E bloğu denetler).
Hepsi `jsonb` döner; beklenen durumlar `status` ile gelir, yalnız geçersiz argüman hata fırlatır (`SQLSTATE 22023`: `bootstrap_claim_invalid_ttl`, `bootstrap_claim_invalid_argument`).
Auth Admin API SQL'den çağrılmaz; `auth.users` yalnız okunur.

| # | İmza / görev | `status` değerleri | Ek alanlar |
| --- | --- | --- | --- |
| 1 | `workspace_bootstrap_claim_acquire(p_ttl_seconds integer default 120)` — claim edinme/devralma (TTL 30–900) | `acquired` · `owner_exists` · `claim_active` | `claim_id`, `claim_expires_at`, `pending_user_id`, `recovered`; `retry_after_seconds` |
| 2 | `workspace_bootstrap_claim_check(p_claim_id uuid)` — claim geçerliliği (salt okuma) | `none` · `owner_exists` · `superseded` · `expired` · `valid` | `claim_expires_at`, `pending_user_id` |
| 3 | `workspace_bootstrap_claim_record_pending(p_claim_id uuid, p_user_id uuid)` — pending kimliği kaydı | `recorded` · `none` · `owner_exists` · `not_current` · `expired` · `user_exists` · `pending_user_exists` | `pending_user_id` |
| 4 | `workspace_bootstrap_claim_set_owner(p_claim_id uuid, p_user_id uuid)` — claim'e bağlı owner yazma | `owner_set` · `none` · `owner_exists` · `not_current` · `pending_mismatch` · `user_not_found` | — |
| 5 | `workspace_bootstrap_claim_release(p_claim_id uuid)` — yalnız claim sahibi lock bırakır | `released` · `none` · `owner_exists` · `not_current` · `pending_user_exists` | `pending_user_id` |

* **acquire:** satır yoksa insert (id birincil anahtar → eşzamanlı insert'ten tek kazanan). Satır var, **sahipsiz** ve süresi dolmuşsa (`coalesce(claim_expires_at, created_at + 10 dk) <= clock_timestamp()`) tek `UPDATE` ile devralınır
  (`recovered=true`; önceki `pending_user_id` **korunur ve döner**). Süre dolmadan devralma yok; süre yalnız veritabanı saatiyle. Başkasının aktif `claim_id`'si hiçbir yanıtta dönmez.
* **record_pending:** yalnız geçerli claim sahibi yazar. `p_user_id` `auth.users`'ta **henüz yok** olmalı (`user_exists`). Kayıtlı pending farklıysa ve o kullanıcı `auth.users`'ta **varsa** üzerine yazılmaz (`pending_user_exists`).
  **Önemli:** aynı pending ID için `recorded` dönmesi yalnızca idempotency davranışıdır (aynı claim, aynı kimlik, tekrar çağrı); Auth kullanıcısının gerçekten var olduğunu **kanıtlamaz**.
  Ayrıca kayıtlı pending farklı ama `auth.users`'ta **görünmüyorsa** (örn. `createUser` hâlâ uçuşta) SQL üzerine yazmaya izin verir: bu durumu SQL ayırt edemez; B1 bölüm 7'deki kurallara uymak zorundadır.
* **set_owner:** `owner_id` NULL + claim eşleşir + `p_user_id = pending_user_id` + kullanıcı `auth.users`'ta VAR. E-posta eşleştirmesi yok. Claim süresi dolmuş olsa da **devralınmadıkça** tamamlanabilir; devralan claim'in `claim_id`'si farklı olduğundan
  eski isteğin owner atamasını DB reddeder (`not_current`). Aynı claim+kullanıcıyla tekrar çağrı idempotent `owner_set`. Başka sahibi asla ezmez.
* **release:** yalnız claim sahibi; `owner_id` dolu satır asla silinmez (`owner_exists`); pending kullanıcı `auth.users`'ta hâlâ varsa bırakılmaz (`pending_user_exists`).
* Paket A korumaları (`releaseLock` → `owner_id IS NULL`) bozulmaz; mevcut route doğrudan tabloyu kullanmaya devam eder (service_role tablo yetkileri korunur; `anon/authenticated/public` yetkileri kaldırılır).
* `owner_id` dolu satır otomatik silinmez. DB trigger'ı bilerek eklenmedi: `KURULUM.md` teslim-öncesi sıfırlama için `workspace_bootstrap` satırını SQL Editor'dan silmeyi gerektirir.

## 5a. `service_role` nihai yetkileri (B2 sonrası beklenen durum)

**İlke: en az ayrıcalık.** B2, `service_role`'e **hiçbir tablo/kolon yetkisi vermez ve almaz**; yalnızca aşağıdaki fonksiyon `EXECUTE` yetkilerini verir. E bloğu `service_role` tablo/kolon yetkisini **şart koşmaz**; yalnızca B2'nin mevcut yetkiyi daraltmadığını doğrular.

| Nesne | `service_role` yetkisi | Kaynak |
| --- | --- | --- |
| `workspace_bootstrap_claim_acquire(integer)`, `…_check(uuid)`, `…_record_pending(uuid, uuid)`, `…_set_owner(uuid, uuid)`, `…_release(uuid)` | `EXECUTE` (yalnız sahip ve `service_role`) | B2 D3 (REVOKE ALL sonra GRANT) |
| `backup_export_snapshot()`, `backup_apply_restore(uuid, jsonb)` | `EXECUTE` (Migration 16'dan; B2 C bloğu yalnız doğrular/onarır) | Migration 16 |
| `backup_protect_running_restore()`, `backup_restore_bypass_active()`, `backup_block_writes_during_restore()`, `backup_audit_events_append_only()` | **Yok** (trigger/yardımcı fonksiyonlar; yalnız sahip) | Migration 16 |
| `public` şeması | `USAGE` (preflight şart koşar; yoksa durur) | Supabase varsayılanı |
| `workspace_bootstrap` | **B2 tarafından değiştirilmez.** Mevcut yetkiler olduğu gibi kalır (aşağıya bakın) | B2 yalnızca `anon/authenticated/public` yetkilerini kaldırır |

### Kolon düzeyi model ve doğru ölçüm

Uygulamanın `workspace_bootstrap` üzerindeki doğrudan ihtiyacı yalnızca `id` ve `owner_id` kolonlarıdır (kod taramasıyla; `created_at` hiçbir `service_role` yolunda okunmaz/yazılmaz):

| Yetki | Gerektiren kod yolu |
| --- | --- |
| `SELECT(id)`, `SELECT(owner_id)` | Paylaşım iptali (`shares/[token]/route.ts`), `clear-all`, yedek sahiplik denetimi (`backup/server.ts`, `backup/supabase.ts`): `.select("owner_id").eq("id", true)`; mevcut bootstrap route'unun `WHERE id/owner_id` ve `.select("id")` kullanımı |
| `INSERT(id)` | Mevcut bootstrap route'u: `insert({ id: true })` |
| `UPDATE(owner_id)` | Mevcut bootstrap route'u: `update({ owner_id })` |
| tablo `DELETE` | Mevcut bootstrap route'u: yalnız sahipsiz kilidi bırakma |

**Staging'in gerçek durumu** (salt okunur sorguyla doğrulandı): `service_role` için tablo ACL'i `dDxtm` (tablo düzeyinde yalnız `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN`) **ve** kolon yetkileri: `id` → `SELECT`+`INSERT`, `owner_id` → `SELECT`+`UPDATE`, `created_at` → yok.
Bu, yukarıdaki tabloyu birebir karşılayan, **en az ayrıcalıklı** bir modeldir; mevcut tüm akışlar staging'de çalışır. Bu yetkilerin kaynağı repodaki migration'lar değildir (elle uygulanmış staging yapılandırması).

> **Düzeltme notu:** önceki sürümlerde "staging'de `SELECT` yok; paylaşım iptali/`clear-all`/yedek çalışmaz" deniyordu. Bu **yanlıştı**: `has_table_privilege` yalnızca tablo düzeyine bakar ve kolon yetkilerini görmez.
> Doğru ölçüm `has_column_privilege`'dır (tablo düzeyi **veya** kolon düzeyi yetkiyi sayar). Tablo düzeyinde `SELECT` verilmesi gerekmez ve **verilmemelidir** (`created_at` gereksiz açılırdı).

**E bloğunun davranışı:** preflight, `service_role` için `SELECT(id)`, `SELECT(owner_id)`, `INSERT(id)`, `UPDATE(owner_id)` (hepsi `has_column_privilege`) ve tablo `DELETE` (`has_table_privilege`) durumunu işlem-yerel bir ayara (`b2.svc_wb_privs`) kaydeder. E bloğu:
(1) baseline'da var olan bir yetki B2 sonunda **kayboldu**ysa HATA verir (B2 yetki daraltmamalı); (2) eksik yetki için `RAISE WARNING` verir (hata değil); (3) baseline okunamazsa (işlem bölünmüşse) uyarı verir ve korunma denetimini atlar.
Staging'in gerçek kolon modelinde beş yetkinin hepsi mevcut olduğundan uyarı çıkmaması beklenir. RPC `EXECUTE` denetimleri (yalnız sahip + `service_role`; PUBLIC/anon/authenticated yok) **aynen korunur** ve ihlalde hata verir. Sahibin RLS bypass'ı, `auth.users`/`workspace_bootstrap` yetkileri ve `search_path` denetimleri değişmedi.

**Neden B2 `service_role` tablo/kolon yetkisi istemez:** 5 claim RPC'si `SECURITY DEFINER`'dır ve **sahip** yetkisiyle çalışır; `service_role` tabloya doğrudan erişmeden yalnız `EXECUTE` ile çağırır.

**B1 sonrası önerilen model (ayrı onaylı, bu paketle yapılmaz):** bootstrap route'u RPC'ye geçince `INSERT(id)`, `UPDATE(owner_id)` ve tablo `DELETE` kaldırılabilir; `SELECT(id)`+`SELECT(owner_id)` (paylaşım iptali, `clear-all`, yedek) kalır. Bunlar da isteğe bağlı olarak sahip yetkili bir RPC'ye taşınıp `service_role`'ün doğrudan tablo erişimi tamamen kapatılabilir.
Production'daki gerçek `service_role` yetkileri bu çalışmada **sorgulanmadı**; varsayılan Supabase ACL'i (`arwdDxtm`) geçerliyse yetkiler daha geniştir ve B2 bunları değiştirmez.

## 6. Migration 16 bağımlılığı (C bloğu)

Beklenen nesneler `20261014160000_create_backup_management.sql`'den alınmıştır (tahmin değil): **6 fonksiyon** (`backup_protect_running_restore()`, `backup_restore_bypass_active()`, `backup_block_writes_during_restore()`,
`backup_export_snapshot()`, `backup_apply_restore(uuid, jsonb)`, `backup_audit_events_append_only()`), **5 tablo** (`backup_settings`, `backup_jobs`, `backup_audit_events`, `backup_restore_staging`, `workspace_sync_state`) ve trigger'lar.

| Durum | Davranış |
| --- | --- |
| 0/6 fonksiyon **ve** 0/5 tablo | Migration 16 uygulanmamış: `NOTICE` ile atlanır (önerilen sıra: önce 16, sonra B2) |
| 6/6 **ve** 5/5 | Doğrulanır: `prosecdef`, `search_path = pg_catalog, pg_temp`, sahibin RLS bypass'ı (rol adıyla), trigger bağlantıları (10 yazma koruması dahil); ACL onarılır, onarım sonrası tekrar doğrulanır |
| Diğer her durum | **KISMEN uygulanmış → HATA.** Eksik nesneler sessizce atlanmaz; çözüm: güncel Migration 16 dosyasını (idempotent) tamamen yeniden uygulayıp B2'yi tekrar çalıştırmak |

Gövde değiştirilmez; DEFINER bayrağı/`search_path` beklenenden farklıysa (eski v1) yine hata. Hangi veritabanında hangi sürümün uygulandığı **repodan bilinemez**.

## 7. Paket B1 için Auth yarış koşulu (ZORUNLU TASARIM KOŞULLARI)

DB claim "fencing"i (başka claim_id ⇒ eski sahip `set_owner`/`release` yapamaz) **Auth tarafını korumaz**. Tehlikeli akış:

1. İstek A claim alır ve `pending_user_id = U1` kaydeder.
2. A'nın `auth.admin.createUser({id: U1, …})` çağrısı sürerken istek zaman aşımına uğrar / yanıt kaybolur.
3. TTL dolar; istek B claim'i devralır ve `getUserById(U1)` ile kullanıcıyı arar — **henüz bulamayabilir** (A'nın çağrısı hâlâ uçuşta).
4. B, pending ID'yi hemen yeni bir U2 ile değiştirirse (SQL `auth.users`'ta U1'i göremediği için buna izin verir) A'nın `createUser` çağrısı sonradan başarılı olabilir.
5. Sonuç: DB fencing sağlam olsa bile Auth'ta sahipsiz **orphan** kullanıcı (U1) oluşur ve `hasExistingUser` bootstrap'ı kilitler.

B1'in uyması gereken koşullar:

* **Tek bir başarısız `getUserById` çağrısı, önceki `createUser` işleminin başarısız olduğunu kanıtlamaz.**
* **Pending ID hemen değiştirilmemeli.** Tercih edilen yol: devralan istek önceki `pending_user_id`'yi (acquire yanıtında döner) **yeniden kullanır** — `record_pending(newClaim, aynıID)` idempotent `recorded` döner ve
  `createUser({id: aynıID})` Auth'ta yinelenen kimliği reddeder; böylece iki uçuşan çağrı en fazla **tek** kullanıcı üretir (yarış, orphan yerine "ID zaten var" sonucuna dönüşür).
* **Sınırlı yeniden deneme ve belirsizlik durumu:** `getUserById` üst sınırı belli bir süre/sayıda tekrarlanmalı; hâlâ bulunamıyorsa durum "belirsiz"dir. Belirsizlikte yeni kimlik üretilmez.
* Devam eden `createUser` işleminin **sonradan tamamlanma ihtimali** hesaba katılmalı (zaman aşımı = başarısızlık değildir; Auth çağrısına istemci tarafı zaman aşımı + iptal kullanılsa bile sunucu işi sürebilir).
* **Güvenli olmadığı durumda claim serbest bırakılmamalı** (`release` yalnız kullanıcının yok olduğundan emin olunduğunda; SQL `pending_user_exists` ile ek güvence verir ama uçuşan çağrıyı görmez). Belirsizse operatöre bildirilir (mevcut "BOOTSTRAP_LOCK_STUCK" yolu).
* **Cleanup yalnız kesin sahiplik ve güvenli silme koşullarında:** yalnız bu istekte, bu claim ile oluşturulduğu kesin olan kullanıcı silinir; belirsiz/başkasına ait kimlik silinmez.
* **Eski isteğin owner atamasını tamamlaması DB claim kontrolüyle engellenir:** `set_owner` yalnız güncel `claim_id` ile çalışır; devralmadan sonra eski istek `not_current` alır. B1 bu sonucu "başarısız" kabul edip kendi oluşturduğu kullanıcıyı temizlemeyi (güvenli koşullarda) denemelidir.
* **Idempotency/retry:** `record_pending` ve `set_owner` aynı girdiyle tekrar çağrılabilir (aynı sonuç); `acquire` her çağrıda yeni `claim_id` üretir (devralma dışında satırı değiştirmez). Ağ hatasında `check` ile durum sorgulanıp aynı claim'le devam edilir.
* **Auth varlığı doğrulaması B1'in server-side kodundadır** (SQL doğrulanmamış kimliğe karşı yalnız `record_pending`'de "kullanıcı yok", `set_owner`'da "kullanıcı var + pending eşleşir" koşullarını uygular).

## 8. Yerel statik testlerin doğruladığı konular

`src/lib/migration-b2.static.test.ts` (metin/yapı; **DB çalıştırmaz**): dosya adı/sıra, 21 eski migration'ın hash'inin değişmemesi, yıkıcı ifade yokluğu, her SECURITY DEFINER için pinli `search_path` ve ACL,
`pg_roles.oid` kullanılmaması ve `to_regrole` kullanımı, owner/RLS bypass/tablo yetkisi denetimlerinin varlığı ve sırası, FK denetim mantığının tamlığı ve yeniden kurmanın yalnız doğrulamalardan sonra olması,
CHECK normalleştirmesinin doğru/yanlış tanımları ayırt etmesi, Migration 16 durum matrisi ve beklenen nesnelerin Migration 16 dosyasıyla birebir eşleşmesi, gerçek trigger gövdelerinin yalnız yerleşik nesne kullanması,
claim RPC güvenlik değişmezlerinin metinde bulunması, bu belgenin B1 yarış notunu içermesi. SQL ayrıştırıcıyla (repo dışı, tek seferlik) tüm ifadeler ve PL/pgSQL gövdeleri sözdizimi açısından geçti.

## 9. Staging/production'da doğrulanması gereken konular (yerel testlerle KANITLANMAZ)

1. Migration **hatasız çalışıyor mu** (katalog sütunları, `to_regrole`, `aclexplode`, `has_*_privilege(oid, …)` kullanımları gerçek PostgreSQL'de doğru mu).
2. Gerçek fonksiyon sahibi, `prosecdef`, `proconfig`, `proacl` (`select proname, pg_get_userbyid(proowner), prosecdef, proconfig, proacl from pg_proc where proname like 'workspace_bootstrap_claim%' or proname like 'backup_%'`).
3. Migration rolünün gerçekten `BYPASSRLS`/tablo sahibi olduğu, `FORCE RLS` durumu ve `auth.users` okuma yetkisi (preflight bunları denetler; Supabase'de gerçek davranış gözlenmeli).
4. `anon`/`authenticated` ile RPC çağrısı reddedilir; `service_role` ile çalışır.
5. Tekrar çalıştırma (idempotency) hatasız; eski v1 Migration 16 ve kısmi Migration 16 durumlarında anlaşılır hata.
6. İki FK için `confdeltype = 'r'`; eski CASCADE durumundan dönüşüm (varsa) veri kaybı olmadan.
7. Mevcut/varsayılan `CHECK` kısıtlarının gerçek `pg_get_constraintdef` çıktısı normalleştirmeyle eşleşiyor (PostgreSQL sürümü farkı).
8. A bloğu: touch trigger'lı INSERT/UPDATE'ler pinlemeden sonra çalışıyor; REVOKE sonrası trigger tetikleniyor.
9. **Claim eşzamanlılığı** (gerçek iki oturumla): (a) iki eşzamanlı `acquire` → tek `acquired`; (b) TTL dolmadan devralma yok; (c) TTL sonrası devralma + eski sahibin `set_owner`/`release` çağrıları `not_current`; (d) dolu `owner_id` satırında `release` → `owner_exists`;
   (e) var olan kullanıcı kimliğiyle `record_pending` → `user_exists`; (f) pending kullanıcı varken `release` → `pending_user_exists`; (g) `set_owner` tekrarında idempotent; (h) eski sürüm kilidi (`claim_id NULL`) 10 dk sonra devralınır.
10. Karma sürüm (eski ve yeni route birlikte) davranışı.
11. **`service_role` yetkileri:** migration sonrası `raise warning` çıktısı (beklenen: yok) ve `has_column_privilege('service_role', 'public.workspace_bootstrap', 'id'|'owner_id', 'SELECT'|'INSERT'|'UPDATE')` + tablo `DELETE` gerçek değerleri; B2'nin yetki daraltmadığı (migration öncesi/sonrası kolon ACL karşılaştırması: `pg_attribute.attacl`).

## 10. Eski uygulamayla uyumluluk

Yeni kolonlar nullable; mevcut route (`insert({id:true})`, `update({owner_id}) … is owner_id null`, `delete … is owner_id null`) değişmeden çalışır. NULL/NULL/NULL satır iki CHECK'i de sağlar.
Yedek dışa aktarımı `workspace_bootstrap`'ı açık kolon listesiyle aldığından yeni kolonlar yedeğe girmez. Karma sürümde aynı anda iki bootstrap önerilmez (B1 devreye alınırken eski örnekler kapatılmalı).

## 11. Geri alma riskleri ve rollback sınırları (otomatik rollback ÜRETİLMEDİ)

Güvenlik sertleştirmesini otomatik geri almak güvenliği gevşetir; geri dönüş elle ve bilinçli yapılır:

1. B1 dağıtıldıysa önce B1'i geri alın (eski route doğrudan tabloyu kullanır, B2 ile uyumludur). B1 dağıtılmadıysa geri alma gerekmez.
2. Claim fonksiyonları: gerekirse bakım penceresinde elle `DROP FUNCTION` (veri etkisi yok). Kolonlar nullable ve zararsızdır; kaldırmak için önce iki CHECK kısıtı, sonra kolonlar (yalnız boşsa ve B1 çalışmıyorsa).
3. **FK RESTRICT → CASCADE önerilmez** (denetim izini siler); gerekirse ayrı onaylı ileri yönlü migration.
4. `search_path` / ACL geri alınması önerilmez; bir fonksiyon pinleme yüzünden bozulursa o fonksiyon için ayrı ileri yönlü düzeltme yazılır.
5. Sınır: migration tek işlemde çalıştığı için hata halinde kendiliğinden geri alınır; **başarıyla uygulandıktan sonraki** değişiklikler (ACL/pinleme/FK) elle geri alınmadıkça kalır.
6. Takılı bootstrap kilidi (B1 öncesi): sahibi boş satırı SQL Editor'dan silmek (mevcut elle prosedür).

## 12. Paket B1 için uygulama sırası (B1 ayrıca onaylanacak)

1. B2'yi staging'de uygula ve bölüm 9'u doğrula (onay sonrası; bu paketle yapılmadı).
2. `src/app/api/auth/bootstrap/route.ts` + `route.test.ts`: `targetGuard` → `acquire`; `owner_exists` → 409; `claim_active` → bekleme/`retry_after_seconds`;
   devralmada önceki pending varsa **bölüm 7'deki kurallarla** (yeniden kullan/bounded retry/belirsizde bırakma) ilerle.
3. Yeni (devralma yoksa) UUID → `record_pending` (`recorded` değilse dur) → `createUser({ id, … })`; belirsiz sonuçta sınırlı yeniden deneme, hâlâ belirsizse claim bırakılmaz.
4. Başarıda `set_owner`; `owner_set` değilse yalnız kesin olarak bu istekte oluşturulan kullanıcıyı sil, sonra `release`. `pending_user_exists` ⇒ kilit bırakılmaz.
5. `GET` (`canBootstrap`) davranışı korunur.

## 13. Kalan riskler

* Gerçek PostgreSQL'de çalıştırılmadı (yalnız sözdizimi doğrulandı).
* Preflight/E, rol yetkilerini `has_*_privilege` ve `pg_roles` üzerinden okur; Supabase'in yönetilen rol yapısında beklenmedik fark çıkabilir (anlaşılır hata ile durur).
* `claim_active` iken TTL dolana kadar (varsayılan 2 dk) yeni deneme beklenir.
* B1 yarış koşulu (bölüm 7) yalnız B1 kodunda çözülür; SQL tek başına orphan'ı önleyemez.
* `workspace_bootstrap` satırı elle silinebilir (teslim-öncesi sıfırlama için bilerek açık).
