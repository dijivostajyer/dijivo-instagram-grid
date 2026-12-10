# Production yedekleme ve migration planı (HAZIRLIK — hiçbir adım çalıştırılmadı)

Production ref: `ydiwvebwqbftxqkxrtls`. Bu belge yalnızca plandır; her adım ayrı onayla yürütülür.

## 0. Yedek seçenekleri
| Seçenek | Kapsam | Not |
|---|---|---|
| Supabase PITR | Tüm veritabanı, saniye düzeyinde geri dönüş | Pro plan + PITR eklentisi gerekir. Dashboard → Database → Backups'ta "Point in Time" görünüyorsa açık. Storage **nesneleri** kapsamaz. |
| Supabase günlük yedek | Günlük tam DB anlık görüntüsü | Planınıza bağlı; son yedeğin zamanı migration anından eskiyse yetersiz. Storage nesnelerini kapsamaz. |
| Manuel `pg_dump` (yalnız `workspace_posts` veya tüm `public`) | Seçilen tablolar | Operatör bilgisayarından, salt okunur bağlantı dizesiyle; dosya şifreli diske alınır. Bu migration yalnızca bu tabloyu etkiler. |
| Uygulamanın yedek sistemi (`/api/backup`) | DB satırları + medya, ZIP | **Dosya sistemi** (`BACKUP_DIR`) kullanır; Vercel'de kalıcı disk olmadığından Vercel üzerinde güvenilir **değildir**. cPanel barındırmada geçerlidir. |

Öneri: (a) Dashboard'dan PITR/son yedek durumunu doğrula ve not et; (b) migration'dan hemen önce `workspace_posts` için manuel `pg_dump`; (c) hosting cPanel ise ek olarak uygulama yedeği. Bu migration veri değiştirmediği için (kolon ekler, satırlar `'[]'` alır) PITR tek başına yeterlidir; manuel döküm ek güvencedir.

## 1. Migration öncesi doğrulama (salt okunur)
1. `00-precheck-readonly.sql`: kolon yok, kısıt yok, yedek tablo yok olmalı. Çıkan `satir_sayisi` ve `ozet_oncesi` kaydedilir.
2. Düşük trafikli bir zaman seçilir. Açık uzun transaction yok mu (`pg_stat_activity`) bakılır (kısıt eklemek kısa tarama kilidi alır, `lock_timeout 5s` korur).
3. Yedek (bölüm 0) tamamlandı ve zamanı kaydedildi.

## 2. Uygulama
`01-forward.sql`, SQL Editor'de `postgres` rolüyle, tek çalıştırmada. Hata verirse tüm işlem geri alınır (begin/commit içinde).

## 3. Uygulama sonrası doğrulama
1. `04-verify-readonly.sql`: jsonb / NO / `'[]'::jsonb`; kısıt `c`, `convalidated=true`, `beklenenle_ayni=true`; tüm satırlar dizi ve uzunluk 0; RLS açık.
2. `00` içindeki satır sayısı ve `ozet_oncesi` sorgusu tekrar: değerler aynı olmalı.
3. Uygulamadan elle: giriş, tek fotoğraflı gönderi, 2 ve 10 fotoğraflı carousel (yenileme sonrası kalıcılık), paylaşım linki ve sırası, JPEG dışa aktarma.

## 4. Rollback kararı
- Kolona henüz hiç carousel yazılmadıysa (`select count(*) from workspace_posts where extra_image_paths <> '[]'` = 0): doğrudan `03-rollback.sql` (veri kaybı yok).
- Carousel verisi oluştuysa: önce `02-backup-before-rollback.sql` (ayrı işlem, sayı doğrulamalı), sonra uygulama kodunu kolon yazmayan sürüme döndür, sonra `03-rollback.sql`. `03` yedek yoksa/uyuşmuyorsa kendini durdurur.
- Kolon kalırsa zararsızdır; "acil geri alma" yerine kodu geri almak çoğu durumda yeterlidir (kod kolon yokken de çalışır).
- Felaket durumu: PITR ile migration öncesi ana geri dönüş (Storage nesneleri ayrıca korunur; bu migration onlara dokunmaz).

## 5. Sıra
Yedek → `00` → `01` → `04` → env girişi → build/deploy → elle kontrol. Kod, kolon yokken de çalıştığı için deploy migration'dan önce de zararsızdır; ancak carousel ek fotoğrafları kolon gelene kadar kalıcı olmaz.
