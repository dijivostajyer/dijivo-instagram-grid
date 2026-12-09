-- DOĞRULAMA (yalnızca SELECT). Önce STAGING'de (yprmrkvikhijxznwvjni) çalıştırıp sonucu 01-forward.sql beklentisiyle karşılaştırın;
-- production'da ise 01-forward.sql uygulandıktan SONRA aynı sorgu çalıştırılır. Hiçbir şeyi değiştirmez.

-- 1) Kolon: beklenen -> jsonb | NO | '[]'::jsonb
select data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'workspace_posts' and column_name = 'extra_image_paths';

-- 2) Kısıt: beklenen -> contype 'c', convalidated true, tanım aşağıdaki 'expected' ile aynı (normalize)
select c.contype, c.convalidated, pg_get_constraintdef(c.oid) as tanim,
       regexp_replace(lower(pg_get_constraintdef(c.oid)), '\s|[()]|::[a-z_]+', '', 'g')
         = regexp_replace(lower('CHECK (CASE WHEN jsonb_typeof(extra_image_paths) = ''array'' THEN jsonb_array_length(extra_image_paths) <= 9 ELSE false END)'), '\s|[()]|::[a-z_]+', '', 'g') as beklenenle_ayni
from pg_constraint c
where c.conname = 'workspace_posts_extra_image_paths_chk' and c.conrelid = 'public.workspace_posts'::regclass;

-- 3) Veri: beklenen -> hepsi dizi, uzunluk <= 9
select jsonb_typeof(extra_image_paths) as tip, max(jsonb_array_length(extra_image_paths)) as en_uzun, count(*) as satir
from public.workspace_posts group by 1;

-- 4) RLS hâlâ açık mı
select relrowsecurity from pg_class where oid = 'public.workspace_posts'::regclass;
