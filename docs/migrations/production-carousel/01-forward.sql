-- İLERİ: extra_image_paths kolonu + kısıt
-- PRODUCTION için HAZIRLANDI — UYGULANMADI. Çalıştırmak için ayrı açık onay gerekir (ref ydiwvebwqbftxqkxrtls).
-- Çalıştıran rol: SQL Editor 'postgres'. Staging'de (yprmrkvikhijxznwvjni) aynı metin uygulanıp doğrulandı.
-- Önce docs/migrations/production-carousel/README.md ön-kontrollerini yapın.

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
