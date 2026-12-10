-- ROLLBACK (VERİ KAYBI İÇERİR; yedekten sonra)
-- PRODUCTION için HAZIRLANDI — UYGULANMADI. Çalıştırmak için ayrı açık onay gerekir (ref ydiwvebwqbftxqkxrtls).
-- Çalıştıran rol: SQL Editor 'postgres'. Staging'de (yprmrkvikhijxznwvjni) aynı metin uygulanıp doğrulandı.
-- Önce docs/migrations/production-carousel/README.md ön-kontrollerini yapın.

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
