-- ÖN KONTROL (yalnızca SELECT; veri/şema değiştirmez). UYGULANMADI — production'da çalıştırmak için ayrı onay gerekir.
-- Beklenen (temiz) durum: 1) kolon yok, 2) kısıt yok, 3) yedek tablo yok, 4) satır sayısı kaydedilir.

select 'kolon_var' as kontrol, exists (
  select 1 from information_schema.columns
  where table_schema = 'public' and table_name = 'workspace_posts' and column_name = 'extra_image_paths') as sonuc;

select 'kisit_var' as kontrol, exists (
  select 1 from pg_constraint
  where conname = 'workspace_posts_extra_image_paths_chk' and conrelid = 'public.workspace_posts'::regclass) as sonuc;

select 'yedek_tablo_var' as kontrol, to_regclass('public.workspace_posts_extra_image_paths_backup') is not null as sonuc;

-- İleri SQL öncesi/sonrası karşılaştırma için: toplam satır ve temel kolon özeti (hash).
select count(*) as satir_sayisi,
       md5(string_agg(user_id::text || id::text || coalesce(image_path, ''), ',' order by user_id, id)) as ozet_oncesi
from public.workspace_posts;

-- RLS açık mı (yeni kolon mevcut politikalarla korunur).
select relrowsecurity as rls_acik from pg_class where oid = 'public.workspace_posts'::regclass;
