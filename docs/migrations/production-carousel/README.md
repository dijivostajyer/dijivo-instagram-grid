# Production migration: `workspace_posts.extra_image_paths` (carousel)

**Durum: HAZIR, UYGULANMADI.** Production (`ydiwvebwqbftxqkxrtls`) üzerinde hiçbir SQL çalıştırılmadı, bağlanılmadı. Uygulama için ayrı açık onay gerekir. Dosyalar bilerek `supabase/migrations/` dışında tutuldu (otomatik uygulanmasın).

| Dosya | Amaç | Veri değiştirir mi |
|---|---|---|
| `00-precheck-readonly.sql` | Ön durum + öncesi özet (hash) | Hayır (SELECT) |
| `01-forward.sql` | Kolon + CHECK kısıtı | Şema: evet; mevcut veri: hayır |
| `04-verify-readonly.sql` | Uygulama sonrası doğrulama (staging'de de çalıştırıldı) | Hayır (SELECT) |
| `02-backup-before-rollback.sql` | Rollback öncesi yedek tablosu | Yeni tablo |
| `03-rollback.sql` | Kolon/kısıt kaldırır | **Evet (carousel ek yolları kaybolur)** |

Staging ile birebir (staging'de 04 ile doğrulandı: jsonb, NOT NULL, default `'[]'::jsonb`, CHECK mevcut + convalidated + beklenenle aynı, 12 satır dizi/uzunluk 0, RLS açık): `01-forward.sql` gövdesi, staging'de uygulanıp doğrulanan `PROPOSAL-carousel-extra-image-paths.md` §1 ile aynı metindir (üst yorum satırları hariç). Kolon: `jsonb not null default '[]'`, kısıt: `workspace_posts_extra_image_paths_chk` (dizi ve ≤ 9 öğe), staging'de kısıt doğrulanmış (`convalidated`).

## Mevcut satırlar etkilenir mi?
- `ADD COLUMN … NOT NULL DEFAULT '[]'` (sabit default, PG ≥ 11): satırlar yeniden yazılmaz, hepsi `'[]'` okur. Mevcut kolon değerleri değişmez; tek fotoğraflı gönderiler aynen çalışır.
- CHECK kısıtı: tüm satırlar `'[]'` olduğundan ihlal imkânsız; ekleme kısa bir tabloyu-tarama kilidi alır, `lock_timeout 5s` ile korunur (takılırsa hata verip geri alınır).
- RLS/politikalar, Storage bucket'ları ve diğer tablolar değişmez. Yeni kolon mevcut satır politikalarıyla korunur.
- Doğrulama: ön kontroldeki `ozet_oncesi` hash'i ile aynı sorgu sonrası aynı olmalı; satır sayısı eşit olmalı.

## Kısıt ve veri doğrulama koşulları
- DB: `jsonb_typeof = 'array'` ve `jsonb_array_length ≤ 9` (ana görsel + 9 = 10; uygulamadaki `MAX_CAROUSEL_IMAGES = 10` ile aynı).
- Öğelerin string olması DB'de zorlanmaz; uygulama doğrular (`isOptionalStringArray`, paylaşım doğrulayıcıları).
- Aynı adlı farklı kısıt varsa betik hata verip durur; ezmez.

## Uygulama (onay sonrası) sırası
1. Ön kontrol (`00`). Beklenen: kolon yok, kısıt yok, yedek tablo yok. Farklıysa dur.
2. Operatör gözetiminde, `postgres` rolüyle `01-forward.sql` (tek işlem).
3. Doğrula: kolon var, kısıt `convalidated`, satır sayısı ve hash aynı, `select count(*) from workspace_posts where extra_image_paths <> '[]'` = 0.
4. **Sonra** kodu yayınla. Kod sırası önemli: kolon yokken eski kod çalışır; yeni kod kolon yokken de çalışır (PGRST204/42703 → kolonsuz yeniden dener, carousel ek fotoğrafları kalıcı olmaz). Yani önce migration, sonra kod en güvenli yoldur; ters sıra veri kaybettirmez ama ek fotoğraflar kalıcı olmaz.

## Yedek ve rollback planı
- İleri SQL veri değiştirmediği için ileri öncesi veri yedeği gerekmez; yine de uygulamadan önce Supabase PITR/günlük yedek durumu doğrulanmalı ve `workspace_posts` için manuel `pg_dump` alınmalıdır (ayrıntı: `BACKUP-AND-ROLLBACK-PLAN.md`). Uygulamanın `/api/backup` sistemi dosya sistemi kullandığından Vercel'de güvenilir değildir.
- Rollback yalnızca kolon kullanıma girdikten sonra gerekirse: önce `02` (ayrı işlem, sayı doğrulamalı), sonra `03`. `03` yedek yoksa/uyuşmuyorsa kendini durdurur. Rollback öncesi yeni kod sürümü geri alınmalı (kolonu yazan sürüm). Dosyalar Storage'da kalır (yetim).
- Henüz kimse carousel kullanmadıysa (`extra_image_paths <> '[]'` = 0) `03` yedeksiz çalışır ve veri kaybı olmaz.

## Yedek sistemi uyumu (denetlendi)
`backup` paketi `to_jsonb(satır)` ile tüm kolonları alır; geri yükleme `jsonb_populate_record` ile yalnızca yedek satırında olan kolonları yazar. Eski yedek (kolonsuz) yeni şemaya geri yüklenince `extra_image_paths` default `'[]'` olur; yeni yedek kolonsuz şemaya geri yüklenirse fazla anahtar yok sayılır. `BACKUP_SCHEMA_VERSION` değişmesi gerekmez.

## Staging uyumu
Staging şeması = bu betiğin sonucu (kolon, default, NOT NULL, aynı kısıt adı/tanımı). Uygulama kodu staging'de uçtan uca doğrulandı (1/2/10 fotoğraf, yenileme sonrası kalıcılık, paylaşım sırası). Production'da fark yalnızca kolonun henüz olmamasıdır; kod bu durumda zarifçe düşer.

## İlgili belgeler
`BACKUP-AND-ROLLBACK-PLAN.md` (yedek ve rollback adımları), `PRODUCTION-ENV.md` (Vercel Production değişkenleri).
