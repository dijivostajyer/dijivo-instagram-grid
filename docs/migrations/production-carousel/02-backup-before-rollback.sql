-- ROLLBACK ÖNCESİ YEDEK (yalnızca kolon kullanıma girdiyse)
-- PRODUCTION için HAZIRLANDI — UYGULANMADI. Çalıştırmak için ayrı açık onay gerekir (ref ydiwvebwqbftxqkxrtls).
-- Çalıştıran rol: SQL Editor 'postgres'. Staging'de (yprmrkvikhijxznwvjni) aynı metin uygulanıp doğrulandı.
-- Önce docs/migrations/production-carousel/README.md ön-kontrollerini yapın.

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
