# ÖNERİ (UYGULANMADI): Carousel ek fotoğrafları için `extra_image_paths`

Durum: **yalnızca öneri.** `supabase/migrations/` altına konmadı, hiçbir ortamda çalıştırılmadı, SQL'in hiçbir parçası bir veritabanında denenmedi. Staging uygulaması için ayrıca açık onay gerekir.

Doğrulanmış staging ön durumu (ref `yprmrkvikhijxznwvjni`): `public.workspace_posts` var; `extra_image_paths` kolonu yok; `workspace_posts_extra_image_paths_chk` sorgusu 0 satır; `to_regclass('public.workspace_posts_extra_image_paths_backup')` NULL.

## Neden
`workspace_posts` yalnızca `image_path`, `video_path`, `cover_path` tutuyor. Carousel'in ek fotoğrafları (`Post.extraImageUrls`) Supabase modunda kalıcı değil; sayfa yenilenince kaybolur.

## Veri biçimi (uygulama koduyla uyumlu)
- Kolon: `extra_image_paths jsonb`, **string dizisi**, sıralı. Sıra = carousel sırası (ana görsel `image_path`, ardından bu dizi).
- Öğe biçimi mevcut `image_path`/`video_path`/`cover_path` ile aynıdır: **`storage:` öneki olmadan çıplak yol** `<userId>/<purpose>/<uuid>.<ext>` (bucket `workspace-media`). Uygulama yazarken `stored()` ile ön eki soyar (`src/lib/workspace-store.ts`), okurken `ref()` ile `storage:workspace-media/` önekini ekler. (`stored()` http(s)/data değerlerini olduğu gibi bırakır; ilk migrationdaki kolon yorumu da buna izin verir.)
- Alan eşlemesi: DB `extra_image_paths` ↔ uygulama `Post.extraImageUrls` (en fazla 9 öğe).
- Sınır: en fazla **9 ek fotoğraf + ana fotoğraf = 10**. Uygulamadaki `MAX_CAROUSEL_IMAGES = 10` ile ve paylaşım doğrulamasındaki `extraImageUrls.length < 10` ile aynı.

## 1) İleri SQL — tekrar çalıştırılabilir, sessizce yanlış kabul etmez
Bu betik **yalnızca ileri değişikliği** yapar; yedek ve rollback ile karıştırılmamıştır (aşağıda ayrı betikler). Storage bucket'larına, Storage politikalarına, mevcut RLS politikalarına veya başka tabloya dokunmaz.

Kısıt kontrolü: aynı adlı kısıt yoksa oluşturulur; varsa türü `check`, doğrulanmış (`convalidated`) ve tanımı — boşluk, parantez ve tip dönüşümü (`::text` vb.) farkları yok sayılarak — beklenenle aynı olmalıdır. **Farklıysa betik hata verip durur** (kısıt değiştirilmez/silinmez). Karşılaştırma yalnızca *tekrar çalıştırma* yolunda kullanılır; ilk (temiz) çalıştırmada kısıt doğrudan oluşturulur. Biçim farkı yüzünden yanlışlıkla *kabul* edilme riski yoktur; en kötü durum yanlış *ret*tir (güvenli yön).

```sql
begin;
set local lock_timeout = '5s';   -- tabloyu uzun süre kilitleyip takılmasın

alter table public.workspace_posts
  add column if not exists extra_image_paths jsonb not null default '[]'::jsonb;

do $$
declare
  c record;
  norm constant text := '\s|[()]|::[a-z_]+';
  expected_def constant text :=
    'CHECK (CASE WHEN jsonb_typeof(extra_image_paths) = ''array'' THEN jsonb_array_length(extra_image_paths) <= 9 ELSE false END)';
begin
  select c2.contype, c2.convalidated, pg_get_constraintdef(c2.oid) as def
    into c
  from pg_constraint c2
  where c2.conname = 'workspace_posts_extra_image_paths_chk'
    and c2.conrelid = 'public.workspace_posts'::regclass;

  if not found then
    alter table public.workspace_posts
      add constraint workspace_posts_extra_image_paths_chk
      check (
        case
          when jsonb_typeof(extra_image_paths) = 'array'
            then jsonb_array_length(extra_image_paths) <= 9
          else false
        end
      );
  elsif c.contype <> 'c'
     or not c.convalidated
     or regexp_replace(lower(c.def), norm, '', 'g')
        is distinct from regexp_replace(lower(expected_def), norm, '', 'g') then
    raise exception
      'workspace_posts_extra_image_paths_chk zaten var ama tür/doğrulama/tanım beklenenden farklı. Sessizce kabul edilmedi, işlem durduruldu. Mevcut: %', c.def;
  end if;
end;
$$;

comment on column public.workspace_posts.extra_image_paths is
  'Carousel: image_path''ten sonra gelen ek fotoğraflar (sıralı), çıplak workspace-media yolları (storage: öneki yok) dizisi. En fazla 9 (toplam 10).';

commit;
```

Notlar:
- `expected_def` ilk kez staging'de doğrulanacak: kısıt oluştuktan sonra `select pg_get_constraintdef(oid) from pg_constraint where conname = 'workspace_posts_extra_image_paths_chk';` çıktısı normalize edilmiş haliyle `expected_def` ile eşleşmeli. Eşleşmezse yalnızca bu sabit güncellenir.
- DB kısıtı yalnızca "dizi ve ≤ 9 öğe"yi garanti eder. Öğelerin **string** olması DB'de zorlanmaz (CHECK içinde alt sorgu olmaz); bu, uygulamadaki doğrulamaya (`isOptionalStringArray`, paylaşım doğrulayıcıları) bırakılmıştır.
- Aynı ad/farklı tanım karşılaşılırsa uyuşmazlık elle incelenir; betik hiçbir şeyi ezmez.
- DDL sonrası PostgREST şema önbelleği Supabase'de otomatik yenilenir; yenilenmezse `notify pgrst, 'reload schema';` çalıştırılır.
- Tablo kilidi: kolon ekleme sabit default ile satırları yeniden yazmaz (Postgres 11+); kısıt ekleme kısa süreli tarama yapar.

## 2) Rollback öncesi yedek — AYRI betik, ileri SQL ile karıştırılmaz
Yalnızca kolon **kullanıma girdikten sonra** rollback yapılacaksa gerekir. Yedek, rollback'ten **önce** ve **ayrı işlemde** alınır. Mevcut bir yedek tablo varsa (önceki denemeden kalma) betik **durur**: eski yedek korunur.

Sahiplik/erişim: tabloyu betiği çalıştıran rol (Supabase SQL Editor'de `postgres`) oluşturur ve sahibi olur. RLS açık ve politika yoktur; `PUBLIC`, `anon`, `authenticated` ve `service_role` (uygulama sunucusu) erişimi kapalıdır; yedeği yalnızca operatör (tablo sahibi) okur. (`FORCE ROW LEVEL SECURITY` bilerek kullanılmadı: sahibin kendi yedeğini okuyamaması riskini önler.) Betiği RLS'e tabi bir rolle çalıştırmayın; kaynak okuması sessizce eksik kalırdı — bunu aşağıdaki sayı doğrulaması yakalar ve işlemi geri alır.

```sql
begin;
set local lock_timeout = '5s';

do $$
begin
  if to_regclass('public.workspace_posts_extra_image_paths_backup') is not null then
    raise exception
      'public.workspace_posts_extra_image_paths_backup zaten var. Eski yedek korunuyor; işlem durduruldu. Önce mevcut yedeği inceleyin/dışa aktarın, sonra elle yeniden adlandırın veya silin.';
  end if;
end;
$$;

-- IF NOT EXISTS yok. Tip güvenli: dizi olmayan beklenmeyen değerler de yedeğe alınır;
-- dizi ise yalnızca boş olmayanlar. CASE, dizi olmayan değerde jsonb_array_length hatasını önler.
create table public.workspace_posts_extra_image_paths_backup as
select user_id, id, extra_image_paths, now() as backed_up_at
from public.workspace_posts
where case
        when jsonb_typeof(extra_image_paths) = 'array'
          then jsonb_array_length(extra_image_paths) > 0
        else true
      end;

alter table public.workspace_posts_extra_image_paths_backup enable row level security;
revoke all on table public.workspace_posts_extra_image_paths_backup
  from public, anon, authenticated, service_role;

comment on table public.workspace_posts_extra_image_paths_backup is
  'GEÇİCİ rollback yedeği. Uygulama erişimi kapalı. Kullanım sonrası operatör elle siler.';

-- Aynı işlemde sayı doğrulaması: eşleşmezse tüm işlem geri alınır (yedek kalmaz).
do $$
declare src bigint; bak bigint;
begin
  select count(*) into src from public.workspace_posts
   where case when jsonb_typeof(extra_image_paths) = 'array'
              then jsonb_array_length(extra_image_paths) > 0 else true end;
  select count(*) into bak from public.workspace_posts_extra_image_paths_backup;
  if src <> bak then
    raise exception 'Yedek satır sayısı (%) kaynakla (%) eşleşmiyor; işlem geri alınıyor.', bak, src;
  end if;
end;
$$;

commit;
```

## 3) Rollback — VERİ KAYBI İÇERİR, ayrı betik
**Yalnızca yukarıdaki yedek başarıyla alındıktan sonra çalıştırılmalıdır.** Betik kendini korur: kolonda ek fotoğraf/geçersiz değer varken yedek tablo yoksa veya satır sayısı uyuşmuyorsa **durur**; hiçbir şey silmez.

```sql
begin;
set local lock_timeout = '5s';

do $$
declare src bigint; bak bigint;
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'workspace_posts'
      and column_name = 'extra_image_paths'
  ) then
    select count(*) into src from public.workspace_posts
     where case when jsonb_typeof(extra_image_paths) = 'array'
                then jsonb_array_length(extra_image_paths) > 0 else true end;
    if src > 0 then
      if to_regclass('public.workspace_posts_extra_image_paths_backup') is null then
        raise exception 'Kolonda % satır ek fotoğraf var ama yedek tablo yok; rollback durduruldu.', src;
      end if;
      select count(*) into bak from public.workspace_posts_extra_image_paths_backup;
      if bak <> src then
        raise exception 'Yedek (%) kaynakla (%) uyuşmuyor; rollback durduruldu.', bak, src;
      end if;
    end if;
  end if;
end;
$$;

alter table public.workspace_posts drop constraint if exists workspace_posts_extra_image_paths_chk;
alter table public.workspace_posts drop column if exists extra_image_paths;

commit;
```
**Uyarı:** Rollback, `extra_image_paths` kolonunu siler; bu kolondaki **tüm carousel ek fotoğraf referansları kalıcı olarak kaybolur** (geri alma sonrası carousel'ler yalnızca `image_path` ana görseliyle kalır). Storage'daki dosyalar silinmez ama gönderilere bağlı olmaktan çıkar (yetim kalır). Yedek tablo veriyi korur ama uygulama tarafından okunamaz; kullanım sonrası operatör elle siler. **Kod tarafı:** rollback'ten önce uygulama kodunun kolonu yazan/okuyan sürümü geri alınmalıdır; aksi halde Supabase yazımları kolon yok hatası verir.

## Etki ve güvenlik (üç betikle tutarlı)
- **İleri:** Mevcut satırlar `'[]'` alır; tek fotoğraflı gönderiler değişmez. Tekrar çalıştırılabilir; veri değiştirmez. Aynı adlı farklı kısıt bulunursa durur.
- **Kısıt:** Değer JSON dizisi ve ≤ 9 öğe (ana görsel dahil toplam 10). Dizi olmayan değer reddedilir. Öğe tipi uygulamada doğrulanır.
- **RLS:** `workspace_posts` üzerinde zaten açık; yeni kolon aynı politikalarla korunur, ek politika gerekmez.
- **Storage:** Hiçbir betik bucket'lara veya Storage politikalarına dokunmaz; yollar mevcut `workspace-media` bucket'ını ve `${userId}/...` ön ekini kullanır.
- **Yedek tablosu:** RLS açık, politika yok, PUBLIC/anon/authenticated/service_role erişimi kapalı; sayı doğrulaması yoksa işlem geri alınır; mevcut yedek ezilmez.

## Uygulama sonrası kod işi (henüz yapılmadı)
`src/lib/workspace-store.ts`: yazarken `extra_image_paths: (post.extraImageUrls ?? []).map(upload → stored)` (çıplak yol), okurken `(row.extra_image_paths as unknown[]).map(ref)` ile `extraImageUrls`'e çevir. **Kolon varken** yazılmalıdır (kolon yokken `upsert` bilinmeyen kolon hatası verir): kod ancak migration uygulandıktan sonra yayınlanmalıdır. Test: `workspace-store` testlerine ek fotoğraf gidiş-dönüş (yazma biçimi çıplak yol, okuma `storage:workspace-media/` önekli).

## Önerilen sıra
1. Açık onay. 2. Yalnızca **staging** (`yprmrkvikhijxznwvjni`) üzerinde, SQL Editor'de `postgres` rolüyle ileri SQL'i uygula; `expected_def` doğrula. 3. Kod bağlama + test. 4. Staging'de elle doğrula. 5. Production'a ayrı onay.
