-- B9-C6: F6 için SALT OKUNUR uygunluk RPC'si: workspace_bootstrap_pending_check(p_user_id).
--
-- İLERİ YÖNLÜ; hiçbir tablo/veri/mevcut fonksiyon değiştirilmez, silinmez. Bu migration'ın hiçbir veritabanına
-- uygulandığı iddia EDİLMEZ; staging uygulaması ayrı onaya bağlıdır. Yerel PostgreSQL 19 testi (repo dışı harness,
-- b9c6-pending-check.test.mjs) gerçek PostgreSQL 17.12 / Supabase davranışını KANITLAMAZ.
--
-- Sözleşme (docs/f6-readonly-rpc-onerisi.md, B9-C4 değerlendirmesi):
--   * YALNIZ okur: claim almaz, hiçbir satırı değiştirmez.
--   * Çıktı yalnız iki boolean: owner_assigned, pending_is_user. claim_id / claim_expires_at / pending_user_id DÖNMEZ.
--   * pending_is_user = owner boş VE kayıtlı pending_user_id = p_user_id VE o kullanıcı auth.users'ta var.
--   * Kimlik parametreyle gelir (auth.uid() KULLANILMAZ: servis anahtarıyla çağrıda JWT sub yoktur). Çağıran yalnız
--     service_role'dür (sunucu, oturumdan doğruladığı kimliği geçirir); anon/authenticated EXECUTE alamaz.
--   * SECURITY DEFINER: service_role'ün workspace_bootstrap üzerinde pending_user_id kolon yetkisi YOKTUR (B2 belgesi).
--     search_path = pg_catalog, pg_temp (B2 kuralı; B2 E bloğunun doğruladığı değer).

-- 0. Ön kontrol: B2 uygulanmış olmalı (claim kolonları ve claim RPC'leri), roller ve yetkiler.
do $do$
declare
  v_role_oid oid := to_regrole(quote_ident(current_user))::oid;
  v_super boolean;
  v_bypass boolean;
  v_service oid := to_regrole('service_role')::oid;
  v_owner oid;
  c text;
begin
  select r.rolsuper, r.rolbypassrls into v_super, v_bypass from pg_catalog.pg_roles r where r.rolname = current_user;
  if v_super is null then
    raise exception 'b9c6_preflight: % rolü pg_roles içinde bulunamadı', current_user;
  end if;
  if v_service is null then
    raise exception 'b9c6_preflight: service_role rolü yok (Supabase dışı ortam?)';
  end if;
  if to_regclass('public.workspace_bootstrap') is null or to_regclass('auth.users') is null then
    raise exception 'b9c6_preflight: public.workspace_bootstrap veya auth.users yok';
  end if;
  foreach c in array array['owner_id', 'pending_user_id', 'claim_id', 'claim_expires_at'] loop
    if not exists (select 1 from pg_catalog.pg_attribute a
                    where a.attrelid = 'public.workspace_bootstrap'::regclass and a.attname = c and a.attnum > 0 and not a.attisdropped) then
      raise exception 'b9c6_preflight: workspace_bootstrap.% yok (B2 migration''ı 20261126100000 uygulanmamış)', c;
    end if;
  end loop;
  if to_regprocedure('public.workspace_bootstrap_claim_set_owner(uuid, uuid)') is null then
    raise exception 'b9c6_preflight: B2 claim RPC''leri yok (20261126100000 uygulanmamış)';
  end if;
  -- B2 fonksiyonlarıyla AYNI sahip olmalı (aynı yürütücü rol): aksi halde sahip yetkileri farklı olabilir.
  select p.proowner into v_owner from pg_catalog.pg_proc p where p.oid = to_regprocedure('public.workspace_bootstrap_claim_set_owner(uuid, uuid)');
  if v_owner <> v_role_oid then
    raise exception 'b9c6_preflight: B2 fonksiyonlarının sahibi %; bu migration aynı rolle çalıştırılmalı (şu an %)', pg_get_userbyid(v_owner), current_user;
  end if;
  if not has_schema_privilege(v_role_oid, 'auth', 'USAGE') or not has_table_privilege(v_role_oid, 'auth.users', 'SELECT') then
    raise exception 'b9c6_preflight: % rolünün auth.users SELECT yetkisi yok', current_user;
  end if;
  if not (has_table_privilege(v_role_oid, 'public.workspace_bootstrap', 'SELECT')) then
    raise exception 'b9c6_preflight: % rolünün workspace_bootstrap SELECT yetkisi yok', current_user;
  end if;
  if not (v_super or v_bypass) and exists (
    select 1 from pg_catalog.pg_class k
     where k.oid = to_regclass('public.workspace_bootstrap') and (k.relowner <> v_role_oid or k.relforcerowsecurity)) then
    raise exception 'b9c6_preflight: % rolü workspace_bootstrap üzerinde RLS''yi atlayamaz', current_user;
  end if;
  if not (v_super or v_bypass) and exists (
    select 1 from pg_catalog.pg_class k where k.oid = to_regclass('auth.users') and k.relrowsecurity) then
    raise exception 'b9c6_preflight: auth.users üzerinde RLS açık ve % rolü RLS''yi atlayamaz', current_user;
  end if;
  -- Aynı ada farklı imzalı/sahipli bir fonksiyon varsa sessizce devam edilmez.
  if exists (select 1 from pg_catalog.pg_proc p
              where p.pronamespace = 'public'::regnamespace and p.proname = 'workspace_bootstrap_pending_check'
                and (p.oid <> coalesce(to_regprocedure('public.workspace_bootstrap_pending_check(uuid)')::oid, 0::oid) or p.proowner <> v_role_oid)) then
    raise exception 'b9c6_preflight: workspace_bootstrap_pending_check farklı imza/sahiple zaten var; elle incelenmeli';
  end if;
end
$do$;

-- 1. Fonksiyon (STABLE: veri değiştirmez).
create or replace function public.workspace_bootstrap_pending_check(p_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_row public.workspace_bootstrap%rowtype;
begin
  if p_user_id is null then
    raise exception 'bootstrap_claim_invalid_argument' using errcode = '22023';
  end if;
  select * into v_row from public.workspace_bootstrap as b where b.id;
  if not found then
    return jsonb_build_object('owner_assigned', false, 'pending_is_user', false);
  end if;
  if v_row.owner_id is not null then
    return jsonb_build_object('owner_assigned', true, 'pending_is_user', false);
  end if;
  return jsonb_build_object(
    'owner_assigned', false,
    'pending_is_user', (v_row.pending_user_id is not null
                        and v_row.pending_user_id = p_user_id
                        and exists (select 1 from auth.users as u where u.id = p_user_id)));
end
$fn$;

-- 2. ACL: yalnız service_role (B2 D3 deseni).
revoke all on function public.workspace_bootstrap_pending_check(uuid) from public, anon, authenticated, service_role;
grant execute on function public.workspace_bootstrap_pending_check(uuid) to service_role;

-- 3. Son doğrulama: sağlanmazsa migration (transaction) geri alınır.
do $do$
declare
  v_proc pg_proc%rowtype;
  v_exec_oid oid := to_regrole(quote_ident(current_user))::oid;
  v_service oid := to_regrole('service_role')::oid;
begin
  select * into v_proc from pg_catalog.pg_proc where oid = to_regprocedure('public.workspace_bootstrap_pending_check(uuid)');
  if v_proc.oid is null then raise exception 'b9c6_e: fonksiyon oluşturulamadı'; end if;
  if not v_proc.prosecdef then raise exception 'b9c6_e: SECURITY DEFINER değil'; end if;
  if v_proc.provolatile <> 's' then raise exception 'b9c6_e: STABLE değil'; end if;
  if not ('search_path=pg_catalog, pg_temp' = any (coalesce(v_proc.proconfig, array[]::text[]))) then
    raise exception 'b9c6_e: search_path sabitlenmemiş';
  end if;
  if v_proc.proowner <> v_exec_oid then
    raise exception 'b9c6_e: sahip % (beklenen %)', pg_get_userbyid(v_proc.proowner), current_user;
  end if;
  if exists (
    select 1 from aclexplode(coalesce(v_proc.proacl, acldefault('f', v_proc.proowner))) a
     where a.privilege_type = 'EXECUTE' and a.grantee <> v_proc.proowner and a.grantee <> v_service) then
    raise exception 'b9c6_e: sahip ve service_role dışında EXECUTE alıcısı var (PUBLIC/anon/authenticated dahil)';
  end if;
  if not has_function_privilege(v_service, v_proc.oid, 'EXECUTE') then
    raise exception 'b9c6_e: service_role için EXECUTE yok';
  end if;
end
$do$;
