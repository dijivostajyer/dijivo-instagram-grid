-- Paket B2: SECURITY DEFINER / ACL pekiştirme + bootstrap claim altyapısı (B1 hazırlığı).
--
-- İLERİ YÖNLÜ, ESKİ MİGRATION'LARI DEĞİŞTİRMEZ. Hiçbir tablo/veri silinmez; DROP TABLE, TRUNCATE ve CASCADE yoktur.
-- Bu migration'ın hiçbir veritabanına uygulandığı iddia edilmez; uygulama ayrı bir karardır (bkz. docs/migrations/B2-*.md).
-- Yerel statik testler gerçek PostgreSQL/Supabase davranışını KANITLAMAZ; staging doğrulaması zorunludur.
--
-- Kapsam
--   0. Preflight: rol, katalog, yetki ve şema durumu doğrulanır; yetersizse HİÇBİR şey değişmeden durur.
--   A. Eski INVOKER trigger fonksiyonlarında search_path sabitleme + gereksiz EXECUTE yetkisini kaldırma
--      (yalnız var olanlar; gövde doğrulanamıyorsa DURUR).
--   B. Migration 15 uyumu: share_feedback_workflow_events FK'leri (feedback_id -> share_feedback.id,
--      user_id -> auth.users.id) ON DELETE RESTRICT olmalı. Yapı doğrulanır; yalnız doğrulanmış CASCADE kısıtı
--      yeniden kurulur (veri silinmez).
--   C. Migration 16'yı DOĞRULAR: ya hiç uygulanmamış (0/6 fonksiyon, 0/5 tablo) ya da tam uygulanmış olmalı; kısmi
--      durum hata verir. Gövde değiştirilmez; ACL onarılır.
--   D. workspace_bootstrap'a nullable claim kolonları + doğrulanmış CHECK kısıtları + 5 RPC.
--   E. Son doğrulama: owner, RLS bypass, tablo yetkileri, search_path, ACL; sağlanmazsa migration geri alınır.
--
-- Rol kimliği: rol OID'si `to_regrole()` ile çözülür; rol özellikleri pg_roles'tan ROL ADIYLA okunur. pg_roles'un
-- oid kolonuna bağımlılık yoktur.
--
-- Rollback: otomatik rollback ÜRETİLMEZ (güvenlik gevşetmesi olur). Güvenli geri dönüş prosedürü
--   docs/migrations/B2-definer-hardening-and-bootstrap-claim.md içindedir.

-- -----------------------------------------------------------------
-- 0. Ön kontrol (preflight)
-- -----------------------------------------------------------------

do $do$
declare
  v_role_oid oid;
  v_super boolean;
  v_bypass boolean;
  v_service oid;
  v_type text;
  v_def text;
  t text;
begin
  -- Rol çözümlemesi: current_user -> regrole (oid) ve rol özellikleri (ADLA). Çözümlenemezse açık hata.
  v_role_oid := to_regrole(quote_ident(current_user))::oid;
  if v_role_oid is null then
    raise exception 'b2_preflight: current_user (%) rolü çözümlenemedi', current_user;
  end if;
  select r.rolsuper, r.rolbypassrls into v_super, v_bypass from pg_catalog.pg_roles r where r.rolname = current_user;
  if v_super is null then
    raise exception 'b2_preflight: % rolü pg_roles içinde bulunamadı', current_user;
  end if;
  v_service := to_regrole('service_role')::oid;
  if v_service is null then
    raise exception 'b2_preflight: service_role rolü yok (Supabase dışı ortam?); EXECUTE yetkisi verilemez';
  end if;

  foreach t in array array['workspace_bootstrap', 'share_feedback', 'share_feedback_workflow_events'] loop
    if to_regclass('public.' || t) is null then
      raise exception 'b2_preflight: tablo yok: public.% (önceki migration''lar uygulanmamış)', t;
    end if;
  end loop;
  if to_regclass('auth.users') is null then
    raise exception 'b2_preflight: auth.users yok';
  end if;
  if to_regprocedure('pg_catalog.gen_random_uuid()') is null then
    raise exception 'b2_preflight: gen_random_uuid() bulunamadı (PostgreSQL 13+ gerekir)';
  end if;

  -- Yeni fonksiyonların sahibi migration'ı çalıştıran roldür (CREATE [OR REPLACE] sahibi DEĞİŞTİRMEZ; E bloğu
  -- gerçek sahibi ayrıca doğrular). Bu rolün gerekli erişimleri olmalı.
  if not has_schema_privilege(v_role_oid, 'auth', 'USAGE') then
    raise exception 'b2_preflight: % rolünün auth şeması üzerinde USAGE yetkisi yok', current_user;
  end if;
  if not has_table_privilege(v_role_oid, 'auth.users', 'SELECT') then
    raise exception 'b2_preflight: % rolünün auth.users üzerinde SELECT yetkisi yok', current_user;
  end if;
  if not (has_table_privilege(v_role_oid, 'public.workspace_bootstrap', 'SELECT')
      and has_table_privilege(v_role_oid, 'public.workspace_bootstrap', 'INSERT')
      and has_table_privilege(v_role_oid, 'public.workspace_bootstrap', 'UPDATE')
      and has_table_privilege(v_role_oid, 'public.workspace_bootstrap', 'DELETE')) then
    raise exception 'b2_preflight: % rolünün workspace_bootstrap üzerinde SELECT/INSERT/UPDATE/DELETE yetkisi yok', current_user;
  end if;
  -- RLS: SECURITY DEFINER gövdeler RLS'yi sahip olarak aşmalıdır. superuser/bypassrls aşar; aksi halde rol tablo
  -- sahibi olmalı VE FORCE ROW LEVEL SECURITY kapalı olmalı.
  if not (v_super or v_bypass) and exists (
    select 1 from pg_catalog.pg_class c
     where c.oid = to_regclass('public.workspace_bootstrap')
       and (c.relowner <> v_role_oid or c.relforcerowsecurity)) then
    raise exception 'b2_preflight: % rolü workspace_bootstrap üzerinde RLS''yi atlayamaz (superuser/bypassrls değil; tablo sahibi değil ya da FORCE RLS açık)', current_user;
  end if;
  if not (v_super or v_bypass) and exists (
    select 1 from pg_catalog.pg_class c where c.oid = to_regclass('auth.users') and c.relrowsecurity) then
    raise exception 'b2_preflight: auth.users üzerinde RLS açık ve % rolü RLS''yi atlayamaz', current_user;
  end if;
  if not has_schema_privilege(v_service, 'public', 'USAGE') then
    raise exception 'b2_preflight: service_role için public şemasında USAGE yok';
  end if;
  -- service_role'ün workspace_bootstrap üzerindeki MEVCUT yetkileri kaydedilir (yalnız bu işlemde geçerli).
  -- Yetkiler KOLON DÜZEYİNDE ölçülür: has_column_privilege tablo düzeyi VEYA kolon düzeyi yetkiyi sayar (has_table_privilege
  -- yalnız tablo düzeyine bakar ve kolon yetkileriyle çalışan en-az-ayrıcalık modelinde yanlış "yok" der). Uygulamanın gerçek
  -- ihtiyacı: SELECT(id), SELECT(owner_id), INSERT(id), UPDATE(owner_id) ve tablo DELETE.
  -- B2 bu yetkileri BİLEREK vermez ve almaz; E bloğu yalnızca B2'nin onları DARALTMADIĞINI doğrular. Yeni claim RPC'leri
  -- SECURITY DEFINER'dır ve sahip yetkisiyle çalışır: service_role için tablo/kolon yetkisi GEREKTİRMEZ (yalnız EXECUTE).
  perform set_config('b2.svc_wb_privs', concat_ws(',',
    'select_id=' || has_column_privilege(v_service, 'public.workspace_bootstrap', 'id', 'SELECT')::text,
    'select_owner_id=' || has_column_privilege(v_service, 'public.workspace_bootstrap', 'owner_id', 'SELECT')::text,
    'insert_id=' || has_column_privilege(v_service, 'public.workspace_bootstrap', 'id', 'INSERT')::text,
    'update_owner_id=' || has_column_privilege(v_service, 'public.workspace_bootstrap', 'owner_id', 'UPDATE')::text,
    'delete=' || has_table_privilege(v_service, 'public.workspace_bootstrap', 'DELETE')::text), true);

  -- Var olan claim kolonlarının tipi beklenen tip mi? (elle değiştirilmiş şemada sessizce devam edilmez)
  for t, v_type in
    select * from (values ('claim_id', 'uuid'), ('pending_user_id', 'uuid'), ('claim_expires_at', 'timestamp with time zone')) as x(c, ty)
  loop
    select format_type(a.atttypid, a.atttypmod) into v_def
      from pg_catalog.pg_attribute a
     where a.attrelid = 'public.workspace_bootstrap'::regclass and a.attname = t and a.attnum > 0 and not a.attisdropped;
    if v_def is not null and v_def <> v_type then
      raise exception 'b2_preflight: workspace_bootstrap.% tipi % (beklenen %)', t, v_def, v_type;
    end if;
  end loop;

  -- Var olan claim fonksiyonları (yeniden çalıştırma): sahibi bu rol olmalı; aksi halde CREATE OR REPLACE sahibi
  -- değiştirmeyeceği için yanlış sahipli DEFINER fonksiyon sessizce kalırdı.
  for t in
    select p.oid::regprocedure::text from pg_catalog.pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proname like 'workspace\_bootstrap\_claim\_%' and p.proowner <> v_role_oid
  loop
    raise exception 'b2_preflight: % fonksiyonunun sahibi bu rol değil; elle incelenmeli', t;
  end loop;
end
$do$;

-- -----------------------------------------------------------------
-- A. Eski INVOKER trigger fonksiyonları: search_path sabitle, EXECUTE daralt
--
--    Gerçek gövdeler (202610020003, 202610070005, 202610080002, 202610090001, 20261014150000) incelendi: yalnız
--    now(), make_interval(), NEW/OLD alan erişimi, `is distinct from` ve raise exception kullanırlar; tablo/fonksiyon/
--    tür başvurusu yoktur (pg_catalog yerleşikleri). Bu yüzden search_path = pg_catalog, pg_temp ile uyumludur.
--    Gövdede SQL anahtar sözcüğü (select/insert/update/delete/from/join/execute/perform/call), `public.`, `auth.`,
--    `extensions.` ya da `storage.` görülürse doğrulanamayan gövde kabul EDİLMEZ ve migration durur.
--
--    EXECUTE: trigger ateşlenmesi EXECUTE yetkisi gerektirmez (yetki yalnız CREATE TRIGGER sırasında, oluşturan rol
--    için denetlenir; sahip yetkisini REVOKE etmez). Yeniden CREATE TRIGGER sahibin (bu rolün) işiyse sorun olmaz;
--    farklı bir rol yeniden kuracaksa ona EXECUTE ayrıca verilmelidir (belgede).
--
--    dispatch_due_reminders KAPSAM DIŞI: 202610080001 tarafından kaldırılır (tablosu dahil); INVOKER'dır ve EXECUTE
--    yalnız service_role/postgres'tedir. Hâlâ varsa veritabanı beklenen migration sırasında değildir: DEĞİŞTİRİLMEZ,
--    ama UYARI verilir.
-- -----------------------------------------------------------------

do $do$
declare
  v_sig text;
  v_proc pg_proc%rowtype;
  v_role_oid oid := to_regrole(quote_ident(current_user))::oid;
  v_super boolean;
  v_body text;
begin
  select r.rolsuper into v_super from pg_catalog.pg_roles r where r.rolname = current_user;

  for v_sig in
    select s from unnest(array[
      'public.dijivo_touch_updated_at()',
      'public.dijivo_touch_calendar_row()',
      'public.dijivo_workspace_touch_updated_at()',
      'public.dijivo_workspace_prefs_touch()',
      'public.dijivo_instagram_import_jobs_touch_updated_at()',
      'public.share_feedback_protect_customer_fields()'
    ]) as s
  loop
    if to_regprocedure(v_sig) is null then
      raise notice 'b2_a: % yok; atlandı', v_sig;
      continue;
    end if;
    select * into v_proc from pg_catalog.pg_proc where oid = to_regprocedure(v_sig);
    if v_proc.prorettype <> 'pg_catalog.trigger'::regtype or v_proc.prokind <> 'f' then
      raise exception 'b2_a: % beklenen trigger fonksiyonu değil', v_sig;
    end if;
    if v_proc.prolang <> (select l.oid from pg_catalog.pg_language l where l.lanname = 'plpgsql') then
      raise exception 'b2_a: % plpgsql değil', v_sig;
    end if;
    if v_proc.prosecdef then
      raise exception 'b2_a: % beklenmedik biçimde SECURITY DEFINER', v_sig;
    end if;
    if v_proc.proconfig is not null and exists (select 1 from unnest(v_proc.proconfig) c where c like 'search_path=%') then
      -- Zaten sabit: yalnız beklenen değer kabul edilir.
      if not ('search_path=pg_catalog, pg_temp' = any (v_proc.proconfig)) then
        raise exception 'b2_a: % beklenmeyen bir search_path ile sabitlenmiş: %', v_sig, v_proc.proconfig;
      end if;
    end if;
    -- Gövde doğrulaması: `is distinct from` ifadesi çıkarıldıktan sonra SQL anahtar sözcüğü / nitelikli şema yok.
    v_body := regexp_replace(v_proc.prosrc, '\mdistinct\s+from\M', '', 'gi');
    if v_body ~* '\m(select|insert|update|delete|from|join|execute|perform|call|set_config|current_setting)\M'
       or v_body ~* '\m(public|auth|extensions|storage)\s*\.' then
      raise exception 'b2_a: % gövdesi doğrulanamadı (SQL anahtar sözcüğü ya da nitelikli şema başvurusu); search_path sabitlemesi uygulanmaz', v_sig;
    end if;
    if v_proc.proowner <> v_role_oid and not coalesce(v_super, false) then
      raise exception 'b2_a: % sahibi % (bu rol değil); ALTER FUNCTION yapılamaz', v_sig, pg_get_userbyid(v_proc.proowner);
    end if;
    execute format('alter function %s set search_path = pg_catalog, pg_temp', v_proc.oid::regprocedure);
    execute format('revoke all on function %s from public, anon, authenticated', v_proc.oid::regprocedure);
  end loop;

  if to_regprocedure('public.dispatch_due_reminders(integer)') is not null then
    raise warning 'b2_a: public.dispatch_due_reminders(integer) hâlâ var (202610080001 uygulanmamış olabilir); B2 kapsamı dışında bırakıldı, DEĞİŞTİRİLMEDİ';
  end if;
end
$do$;

-- -----------------------------------------------------------------
-- B. Migration 15 uyumu: share_feedback_workflow_events FK'leri (ON DELETE RESTRICT)
--
--    Her beklenen FK için: yerel kolon, referans tablo VE referans kolon tam doğrulanır. Yerel kolona bağlı FK sayısı
--    tam 1 olmalı (0 ya da >1 hata). Yanlış hedefli/çok kolonlu/ertelenebilir/doğrulanmamış (NOT VALID) kısıt DÜZELTİLMEZ:
--    hata verir. Yalnız doğrulanmış CASCADE kısıtı, tek ALTER TABLE'da RESTRICT olarak yeniden kurulur ve sonuç
--    yeniden doğrulanır.
-- -----------------------------------------------------------------

do $do$
declare
  r record;
  v_rel regclass := 'public.share_feedback_workflow_events'::regclass;
  v_local_attnum smallint;
  v_ref regclass;
  v_ref_attnum smallint;
  v_count integer;
  k pg_constraint%rowtype;
begin
  for r in
    select * from (values
      ('feedback_id', 'public', 'share_feedback', 'id'),
      ('user_id', 'auth', 'users', 'id')
    ) as x(col, ref_schema, ref_table, refcol)
  loop
    v_ref := to_regclass(format('%I.%I', r.ref_schema, r.ref_table));
    if v_ref is null then
      raise exception 'b2_b: referans tablo yok: %.%', r.ref_schema, r.ref_table;
    end if;
    select a.attnum into v_local_attnum from pg_catalog.pg_attribute a
     where a.attrelid = v_rel and a.attname = r.col and a.attnum > 0 and not a.attisdropped;
    select a.attnum into v_ref_attnum from pg_catalog.pg_attribute a
     where a.attrelid = v_ref and a.attname = r.refcol and a.attnum > 0 and not a.attisdropped;
    if v_local_attnum is null then
      raise exception 'b2_b: share_feedback_workflow_events.% kolonu yok', r.col;
    end if;
    if v_ref_attnum is null then
      raise exception 'b2_b: %.%.% kolonu yok', r.ref_schema, r.ref_table, r.refcol;
    end if;

    -- Yerel kolonu İÇEREN tüm yabancı anahtarlar (çok kolonlu olanlar dahil) sayılır.
    select count(*) into v_count from pg_catalog.pg_constraint c
     where c.conrelid = v_rel and c.contype = 'f' and v_local_attnum = any (c.conkey);
    if v_count = 0 then
      raise exception 'b2_b: share_feedback_workflow_events.% için yabancı anahtar YOK (Migration 15 beklenir); otomatik oluşturulmaz', r.col;
    elsif v_count > 1 then
      raise exception 'b2_b: share_feedback_workflow_events.% için % yabancı anahtar var (tek olmalı); elle incelenmeli', r.col, v_count;
    end if;

    select * into k from pg_catalog.pg_constraint c
     where c.conrelid = v_rel and c.contype = 'f' and v_local_attnum = any (c.conkey);
    if k.conkey <> array[v_local_attnum] or k.confkey <> array[v_ref_attnum] or k.confrelid <> v_ref then
      raise exception 'b2_b: % kısıtı beklenen yapıda değil (beklenen %.% (%) -> %.%); elle incelenmeli',
        k.conname, 'share_feedback_workflow_events', r.col, r.col, r.ref_table, r.refcol;
    end if;
    if not k.convalidated then
      raise exception 'b2_b: % kısıtı NOT VALID; elle doğrulanmalı', k.conname;
    end if;
    if k.condeferrable then
      raise exception 'b2_b: % kısıtı ertelenebilir (beklenmeyen); elle incelenmeli', k.conname;
    end if;

    if k.confdeltype = 'r' then
      continue; -- doğrulanmış ve zaten RESTRICT
    elsif k.confdeltype = 'c' then
      execute format(
        'alter table public.share_feedback_workflow_events drop constraint %I, add constraint %I foreign key (%I) references %I.%I (%I) on delete restrict',
        k.conname, k.conname, r.col, r.ref_schema, r.ref_table, r.refcol);
      if not exists (
        select 1 from pg_catalog.pg_constraint c
         where c.conrelid = v_rel and c.conname = k.conname and c.contype = 'f' and c.confdeltype = 'r'
           and c.confrelid = v_ref and c.confkey = array[v_ref_attnum] and c.conkey = array[v_local_attnum] and c.convalidated) then
        raise exception 'b2_b: % yeniden kurulumu doğrulanamadı', k.conname;
      end if;
      raise notice 'b2_b: % CASCADE -> RESTRICT olarak yeniden kuruldu', k.conname;
    else
      raise exception 'b2_b: % kısıtı beklenmeyen ON DELETE davranışında (confdeltype=%); elle incelenmeli', k.conname, k.confdeltype;
    end if;
  end loop;
end
$do$;

-- -----------------------------------------------------------------
-- C. Migration 16 doğrulaması (gövde DEĞİŞTİRİLMEZ)
--
--    Beklenen nesneler 20261014160000_create_backup_management.sql'den alınmıştır:
--      6 fonksiyon  : backup_protect_running_restore(), backup_restore_bypass_active(),
--                     backup_block_writes_during_restore(), backup_export_snapshot(),
--                     backup_apply_restore(uuid, jsonb), backup_audit_events_append_only()
--      5 tablo      : backup_settings, backup_jobs, backup_audit_events, backup_restore_staging, workspace_sync_state
--      Trigger'lar  : backup_jobs_protect_running_restore (backup_jobs), backup_audit_events_row_guard ve
--                     backup_audit_events_truncate_guard (backup_audit_events), backup_restore_write_guard (10 tablo)
--    Durum matrisi:
--      0/6 fonksiyon ve 0/5 tablo -> Migration 16 UYGULANMAMIŞ: NOTICE ile atlanır (sıra: 16, sonra B2 önerilir).
--      6/6 ve 5/5                 -> doğrulanır (DEFINER bayrağı, search_path, owner/RLS, trigger bağlantıları) ve ACL onarılır.
--      diğer her durum            -> KISMİ uygulama: HATA. Eksik nesneler sessizce atlanmaz.
-- -----------------------------------------------------------------

do $do$
declare
  r record;
  v_proc pg_proc%rowtype;
  v_sigs constant text[] := array[
    'public.backup_protect_running_restore()',
    'public.backup_restore_bypass_active()',
    'public.backup_block_writes_during_restore()',
    'public.backup_export_snapshot()',
    'public.backup_apply_restore(uuid, jsonb)',
    'public.backup_audit_events_append_only()'
  ];
  v_tables constant text[] := array['backup_settings', 'backup_jobs', 'backup_audit_events', 'backup_restore_staging', 'workspace_sync_state'];
  v_data_tables constant text[] := array[
    'workspace_brands', 'workspace_projects', 'workspace_posts', 'workspace_highlights', 'workspace_stories',
    'workspace_prefs', 'calendar_items', 'share_snapshots', 'share_feedback', 'share_feedback_workflow_events',
    'instagram_import_jobs', 'workspace_bootstrap'
  ];
  v_service oid := to_regrole('service_role')::oid;
  v_fn_count integer := 0;
  v_tbl_count integer := 0;
  v_owner_super boolean;
  v_owner_bypass boolean;
  s text;
  t text;
  v_guards integer;
begin
  foreach s in array v_sigs loop
    if to_regprocedure(s) is not null then v_fn_count := v_fn_count + 1; end if;
  end loop;
  foreach t in array v_tables loop
    if to_regclass('public.' || t) is not null then v_tbl_count := v_tbl_count + 1; end if;
  end loop;

  if v_fn_count = 0 and v_tbl_count = 0 then
    raise notice 'b2_c: Migration 16 uygulanmamış (0/6 fonksiyon, 0/5 tablo); doğrulama atlandı';
    return;
  end if;
  if not (v_fn_count = 6 and v_tbl_count = 5) then
    raise exception 'b2_c: Migration 16 KISMEN uygulanmış (fonksiyon %/6, tablo %/5); güncel 20261014160000 dosyası tamamen yeniden uygulanmalı', v_fn_count, v_tbl_count;
  end if;

  for r in
    select * from (values
      ('public.backup_protect_running_restore()', true, false),
      ('public.backup_restore_bypass_active()', true, false),
      ('public.backup_block_writes_during_restore()', true, false),
      ('public.backup_export_snapshot()', true, true),
      ('public.backup_apply_restore(uuid, jsonb)', true, true),
      ('public.backup_audit_events_append_only()', false, false)
    ) as x(sig, want_definer, want_service)
  loop
    select * into v_proc from pg_catalog.pg_proc where oid = to_regprocedure(r.sig);
    if v_proc.prosecdef is distinct from r.want_definer then
      raise exception 'b2_c: % security definer=% (beklenen %); güncel Migration 16 yeniden uygulanmalı', r.sig, v_proc.prosecdef, r.want_definer;
    end if;
    if not ('search_path=pg_catalog, pg_temp' = any (coalesce(v_proc.proconfig, array[]::text[]))) then
      raise exception 'b2_c: % search_path = pg_catalog, pg_temp ile sabitlenmemiş; güncel Migration 16 yeniden uygulanmalı', r.sig;
    end if;
    if r.want_definer then
      -- Sahibin RLS'yi aşabilmesi: superuser/bypassrls (rol ADIYLA pg_roles) ya da tüm ilgili tabloların sahibi + FORCE RLS kapalı.
      select o.rolsuper, o.rolbypassrls into v_owner_super, v_owner_bypass
        from pg_catalog.pg_roles o where o.rolname = pg_get_userbyid(v_proc.proowner);
      if v_owner_super is null then
        raise exception 'b2_c: % sahibi çözümlenemedi', r.sig;
      end if;
      if not (v_owner_super or v_owner_bypass) and exists (
        select 1 from unnest(v_data_tables || v_tables) as ut(name)
          join pg_catalog.pg_class c on c.oid = to_regclass('public.' || ut.name)
         where c.relowner <> v_proc.proowner or c.relforcerowsecurity) then
        raise exception 'b2_c: % sahibi % RLS''yi atlayamıyor (superuser/bypassrls değil; tabloların sahibi değil ya da FORCE RLS açık)', r.sig, pg_get_userbyid(v_proc.proowner);
      end if;
    end if;
    execute format('revoke all on function %s from public, anon, authenticated, service_role', v_proc.oid::regprocedure);
    if r.want_service then
      execute format('grant execute on function %s to service_role', v_proc.oid::regprocedure);
    end if;
    -- Onarım sonrası: yalnız sahip (ve gerekiyorsa service_role) EXECUTE sahibi olmalı.
    if exists (
      select 1
        from pg_catalog.pg_proc p2
        cross join lateral aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
       where p2.oid = v_proc.oid and a.privilege_type = 'EXECUTE' and a.grantee <> p2.proowner
         and not (r.want_service and a.grantee = v_service)) then
      raise exception 'b2_c: % için beklenmeyen EXECUTE alıcısı kaldı', r.sig;
    end if;
  end loop;

  -- Trigger bağlantıları (fonksiyonlar tabloya gerçekten bağlı mı?).
  if not exists (select 1 from pg_catalog.pg_trigger g where g.tgrelid = 'public.backup_jobs'::regclass and g.tgname = 'backup_jobs_protect_running_restore'
                   and not g.tgisinternal and g.tgfoid = to_regprocedure('public.backup_protect_running_restore()')) then
    raise exception 'b2_c: backup_jobs_protect_running_restore trigger''ı yok ya da yanlış fonksiyona bağlı';
  end if;
  foreach s in array array['backup_audit_events_row_guard', 'backup_audit_events_truncate_guard'] loop
    if not exists (select 1 from pg_catalog.pg_trigger g where g.tgrelid = 'public.backup_audit_events'::regclass and g.tgname = s
                     and not g.tgisinternal and g.tgfoid = to_regprocedure('public.backup_audit_events_append_only()')) then
      raise exception 'b2_c: % trigger''ı yok ya da yanlış fonksiyona bağlı', s;
    end if;
  end loop;
  select count(*) into v_guards from pg_catalog.pg_trigger g
   where g.tgname = 'backup_restore_write_guard' and not g.tgisinternal
     and g.tgfoid = to_regprocedure('public.backup_block_writes_during_restore()')
     and g.tgrelid = any (array(select to_regclass('public.' || n) from unnest(array[
       'workspace_brands', 'workspace_projects', 'workspace_posts', 'workspace_highlights', 'workspace_stories',
       'workspace_prefs', 'calendar_items', 'share_snapshots', 'share_feedback', 'share_feedback_workflow_events']) as n));
  if v_guards <> 10 then
    raise exception 'b2_c: backup_restore_write_guard trigger sayısı % (beklenen 10)', v_guards;
  end if;
end
$do$;

-- -----------------------------------------------------------------
-- D1. workspace_bootstrap claim kolonları (hepsi nullable; eski uygulama sürümü etkilenmez)
--     claim_id          : kilidi tutan isteğin tahmin edilemez kimliği (gen_random_uuid)
--     pending_user_id   : bu claim'in oluşturmayı planladığı Auth kullanıcısının kimliği
--     claim_expires_at  : claim son kullanma anı (VERİTABANI saati); NULL = eski sürüm kilidi
--     Mevcut satır değerleri TAHMİNLE doldurulmaz.
-- -----------------------------------------------------------------

alter table public.workspace_bootstrap
  add column if not exists claim_id uuid,
  add column if not exists pending_user_id uuid,
  add column if not exists claim_expires_at timestamptz;

-- CHECK kısıtları: aynı adlı kısıt VARSA tam olarak beklenen tanımda, CHECK türünde ve doğrulanmış olmalı; aksi halde
-- HATA (atlanmaz, üzerine yazılmaz). Tanım parantezler/boşluklar kaldırılıp büyük harfe çevrilerek karşılaştırılır.
--   workspace_bootstrap_claim_consistency : claim_expires_at IS NULL OR claim_id IS NOT NULL
--   workspace_bootstrap_pending_requires_claim : pending_user_id IS NULL OR claim_id IS NOT NULL
-- Geriye uyumlu: eski sürüm yalnız (id, owner_id) yazar; NULL/NULL/NULL satırlar iki kısıtı da sağlar. B2 RPC'leri
-- pending_user_id'yi yalnız bir claim_id varken yazar ve claim_id'yi (devralma dahil) asla NULL yapmaz.
do $do$
declare
  r record;
  v_def text;
  v_valid boolean;
  v_type "char";
begin
  for r in
    select * from (values
      ('workspace_bootstrap_claim_consistency', 'claim_expires_at is null or claim_id is not null', 'CHECKCLAIM_EXPIRES_ATISNULLORCLAIM_IDISNOTNULL'),
      ('workspace_bootstrap_pending_requires_claim', 'pending_user_id is null or claim_id is not null', 'CHECKPENDING_USER_IDISNULLORCLAIM_IDISNOTNULL')
    ) as x(name, expr, normalized)
  loop
    select k.contype, k.convalidated, pg_get_constraintdef(k.oid) into v_type, v_valid, v_def
      from pg_catalog.pg_constraint k
     where k.conrelid = 'public.workspace_bootstrap'::regclass and k.conname = r.name;
    if found then
      if v_type <> 'c' then
        raise exception 'b2_d1: % CHECK kısıtı değil (contype=%)', r.name, v_type;
      end if;
      if not v_valid then
        raise exception 'b2_d1: % doğrulanmamış (NOT VALID)', r.name;
      end if;
      if upper(regexp_replace(v_def, '[()[:space:]]', '', 'g')) <> r.normalized then
        raise exception 'b2_d1: % beklenmeyen tanımda: %', r.name, v_def;
      end if;
    else
      execute format('alter table public.workspace_bootstrap add constraint %I check (%s)', r.name, r.expr);
      select k.contype, k.convalidated, pg_get_constraintdef(k.oid) into v_type, v_valid, v_def
        from pg_catalog.pg_constraint k
       where k.conrelid = 'public.workspace_bootstrap'::regclass and k.conname = r.name;
      if not found or v_type <> 'c' or not v_valid
         or upper(regexp_replace(v_def, '[()[:space:]]', '', 'g')) <> r.normalized then
        raise exception 'b2_d1: % oluşturulduktan sonra doğrulanamadı: %', r.name, v_def;
      end if;
    end if;
  end loop;
end
$do$;

-- Tablo yetkileri: RLS politikası olmayan tabloya anon/authenticated erişimi zaten yok; yetki de kaldırılır.
-- service_role mevcut (eski uygulama sürümü doğrudan tabloyu kullanır) yetkilerini KORUR.
revoke all on table public.workspace_bootstrap from public, anon, authenticated;

-- -----------------------------------------------------------------
-- D2. Claim RPC'leri (hepsi SECURITY DEFINER; sözleşme: docs/migrations/B2-*.md)
--     Sorumluluk ayrımı: bu fonksiyonlar YALNIZ veritabanındaki claim/owner bütünlüğünü sağlar. Auth Admin API
--     SQL'den çağrılmaz; kullanıcının oluşturulması/silinmesi B1'in sunucu kodundadır. auth.users yalnız
--     OKUNUR (varlık doğrulaması).
-- -----------------------------------------------------------------

-- 1) Claim edinme (atomik; süre kontrolü veritabanı saatiyle).
--    status: acquired | owner_exists | claim_active
--    Eski (süresi dolmuş, sahipsiz) claim devralınırsa recovered=true ve önceki pending_user_id KORUNUP döner;
--    B1 bu kullanıcıyı Auth Admin ile doğrulayıp tamamlamalı ya da temizlemelidir.
create or replace function public.workspace_bootstrap_claim_acquire(p_ttl_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  c_legacy_ttl constant interval := interval '10 minutes';
  v_claim uuid := gen_random_uuid();
  v_expires timestamptz;
  v_row public.workspace_bootstrap%rowtype;
  v_attempt integer;
begin
  if p_ttl_seconds is null or p_ttl_seconds < 30 or p_ttl_seconds > 900 then
    raise exception 'bootstrap_claim_invalid_ttl' using errcode = '22023';
  end if;
  v_expires := clock_timestamp() + make_interval(secs => p_ttl_seconds);

  for v_attempt in 1 .. 3 loop
    -- Satır yoksa: yeni claim (eşzamanlı insert'lerden yalnız biri kazanır: id birincil anahtar).
    insert into public.workspace_bootstrap as b (id, claim_id, claim_expires_at)
    values (true, v_claim, v_expires)
    on conflict (id) do nothing
    returning b.* into v_row;
    if found then
      return jsonb_build_object('status', 'acquired', 'claim_id', v_claim, 'claim_expires_at', v_expires,
                                'pending_user_id', null, 'recovered', false);
    end if;

    -- Sahipsiz ve SÜRESİ DOLMUŞ claim: tek UPDATE'te devral (süre dolmadan devralınamaz; eşzamanlı devralmada
    -- ikinci UPDATE koşulu yeniden değerlendirir ve 0 satır günceller). Eski sürümün süresiz kilidi (claim_expires_at
    -- NULL) created_at + 10 dk sonra bayat sayılır.
    update public.workspace_bootstrap as b
       set claim_id = v_claim, claim_expires_at = v_expires
     where b.id
       and b.owner_id is null
       and coalesce(b.claim_expires_at, b.created_at + c_legacy_ttl) <= clock_timestamp()
    returning b.* into v_row;
    if found then
      return jsonb_build_object('status', 'acquired', 'claim_id', v_claim, 'claim_expires_at', v_expires,
                                'pending_user_id', v_row.pending_user_id, 'recovered', true);
    end if;

    select * into v_row from public.workspace_bootstrap as b where b.id;
    if not found then
      continue; -- satır bu arada bırakıldı: yeniden dene
    end if;
    if v_row.owner_id is not null then
      return jsonb_build_object('status', 'owner_exists');
    end if;
    return jsonb_build_object(
      'status', 'claim_active',
      'retry_after_seconds',
      greatest(1, ceil(extract(epoch from (coalesce(v_row.claim_expires_at, v_row.created_at + c_legacy_ttl) - clock_timestamp())))::integer));
  end loop;
  -- Üç denemede de satır sürekli yarıştı: güvenli tarafta kal.
  return jsonb_build_object('status', 'claim_active', 'retry_after_seconds', 1);
end
$fn$;

-- 2) Claim doğrulama (salt okuma).
--    status: none | owner_exists | superseded | expired | valid
--    expired: claim bu istekte ama süresi dolmuş, henüz devralınmamış (sahip hâlâ set_owner/release yapabilir,
--    record_pending yapamaz). superseded: başka bir claim aktif ya da satır eski sürüm kilidi.
create or replace function public.workspace_bootstrap_claim_check(p_claim_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_row public.workspace_bootstrap%rowtype;
begin
  if p_claim_id is null then
    raise exception 'bootstrap_claim_invalid_argument' using errcode = '22023';
  end if;
  select * into v_row from public.workspace_bootstrap as b where b.id;
  if not found then
    return jsonb_build_object('status', 'none');
  end if;
  if v_row.owner_id is not null then
    return jsonb_build_object('status', 'owner_exists');
  end if;
  if v_row.claim_id is distinct from p_claim_id then
    return jsonb_build_object('status', 'superseded');
  end if;
  if v_row.claim_expires_at is not null and v_row.claim_expires_at <= clock_timestamp() then
    return jsonb_build_object('status', 'expired', 'pending_user_id', v_row.pending_user_id);
  end if;
  return jsonb_build_object('status', 'valid', 'claim_expires_at', v_row.claim_expires_at,
                            'pending_user_id', v_row.pending_user_id);
end
$fn$;

-- 3) Claim'e bağlı kullanıcı kimliğini kaydetme (createUser({id}) ÖNCESİNDE çağrılır).
--    status: recorded | none | owner_exists | not_current | expired | user_exists | pending_user_exists
--    - Yalnız geçerli (süresi dolmamış) claim sahibi yazar.
--    - p_user_id auth.users'ta HENÜZ yok olmalı (user_exists): var olan bir hesabın sahip yapılması engellenir;
--      kimlik, B1'in kendi ürettiği yeni UUID olmalıdır.
--    - Önceki claim'den kalan pending_user_id farklıysa ve o kullanıcı hâlâ varsa (pending_user_exists) üzerine
--      yazılmaz (yetim kullanıcı oluşurdu); B1 önce onu tamamlar/temizler.
--    - Aynı değer tekrar kaydedilirse idempotent: recorded.
create or replace function public.workspace_bootstrap_claim_record_pending(p_claim_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_row public.workspace_bootstrap%rowtype;
begin
  if p_claim_id is null or p_user_id is null then
    raise exception 'bootstrap_claim_invalid_argument' using errcode = '22023';
  end if;
  select * into v_row from public.workspace_bootstrap as b where b.id for update;
  if not found then
    return jsonb_build_object('status', 'none');
  end if;
  if v_row.owner_id is not null then
    return jsonb_build_object('status', 'owner_exists');
  end if;
  if v_row.claim_id is distinct from p_claim_id then
    return jsonb_build_object('status', 'not_current');
  end if;
  if v_row.claim_expires_at is not null and v_row.claim_expires_at <= clock_timestamp() then
    return jsonb_build_object('status', 'expired');
  end if;
  if v_row.pending_user_id = p_user_id then
    return jsonb_build_object('status', 'recorded', 'pending_user_id', p_user_id);
  end if;
  if v_row.pending_user_id is not null
     and exists (select 1 from auth.users as u where u.id = v_row.pending_user_id) then
    return jsonb_build_object('status', 'pending_user_exists', 'pending_user_id', v_row.pending_user_id);
  end if;
  if exists (select 1 from auth.users as u where u.id = p_user_id) then
    return jsonb_build_object('status', 'user_exists');
  end if;
  update public.workspace_bootstrap as b set pending_user_id = p_user_id where b.id;
  return jsonb_build_object('status', 'recorded', 'pending_user_id', p_user_id);
end
$fn$;

-- 4) Claim'e bağlı owner yazma (createUser BAŞARIYLA doğrulandıktan sonra).
--    status: owner_set | none | owner_exists | not_current | pending_mismatch | user_not_found
--    Yalnız: owner_id NULL + claim_id eşleşir (süre dolmuş olsa da, devralınmadıkça) + p_user_id = kayıtlı
--    pending_user_id + kullanıcı auth.users'ta VAR. E-posta eşleştirmesi yoktur. Başka bir sahibi asla ezmez.
--    Aynı claim+kullanıcı için tekrar çağrı idempotent: owner_set.
create or replace function public.workspace_bootstrap_claim_set_owner(p_claim_id uuid, p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_row public.workspace_bootstrap%rowtype;
begin
  if p_claim_id is null or p_user_id is null then
    raise exception 'bootstrap_claim_invalid_argument' using errcode = '22023';
  end if;
  select * into v_row from public.workspace_bootstrap as b where b.id for update;
  if not found then
    return jsonb_build_object('status', 'none');
  end if;
  if v_row.owner_id is not null then
    if v_row.owner_id = p_user_id and v_row.claim_id is not distinct from p_claim_id then
      return jsonb_build_object('status', 'owner_set');
    end if;
    return jsonb_build_object('status', 'owner_exists');
  end if;
  if v_row.claim_id is distinct from p_claim_id then
    return jsonb_build_object('status', 'not_current');
  end if;
  if v_row.pending_user_id is distinct from p_user_id then
    return jsonb_build_object('status', 'pending_mismatch');
  end if;
  if not exists (select 1 from auth.users as u where u.id = p_user_id) then
    return jsonb_build_object('status', 'user_not_found');
  end if;
  update public.workspace_bootstrap as b
     set owner_id = p_user_id, claim_expires_at = null
   where b.id and b.owner_id is null and b.claim_id = p_claim_id;
  return jsonb_build_object('status', 'owner_set');
end
$fn$;

-- 5) Yalnız claim sahibi tarafından kilit bırakma.
--    status: released | none | owner_exists | not_current | pending_user_exists
--    Sahibi dolu satır asla silinmez. Kayıtlı pending kullanıcı auth.users'ta hâlâ varsa kilit bırakılmaz
--    (yetim hesap varken ikinci bir bootstrap'e izin verilmesin): B1 önce kullanıcıyı silmelidir.
create or replace function public.workspace_bootstrap_claim_release(p_claim_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_row public.workspace_bootstrap%rowtype;
begin
  if p_claim_id is null then
    raise exception 'bootstrap_claim_invalid_argument' using errcode = '22023';
  end if;
  select * into v_row from public.workspace_bootstrap as b where b.id for update;
  if not found then
    return jsonb_build_object('status', 'none');
  end if;
  if v_row.owner_id is not null then
    return jsonb_build_object('status', 'owner_exists');
  end if;
  if v_row.claim_id is distinct from p_claim_id then
    return jsonb_build_object('status', 'not_current');
  end if;
  if v_row.pending_user_id is not null
     and exists (select 1 from auth.users as u where u.id = v_row.pending_user_id) then
    return jsonb_build_object('status', 'pending_user_exists', 'pending_user_id', v_row.pending_user_id);
  end if;
  delete from public.workspace_bootstrap as b where b.id and b.owner_id is null and b.claim_id = p_claim_id;
  return jsonb_build_object('status', 'released');
end
$fn$;

-- -----------------------------------------------------------------
-- D3. ACL: varsayılan (PUBLIC + Supabase varsayılan anon/authenticated/service_role) EXECUTE temizlenir,
--     yalnız service_role'e açık GRANT verilir.
-- -----------------------------------------------------------------

revoke all on function public.workspace_bootstrap_claim_acquire(integer) from public, anon, authenticated, service_role;
revoke all on function public.workspace_bootstrap_claim_check(uuid) from public, anon, authenticated, service_role;
revoke all on function public.workspace_bootstrap_claim_record_pending(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.workspace_bootstrap_claim_set_owner(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.workspace_bootstrap_claim_release(uuid) from public, anon, authenticated, service_role;

grant execute on function public.workspace_bootstrap_claim_acquire(integer) to service_role;
grant execute on function public.workspace_bootstrap_claim_check(uuid) to service_role;
grant execute on function public.workspace_bootstrap_claim_record_pending(uuid, uuid) to service_role;
grant execute on function public.workspace_bootstrap_claim_set_owner(uuid, uuid) to service_role;
grant execute on function public.workspace_bootstrap_claim_release(uuid) to service_role;


-- -----------------------------------------------------------------
-- E. Son doğrulama: beklenen durum sağlanmıyorsa migration (transaction) GERİ ALINIR
--    Her claim fonksiyonu için GERÇEK owner (migration yürütücüsünden farklı olabilir) ve onun yetkileri doğrulanır.
-- -----------------------------------------------------------------

do $do$
declare
  r record;
  v_proc pg_proc%rowtype;
  v_exec_oid oid := to_regrole(quote_ident(current_user))::oid;
  v_service oid := to_regrole('service_role')::oid;
  v_super boolean;
  v_bypass boolean;
  v_base text := coalesce(current_setting('b2.svc_wb_privs', true), '');
  v_k record;
  v_has boolean;
  v_lacking text[] := array[]::text[];
begin
  for r in
    select * from unnest(array[
      'public.workspace_bootstrap_claim_acquire(integer)',
      'public.workspace_bootstrap_claim_check(uuid)',
      'public.workspace_bootstrap_claim_record_pending(uuid, uuid)',
      'public.workspace_bootstrap_claim_set_owner(uuid, uuid)',
      'public.workspace_bootstrap_claim_release(uuid)'
    ]) as x(sig)
  loop
    select * into v_proc from pg_catalog.pg_proc where oid = to_regprocedure(r.sig);
    if v_proc.oid is null then
      raise exception 'b2_e: % oluşturulamadı', r.sig;
    end if;
    if not v_proc.prosecdef then
      raise exception 'b2_e: % SECURITY DEFINER değil', r.sig;
    end if;
    if not ('search_path=pg_catalog, pg_temp' = any (coalesce(v_proc.proconfig, array[]::text[]))) then
      raise exception 'b2_e: % search_path sabitlenmemiş', r.sig;
    end if;
    -- Beklenen owner: bu migration'ı çalıştıran rol.
    if v_proc.proowner <> v_exec_oid then
      raise exception 'b2_e: % sahibi % (beklenen %)', r.sig, pg_get_userbyid(v_proc.proowner), current_user;
    end if;
    -- Gerçek sahibin yetkileri: auth şeması/tablosu ve workspace_bootstrap erişimi + RLS bypass.
    select o.rolsuper, o.rolbypassrls into v_super, v_bypass from pg_catalog.pg_roles o where o.rolname = pg_get_userbyid(v_proc.proowner);
    if v_super is null then
      raise exception 'b2_e: % sahibi çözümlenemedi', r.sig;
    end if;
    if not has_schema_privilege(v_proc.proowner, 'auth', 'USAGE') or not has_table_privilege(v_proc.proowner, 'auth.users', 'SELECT') then
      raise exception 'b2_e: % sahibinin auth.users SELECT yetkisi yok', r.sig;
    end if;
    if not (has_table_privilege(v_proc.proowner, 'public.workspace_bootstrap', 'SELECT')
        and has_table_privilege(v_proc.proowner, 'public.workspace_bootstrap', 'INSERT')
        and has_table_privilege(v_proc.proowner, 'public.workspace_bootstrap', 'UPDATE')
        and has_table_privilege(v_proc.proowner, 'public.workspace_bootstrap', 'DELETE')) then
      raise exception 'b2_e: % sahibinin workspace_bootstrap yetkileri yetersiz', r.sig;
    end if;
    if not (v_super or v_bypass) and exists (
      select 1 from pg_catalog.pg_class c
       where c.oid = to_regclass('public.workspace_bootstrap') and (c.relowner <> v_proc.proowner or c.relforcerowsecurity)) then
      raise exception 'b2_e: % sahibi workspace_bootstrap üzerinde RLS''yi atlayamıyor', r.sig;
    end if;
    if not (v_super or v_bypass) and exists (
      select 1 from pg_catalog.pg_class c where c.oid = to_regclass('auth.users') and c.relrowsecurity) then
      raise exception 'b2_e: auth.users üzerinde RLS açık ve % sahibi RLS''yi atlayamıyor', r.sig;
    end if;
    -- EXECUTE: yalnız sahip ve service_role. PUBLIC (grantee 0) dahil başka her alıcı hatadır.
    if exists (
      select 1
        from aclexplode(coalesce(v_proc.proacl, acldefault('f', v_proc.proowner))) a
       where a.privilege_type = 'EXECUTE' and a.grantee <> v_proc.proowner and a.grantee <> v_service) then
      raise exception 'b2_e: % için sahip ve service_role dışında EXECUTE alıcısı var (PUBLIC/anon/authenticated dahil)', r.sig;
    end if;
    if not has_function_privilege(v_service, v_proc.oid, 'EXECUTE') then
      raise exception 'b2_e: % service_role için EXECUTE yok', r.sig;
    end if;
  end loop;

  -- CHECK kısıtları son durumda mevcut ve doğrulanmış olmalı.
  if (select count(*) from pg_catalog.pg_constraint k
       where k.conrelid = 'public.workspace_bootstrap'::regclass and k.contype = 'c' and k.convalidated
         and k.conname in ('workspace_bootstrap_claim_consistency', 'workspace_bootstrap_pending_requires_claim')) <> 2 then
    raise exception 'b2_e: claim CHECK kısıtları eksik ya da doğrulanmamış';
  end if;
  -- service_role'ün workspace_bootstrap yetkileri: ABSOLUT bir şart YOKTUR (B2 bunları vermez/almaz ve yeni RPC'ler için
  -- gerekmez). Doğrulanan tek şey KORUNMA: preflight'ta var olan bir yetki B2 sırasında kaybolmamış olmalı. Ölçüm KOLON
  -- DÜZEYİNDEDİR (tablo veya kolon yetkisi sayılır). Eksik yetkiler hata değil UYARIDIR.
  for v_k in
    select * from (values
      ('select_id', 'id', 'SELECT'),
      ('select_owner_id', 'owner_id', 'SELECT'),
      ('insert_id', 'id', 'INSERT'),
      ('update_owner_id', 'owner_id', 'UPDATE'),
      ('delete', null::text, 'DELETE')
    ) as x(key, col, priv)
  loop
    if v_k.col is null then
      v_has := has_table_privilege(v_service, 'public.workspace_bootstrap', v_k.priv);
    else
      v_has := has_column_privilege(v_service, 'public.workspace_bootstrap', v_k.col, v_k.priv);
    end if;
    if v_base <> '' and position(v_k.key || '=true' in v_base) > 0 and not v_has then
      raise exception 'b2_e: service_role''ün workspace_bootstrap üzerindeki % yetkisi B2 sırasında kayboldu (B2 yetki daraltmamalı)', v_k.key;
    end if;
    if not v_has then
      v_lacking := v_lacking || v_k.key;
    end if;
  end loop;
  if v_base = '' then
    raise warning 'b2_e: preflight yetki kaydı okunamadı (işlem bölünmüş olabilir); service_role yetki korunma kontrolü atlandı';
  end if;
  if array_length(v_lacking, 1) is not null then
    raise warning 'b2_e: service_role''ün workspace_bootstrap üzerinde % yetkisi (tablo veya kolon düzeyinde) YOK. B2 bunları vermez; mevcut uygulama yolları etkilenebilir (paylaşım iptali/clear-all/yedek: select_id+select_owner_id; mevcut bootstrap route: insert_id, update_owner_id, delete). Ayrıca ele alınmalı.', array_to_string(v_lacking, ', ');
  end if;
end
$do$;
