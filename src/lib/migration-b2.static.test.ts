import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Paket B2 STATİK doğrulama: migration dosyaları METİN olarak okunur. Hiçbir veritabanına bağlanılmaz ve SQL
 * ÇALIŞTIRILMAZ. Bu testler gerçek PostgreSQL/Supabase davranışını (sahiplik, gerçek ACL, kilit/eşzamanlılık)
 * KANITLAMAZ; yalnızca dosyadaki beklenen güvenlik ifadelerinin varlığını/yokluğunu denetler.
 */
const DIR = path.join(process.cwd(), "supabase", "migrations");
const B2 = "20261126100000_harden_definer_and_add_bootstrap_claim.sql";
/** B9-C6 (B2'den SONRA eklenen, salt okunur RPC): B2 sonrası tek izinli migration. */
const B9C6 = "20261202120000_add_bootstrap_pending_check.sql";
const read = (name: string) => readFileSync(path.join(DIR, name), "utf8").replace(/\r\n/g, "\n");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** B2 öncesindeki migration'ların (LF'e normalize) SHA256 değerleri: geriye dönük DEĞİŞTİRİLMEMELİ. */
const FROZEN: Record<string, string> = {
  "202609250001_create_share_snapshots.sql": "b6ca11b67ef75f74e7313ab3ec44b99a695d511bf21ab59550376f36b55ce383",
  "202610010002_create_share_media_bucket.sql": "5655056a84e018ee6e36896464a32be05138f67452d7e23d051ba1e72bf74dd8",
  "202610020003_create_calendar_tables.sql": "285adfce8c43d2d284f4d55d68305347b1db97e55823e1de60d1f8595442118d",
  "202610020004_schedule_reminder_dispatch.sql": "d27a6c94c2297f4ba00c5b884af57c5a47dc3e3a6ce8b7e1d641bdf698b155e7",
  "202610070005_repair_calendar_reminders.sql": "471adfda08d3bf7d496ab4da71b973d469cb1e48f824a7e0fa7835a2503b5f07",
  "202610070006_reminder_delivery_channels.sql": "9311b437b9b7d6d8b0e54c3472b1dcb7f849a3240d311a280878e5c43da10cae",
  "202610070007_secure_reminder_cron.sql": "eb1e551b8583322da918c3f726432a822cb5f42f402d81f00f204772b7e73eda",
  "202610080001_cleanup_calendar_notifications.sql": "69f5c2e76bcd27052f41dde93365b4aa3b7ed64ac6922e97802c26f5043b1cac",
  "202610080002_create_workspace_persistence.sql": "56d8a41cb8810091e74071c154d174d7f933102bf5306853a4fffbc0904b8417",
  "202610080003_reconcile_workspace_brand_fields.sql": "cfd76303fe1736f1e1848e7701ca8137703c3dea4aee34da41fc41460bb6b423",
  "202610080004_create_workspace_bootstrap_lock.sql": "7372b327ac2c298746cd1800f377c73c68ebdf729cd9e042916cf23dcb8fa51b",
  "202610090001_create_instagram_import_jobs.sql": "aca8e29a3eafe727a35a0f5cd23728e6b029e46410f0965117be9a84d25ecc59",
  "202610090002_add_workspace_post_external_url.sql": "057b52cd52b89cc3a8357ce81399c76332ca7e12b42314330ebe6f3f002223bd",
  "202610090003_create_workspace_stories.sql": "a349e5e0adc33d70977319ce876f2a3e85a78d8a03fab825a36230bb46d1c18a",
  "20261014102756_add_project_id_to_workspace_stories.sql": "b86dc2e8b8fbd1bb491b98734fd6943ecd55d0238eba7e40e306e64f0f79ccdd",
  "20261014120000_backfill_workspace_stories_project_id.sql": "498247fafdd6ce9bae17b1407beef811f81714fcc68f455bee004c80e6d6a69f",
  "20261014130000_add_grid_order_to_workspace_posts.sql": "3dcab9b85b615f481e7367751446cd18d8070eaadb9501228fb00fd8bc08780f",
  "20261014140000_create_share_feedback.sql": "bc948b4e7454c44e95071c0ae3aff4c98d572eba5450d06684f99ac93d001f6b",
  "20261014150000_add_feedback_workflow.sql": "5827aba6e1a4d24975540c9099568efede3db989306fa7fb95bafba014a41eb2",
  "20261014160000_create_backup_management.sql": "61b2b8f11b63d86b732b3339ba1c1d4ceed709d8959abd59a465a3107f073cdd",
};

interface SqlFunction { name: string; args: string; text: string }
/** `create [or replace] function … $tag$ … $tag$;` bloklarını ayırır. */
function functionsOf(sql: string): SqlFunction[] {
  const out: SqlFunction[] = [];
  const header = /create (?:or replace )?function\s+([\w.]+)\s*\(([^)]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = header.exec(sql))) {
    const rest = sql.slice(match.index);
    const open = /\bas\s+(\$\w*\$)/i.exec(rest);
    if (!open) continue;
    const bodyStart = rest.indexOf(open[1], open.index) + open[1].length;
    const close = rest.indexOf(open[1], bodyStart);
    out.push({ name: match[1], args: match[2].replace(/\s+/g, " ").trim(), text: rest.slice(0, close + open[1].length) });
  }
  return out;
}
const sig = (fn: SqlFunction) => `${fn.name}(${fn.args.replace(/\b(?:p_\w+)\s+/gi, "")})`;

const allFiles = readdirSync(DIR).filter((name) => name.endsWith(".sql"));
const migrationFiles = allFiles.filter((name) => /^\d{12,14}_.+\.sql$/.test(name)).sort();
const b2 = read(B2);
const b2Functions = functionsOf(b2);
const CLAIM_FUNCTIONS = [
  "public.workspace_bootstrap_claim_acquire",
  "public.workspace_bootstrap_claim_check",
  "public.workspace_bootstrap_claim_record_pending",
  "public.workspace_bootstrap_claim_set_owner",
  "public.workspace_bootstrap_claim_release",
];
const claim = (name: string) => b2Functions.find((fn) => fn.name === name)!;

describe("B2 migration: adlandırma ve sıra", () => {
  it("dosya adı biçimi doğru, benzersiz ve tüm önceki migration'lardan SONRA gelir", () => {
    expect(B2).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/);
    const versions = migrationFiles.map((name) => name.split("_")[0]);
    expect(new Set(versions).size).toBe(versions.length); // sürümler benzersiz
    const others = migrationFiles.filter((name) => name !== B2 && name !== B9C6);
    expect(others.every((name) => name.split("_")[0] < B2.split("_")[0])).toBe(true);
    expect(migrationFiles.indexOf(B9C6)).toBeGreaterThan(migrationFiles.indexOf(B2));
    expect(migrationFiles.at(-1)).toBe(B9C6);
  });

  it("YALNIZ B2 dosyası eklendi: bilinen eski migration kümesi birebir korunmuş", () => {
    const current = migrationFiles.filter((name) => name !== B2 && name !== B9C6);
    expect(current).toEqual(Object.keys(FROZEN).filter((name) => name !== "CLEANUP_TEST_DATA.sql").sort());
  });
});

describe("B2 migration: eski migration'lar geriye dönük DEĞİŞTİRİLMEMİŞ", () => {
  it.each(Object.entries(FROZEN))("%s", (name, expected) => {
    expect(sha(read(name))).toBe(expected);
  });
  it("Migration 15 RESTRICT tanımını ve Migration 16 sertleştirilmiş fonksiyonlarını hâlâ taşır", () => {
    expect(read("20261014150000_add_feedback_workflow.sql")).toMatch(/feedback_id uuid not null references public\.share_feedback \(id\) on delete restrict/);
    expect(read("20261014150000_add_feedback_workflow.sql")).toMatch(/user_id uuid not null references auth\.users \(id\) on delete restrict/);
    expect(read("20261014160000_create_backup_management.sql")).toContain("security definer");
  });
});

describe("B2 migration: yıkıcı ifade yok", () => {
  const code = b2.replace(/--.*$/gm, "");
  it("DROP TABLE / TRUNCATE / CASCADE / DROP FUNCTION / DROP COLUMN kullanmaz", () => {
    expect(code).not.toMatch(/\bdrop\s+table\b/i);
    expect(code).not.toMatch(/\btruncate\b/i);
    expect(code).not.toMatch(/\b(?:drop|truncate)\b[^;]*\bcascade\b/i);
    expect(code).not.toMatch(/\bon delete cascade\b/i);
    expect(code).not.toMatch(/\bdrop\s+function\b/i);
    expect(code).not.toMatch(/\bdrop\s+column\b/i);
    expect(code).not.toMatch(/\bdrop\s+(?:trigger|policy|schema)\b/i);
  });
  it("DELETE yalnızca release fonksiyonunda, owner_id IS NULL + claim_id eşleşmesiyle kısıtlı", () => {
    const deletes = [...code.matchAll(/\bdelete\s+from\b[\s\S]*?;/gi)].map((m) => m[0]);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatch(/b\.owner_id is null/);
    expect(deletes[0]).toMatch(/b\.claim_id = p_claim_id/);
    expect(claim("public.workspace_bootstrap_claim_release").text).toContain(deletes[0]);
  });
  it("tek DROP CONSTRAINT (FK yeniden kurma) vardır ve ADD CONSTRAINT ile aynı ALTER TABLE içindedir; ON DELETE RESTRICT", () => {
    const drops = [...code.matchAll(/drop constraint[^']*'/gi)];
    expect(drops).toHaveLength(1);
    expect(code).toMatch(/drop constraint %I, add constraint %I foreign key \(%I\) references %I\.%I \(%I\) on delete restrict/);
  });
  it("mevcut satırlara UPDATE/INSERT ile tahmini veri yazmaz (yalnız claim fonksiyonları içinde)", () => {
    const outside = code.replace(/create or replace function[\s\S]*?\n\$fn\$;/gi, "");
    expect(outside).not.toMatch(/\b(?:insert\s+into|update)\s+public\./i);
  });
});

describe("B2 migration: claim kolonları geriye uyumlu", () => {
  const addColumn = /alter table public\.workspace_bootstrap\s+add column if not exists claim_id uuid,\s+add column if not exists pending_user_id uuid,\s+add column if not exists claim_expires_at timestamptz;/i;
  it("üç kolon da nullable, varsayılansız ve IF NOT EXISTS ile eklenir", () => {
    expect(b2).toMatch(addColumn);
    const statement = b2.match(addColumn)![0];
    expect(statement).not.toMatch(/not null|default|references/i);
  });
  it("claim tutarlılık kısıtı eski sürümün {id:true} INSERT'ünü ve owner güncellemesini bozmaz (NULL/NULL geçerli)", () => {
    expect(b2).toContain("'claim_expires_at is null or claim_id is not null'");
    expect(b2).toContain("'pending_user_id is null or claim_id is not null'");
  });
  it("id/owner_id/created_at kolonları ve mevcut politikalar değiştirilmez", () => {
    expect(b2).not.toMatch(/alter table public\.workspace_bootstrap[^;]*(drop|rename|alter column)/i);
    expect(b2).not.toMatch(/\b(?:create|drop|alter)\s+policy\b/i);
  });
  it("eski tablo yetkileri: yalnız anon/authenticated/public kaldırılır; service_role tablo yetkisi KORUNUR (eski uygulama doğrudan tabloyu kullanır)", () => {
    const revokes = [...b2.matchAll(/revoke all on table public\.workspace_bootstrap from ([^;]+);/gi)].map((m) => m[1]);
    expect(revokes).toEqual(["public, anon, authenticated"]);
    expect(b2).not.toMatch(/revoke[^;]*on table public\.workspace_bootstrap[^;]*service_role/i);
  });
});

describe("B2 migration: SECURITY DEFINER standardı (tüm repo)", () => {
  const definers = migrationFiles.flatMap((name) => functionsOf(read(name)).map((fn) => ({ file: name, fn })).filter(({ fn }) => /\bsecurity\s+definer\b/i.test(fn.text)));

  it("repodaki her SECURITY DEFINER fonksiyonu search_path = pg_catalog, pg_temp ile sabitlenmiştir", () => {
    expect(definers.length).toBeGreaterThanOrEqual(10); // 16'daki 5 + B2'deki 5
    for (const { file, fn } of definers) {
      expect(fn.text, `${file} ${fn.name}`).toMatch(/set search_path = pg_catalog, pg_temp/i);
    }
  });

  it("her SECURITY DEFINER fonksiyonu için PUBLIC/anon/authenticated EXECUTE açıkça kaldırılır", () => {
    for (const { file, fn } of definers) {
      const sql = read(file);
      const revoked = new RegExp(`revoke all on function ${fn.name.replace(".", "\\.")}\\([^)]*\\)\\s+from public, anon, authenticated`, "i").test(sql);
      expect(revoked, `${file} ${fn.name}`).toBe(true);
    }
  });

  it("hiçbir migration anon/authenticated/public'e EXECUTE vermez", () => {
    for (const name of migrationFiles) {
      for (const grant of read(name).matchAll(/grant\s+execute\s+on\s+function[^;]*;/gi)) {
        expect(grant[0], name).not.toMatch(/\bto\b[^;]*\b(?:anon|authenticated|public)\b/i);
      }
    }
  });

  it("SECURITY DEFINER gövdelerinde dinamik SQL (execute) yok; nesneler şema nitelikli", () => {
    for (const name of CLAIM_FUNCTIONS) {
      const text = claim(name).text.replace(/--.*$/gm, "");
      expect(text).not.toMatch(/\bexecute\b/i);
      for (const table of text.matchAll(/\b(?:from|update|join|insert\s+into|delete\s+from)\s+([a-z_][\w.]*)/gi)) {
        const target = table[1].toLowerCase();
        // "is distinct from p_claim_id" gibi karşılaştırmalar tablo başvurusu değildir.
        if (/^(?:p_|v_|c_)/.test(target)) continue;
        // from/update/insert hedefleri public.* veya auth.* olmalı (yerel değişken/alias hariç).
        expect(target.includes("."), `${name}: ${target}`).toBe(true);
      }
    }
  });
});

describe("B2 migration: claim RPC sözleşmesi ve güvenlik değişmezleri", () => {
  it("tam olarak 5 claim fonksiyonu, beklenen imzalarla", () => {
    expect(b2Functions.map(sig)).toEqual([
      "public.workspace_bootstrap_claim_acquire(p_ttl_seconds integer default 120)".replace(/p_ttl_seconds /, ""),
      "public.workspace_bootstrap_claim_check(uuid)",
      "public.workspace_bootstrap_claim_record_pending(uuid, uuid)",
      "public.workspace_bootstrap_claim_set_owner(uuid, uuid)",
      "public.workspace_bootstrap_claim_release(uuid)",
    ]);
  });

  it("hepsi jsonb döner; Auth Admin/HTTP çağrısı içermez (sorumluluk ayrımı)", () => {
    for (const name of CLAIM_FUNCTIONS) {
      const text = claim(name).text;
      expect(text).toMatch(/returns jsonb/i);
      expect(text).not.toMatch(/auth\.admin|http_|net\.|pg_net|dblink|\bcopy\b/i);
    }
    // auth.users yalnız OKUNUR.
    expect(b2.replace(/--.*$/gm, "")).not.toMatch(/\b(?:insert\s+into|update|delete\s+from)\s+auth\./i);
  });

  it("acquire: süre veritabanı saatiyle (clock_timestamp) hesaplanır, TTL sınırlı, claim_id gen_random_uuid ile üretilir", () => {
    const text = claim("public.workspace_bootstrap_claim_acquire").text;
    expect(text).toContain("gen_random_uuid()");
    expect(text).toMatch(/p_ttl_seconds < 30 or p_ttl_seconds > 900/);
    expect(text).toMatch(/clock_timestamp\(\)\s*\+\s*make_interval/);
    expect(text).toMatch(/on conflict \(id\) do nothing/);
    // Devralma TEK UPDATE'te, yalnız sahipsiz VE süresi dolmuş claim için.
    const takeover = text.match(/update public\.workspace_bootstrap as b[\s\S]*?returning b\.\* into v_row;/i)![0];
    expect(takeover).toMatch(/b\.owner_id is null/);
    expect(takeover).toMatch(/coalesce\(b\.claim_expires_at, b\.created_at \+ c_legacy_ttl\) <= clock_timestamp\(\)/);
    expect(text).not.toMatch(/\bnow\(\)/); // istemci/transaction başlangıç saati değil
    // Başkasının aktif claim_id'si dönmez.
    const active = text.match(/'status', 'claim_active'[\s\S]*?\)\);/i)![0];
    expect(active).not.toMatch(/claim_id/);
  });

  it("owner_id dolu satır hiçbir claim fonksiyonuyla değiştirilmez/silinmez", () => {
    for (const name of ["public.workspace_bootstrap_claim_record_pending", "public.workspace_bootstrap_claim_release"]) {
      expect(claim(name).text).toMatch(/owner_id is not null then\s+return jsonb_build_object\('status', 'owner_exists'\)/);
    }
    const acquire = claim("public.workspace_bootstrap_claim_acquire").text;
    expect(acquire).toMatch(/v_row\.owner_id is not null then\s+return jsonb_build_object\('status', 'owner_exists'\)/);
    const update = claim("public.workspace_bootstrap_claim_set_owner").text.match(/update public\.workspace_bootstrap as b[\s\S]*?;/i)![0];
    expect(update).toMatch(/b\.owner_id is null/);
    expect(update).toMatch(/b\.claim_id = p_claim_id/);
  });

  it("record_pending: yalnız geçerli claim sahibi; süre dolmuşsa reddeder; var olan hesabı pending yapmaz; yetim üretmez", () => {
    const text = claim("public.workspace_bootstrap_claim_record_pending").text;
    expect(text).toMatch(/for update/i);
    expect(text).toMatch(/claim_id is distinct from p_claim_id then\s+return jsonb_build_object\('status', 'not_current'\)/);
    expect(text).toMatch(/claim_expires_at <= clock_timestamp\(\) then\s+return jsonb_build_object\('status', 'expired'\)/);
    expect(text).toMatch(/'user_exists'/);
    expect(text).toMatch(/'pending_user_exists'/);
    expect(text).toMatch(/from auth\.users as u where u\.id = p_user_id/);
  });

  it("set_owner: claim eşleşmesi + kayıtlı pending_user_id eşitliği + auth.users'ta varlık zorunlu; e-posta eşleştirmesi yok", () => {
    const text = claim("public.workspace_bootstrap_claim_set_owner").text;
    expect(text).toMatch(/claim_id is distinct from p_claim_id then\s+return jsonb_build_object\('status', 'not_current'\)/);
    expect(text).toMatch(/pending_user_id is distinct from p_user_id then\s+return jsonb_build_object\('status', 'pending_mismatch'\)/);
    expect(text).toMatch(/not exists \(select 1 from auth\.users as u where u\.id = p_user_id\)/);
    expect(text).not.toMatch(/\bemail\b/i);
    // Başka bir sahibi ezmez; yalnız aynı claim+kullanıcı için idempotent.
    expect(text).toMatch(/owner_id = p_user_id and v_row\.claim_id is not distinct from p_claim_id/);
  });

  it("release: yalnız claim sahibi; pending kullanıcı hâlâ varsa bırakmaz; DELETE owner_id IS NULL ile sınırlı", () => {
    const text = claim("public.workspace_bootstrap_claim_release").text;
    expect(text).toMatch(/claim_id is distinct from p_claim_id then\s+return jsonb_build_object\('status', 'not_current'\)/);
    expect(text).toMatch(/'pending_user_exists'/);
    expect(text).toMatch(/b\.owner_id is null and b\.claim_id = p_claim_id/);
  });

  it("check: salt okuma (yazma yok)", () => {
    const text = claim("public.workspace_bootstrap_claim_check").text;
    expect(text).not.toMatch(/\b(?:insert|update|delete)\b/i);
  });

  it("5 claim fonksiyonu: önce PUBLIC/anon/authenticated/service_role REVOKE, sonra YALNIZ service_role GRANT", () => {
    const sigs: Record<string, string> = {
      "public.workspace_bootstrap_claim_acquire": "integer",
      "public.workspace_bootstrap_claim_check": "uuid",
      "public.workspace_bootstrap_claim_record_pending": "uuid, uuid",
      "public.workspace_bootstrap_claim_set_owner": "uuid, uuid",
      "public.workspace_bootstrap_claim_release": "uuid",
    };
    for (const [name, args] of Object.entries(sigs)) {
      const revoke = `revoke all on function ${name}(${args}) from public, anon, authenticated, service_role;`;
      const grant = `grant execute on function ${name}(${args}) to service_role;`;
      expect(b2).toContain(revoke);
      expect(b2).toContain(grant);
      expect(b2.indexOf(revoke)).toBeLessThan(b2.indexOf(grant));
    }
    const grants = [...b2.replace(/--.*$/gm, "").matchAll(/^grant\s+[\s\S]*?;/gim)].map((m) => m[0]);
    expect(grants.length).toBeGreaterThanOrEqual(5);
    for (const text of grants) expect(text).toMatch(/to service_role;$/);
  });
});

describe("B2 migration: preflight, idempotency ve şema uyumu", () => {
  it("preflight bloğu migration'ın başında ve veri/şema değişikliğinden ÖNCE çalışır", () => {
    const preflight = b2.indexOf("b2_preflight");
    const firstChange = b2.search(/alter function|alter table public\.workspace_bootstrap\s+add column/i);
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(firstChange);
  });
  it("beklenmeyen şema durumunda sessizce devam etmek yerine anlaşılır hata (RAISE EXCEPTION) üretir", () => {
    for (const tag of ["b2_preflight", "b2_a", "b2_b", "b2_c", "b2_d1", "b2_e"]) {
      expect(b2, tag).toMatch(new RegExp(`raise exception '${tag}:`));
    }
    expect(b2).toMatch(/tipi % \(beklenen %\)/); // var olan kolon tipi kontrolü
    expect(b2).toMatch(/b2_d1: % beklenmeyen tanımda/); // var olan kısıt tanımı kontrolü
  });
  it("Migration 16 fonksiyonları için gövde DEĞİŞTİRİLMEZ; yalnız doğrulama + ACL onarımı yapılır", () => {
    for (const name of ["backup_protect_running_restore", "backup_restore_bypass_active", "backup_block_writes_during_restore", "backup_export_snapshot", "backup_apply_restore", "backup_audit_events_append_only"]) {
      expect(functionsOf(b2).some((fn) => fn.name === `public.${name}`)).toBe(false);
      expect(b2).toContain(name);
    }
    expect(b2).toContain("güncel Migration 16 yeniden uygulanmalı");
  });
  it("eski INVOKER fonksiyon listesi ve dispatch_due_reminders'ın bilinçli olarak atlandığı belgelenmiştir", () => {
    for (const name of ["dijivo_touch_updated_at", "dijivo_touch_calendar_row", "dijivo_workspace_touch_updated_at", "dijivo_workspace_prefs_touch", "dijivo_instagram_import_jobs_touch_updated_at", "share_feedback_protect_customer_fields"]) {
      expect(b2).toContain(`public.${name}()`);
    }
    // dispatch_due_reminders yalnız UYARI içinde anılır; ALTER/REVOKE hedefi değildir.
    const code = b2.replace(/--.*$/gm, "");
    expect(code.match(/dispatch_due_reminders/g)).toHaveLength(2);
    expect(code).toMatch(/raise warning 'b2_a: public\.dispatch_due_reminders\(integer\) hâlâ var/);
    expect(b2).toMatch(/dispatch_due_reminders KAPSAM DIŞI/);
  });
  it("Migration 15: yalnız CASCADE (c) → RESTRICT dönüştürülür; başka davranış hata verir", () => {
    expect(b2).toMatch(/k\.confdeltype = 'c' then/);
    expect(b2).toMatch(/beklenmeyen ON DELETE davranışında/);
  });
  it("son doğrulama bloğu (E) yanlış ACL/search_path durumunda migration'ı geri alır", () => {
    expect(b2).toMatch(/b2_e: % için sahip ve service_role dışında EXECUTE alıcısı var/);
    expect(b2).toMatch(/b2_e: % service_role için EXECUTE yok/);
    expect(b2).toMatch(/b2_e: % search_path sabitlenmemiş/);
  });
});

describe("B2 ↔ mevcut uygulama uyumu (eski sürüm yeni kolonlar olmadan çalışır)", () => {
  const route = readFileSync(path.join(process.cwd(), "src/app/api/auth/bootstrap/route.ts"), "utf8");
  it("mevcut bootstrap route yalnız id/owner_id kullanır; yeni kolonlara ve RPC'lere bağlı DEĞİLDİR (B1'e bırakıldı)", () => {
    expect(route).not.toMatch(/claim_id|pending_user_id|claim_expires_at|workspace_bootstrap_claim/);
    expect(route).toMatch(/insert\(\{ id: true \}\)/);
    expect(route).toMatch(/\.is\("owner_id", null\)/);
  });
  it("yedek dışa aktarımı workspace_bootstrap'ı AÇIK kolon listesiyle alır: yeni kolonlar yedeğe sızmaz", () => {
    const backup = read("20261014160000_create_backup_management.sql");
    expect(backup).toMatch(/jsonb_build_object\('id', t\.id, 'owner_id', t\.owner_id, 'created_at', t\.created_at\)/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// B2 düzeltme turu: rol çözümlemesi, owner/yetki, FK, CHECK, Migration 16 durum matrisi, trigger gövdeleri, B1 notu.
// Yine yalnız METİN/YAPI düzeyindedir; gerçek PostgreSQL davranışını kanıtlamaz.
// ---------------------------------------------------------------------------------------------------------------------

const b2Code = b2.replace(/--.*$/gm, "");

/** `do $do$ … $do$;` bloklarını ayırır (preflight, A, B, C, D1, E). */
function doBlocks(sql: string): string[] {
  return [...sql.matchAll(/do \$do\$([\s\S]*?)\$do\$;/g)].map((match) => match[1]);
}
const blocks = doBlocks(b2Code);
const blockWith = (marker: string) => blocks.find((block) => block.includes(marker))!;

describe("B2 düzeltme: rol OID çözümlemesi (pg_roles)", () => {
  it("pg_roles%rowtype ve v_role.oid KULLANILMAZ", () => {
    expect(b2Code).not.toMatch(/pg_roles\s*%\s*rowtype/i);
    expect(b2Code).not.toMatch(/\bv_role\s*\.\s*oid\b/i);
    expect(b2Code).not.toMatch(/\bv_role\b/);
  });
  it("pg_roles kaynağına verilen HİÇBİR takma adın .oid alanına erişilmez; pg_roles yalnız rol ADIYLA sorgulanır", () => {
    const aliases = [...b2Code.matchAll(/pg_catalog\.pg_roles\s+(?:as\s+)?([a-z_]\w*)/gi)].map((match) => match[1]);
    expect(aliases.length).toBeGreaterThanOrEqual(3);
    for (const alias of aliases) expect(b2Code, alias).not.toMatch(new RegExp(`\\b${alias}\\s*\\.\\s*oid\\b`));
    for (const query of b2Code.matchAll(/from pg_catalog\.pg_roles\s+\w+\s+where ([^;]+);/gi)) {
      expect(query[1]).toMatch(/rolname = /);
    }
    expect(b2Code).not.toMatch(/\bpg_authid\b/i); // yetkili katalog görünümüne bağımlılık yok
  });
  it("rol OID'si to_regrole() ile çözülür; NULL ise açık hata verilir", () => {
    expect(b2Code).toContain("to_regrole(quote_ident(current_user))::oid");
    expect(b2Code).toMatch(/v_role_oid is null then\s+raise exception 'b2_preflight: current_user \(%\) rolü çözümlenemedi'/);
    expect(b2Code).toMatch(/v_super is null then\s+raise exception 'b2_preflight: % rolü pg_roles içinde bulunamadı'/);
    expect(b2Code).toMatch(/to_regrole\('service_role'\)::oid;\s+if v_service is null then\s+raise exception 'b2_preflight: service_role rolü yok/);
  });
  it("owner rol özellikleri fonksiyon sahibinin ADIYLA (pg_get_userbyid) okunur; çözümlenemezse hata", () => {
    expect(b2Code).toMatch(/pg_roles o where o\.rolname = pg_get_userbyid\(v_proc\.proowner\)/);
    expect(b2Code).toMatch(/v_owner_super is null then\s+raise exception 'b2_c: % sahibi çözümlenemedi'/);
    expect(b2Code).toMatch(/v_super is null then\s+raise exception 'b2_e: % sahibi çözümlenemedi'/);
  });
});

describe("B2 düzeltme: SECURITY DEFINER owner ve yetki doğrulaması", () => {
  const preflight = blockWith("b2_preflight");
  const final = blockWith("b2_e:");
  it("preflight: auth şeması/tablosu ve workspace_bootstrap yetkileri, RLS bypass (FORCE RLS dahil), service_role şema erişimi", () => {
    expect(preflight).toMatch(/has_schema_privilege\(v_role_oid, 'auth', 'USAGE'\)/);
    expect(preflight).toMatch(/has_table_privilege\(v_role_oid, 'auth\.users', 'SELECT'\)/);
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      expect(preflight).toContain(`has_table_privilege(v_role_oid, 'public.workspace_bootstrap', '${privilege}')`);
    }
    expect(preflight).toMatch(/not \(v_super or v_bypass\) and exists[\s\S]*?c\.relowner <> v_role_oid or c\.relforcerowsecurity/);
    expect(preflight).toMatch(/has_schema_privilege\(v_service, 'public', 'USAGE'\)/);
  });
  it("preflight: mevcut claim fonksiyonları başka bir sahibe aitse durur (CREATE OR REPLACE sahibi değiştirmez)", () => {
    expect(preflight).toMatch(/proname like 'workspace\\_bootstrap\\_claim\\_%' and p\.proowner <> v_role_oid/);
    expect(preflight).toMatch(/fonksiyonunun sahibi bu rol değil/);
  });
  it("E: beklenen owner = migration rolü; GERÇEK owner'ın auth.users, workspace_bootstrap ve RLS bypass yetkileri ayrıca doğrulanır", () => {
    expect(final).toMatch(/v_proc\.proowner <> v_exec_oid then\s+raise exception 'b2_e: % sahibi % \(beklenen %\)'/);
    expect(final).toMatch(/has_table_privilege\(v_proc\.proowner, 'auth\.users', 'SELECT'\)/);
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      expect(final).toContain(`has_table_privilege(v_proc.proowner, 'public.workspace_bootstrap', '${privilege}')`);
    }
    expect(final).toMatch(/c\.relowner <> v_proc\.proowner or c\.relforcerowsecurity/);
    expect(final).toMatch(/auth\.users üzerinde RLS açık/);
  });
  it("E: EXECUTE alıcıları yalnız sahip ve service_role olabilir (PUBLIC = grantee 0 dahil başka her alıcı hata)", () => {
    expect(final).toMatch(/a\.grantee <> v_proc\.proowner and a\.grantee <> v_service/);
    expect(final).toMatch(/acldefault\('f', v_proc\.proowner\)/); // proacl NULL ise varsayılan ACL (PUBLIC EXECUTE) değerlendirilir
  });
  it("E: CHECK kısıtları doğrulanmış olmalı; service_role tablo yetkisi için ABSOLUT şart YOK (yalnız korunma + uyarı)", () => {
    expect(final).toMatch(/k\.convalidated/);
    expect(final).not.toMatch(/not \(has_table_privilege\(v_service/); // eski, yanlış varsayım: "service_role her zaman 4 yetkiye sahip"
  });
  it("C: DEFINER sahibi için RLS bypass (rol ADIYLA) ya da tüm tabloların sahibi + FORCE RLS kapalı; onarım sonrası ACL tekrar doğrulanır", () => {
    const c = blockWith("b2_c:");
    expect(c).toMatch(/c\.relowner <> v_proc\.proowner or c\.relforcerowsecurity/);
    expect(c).toMatch(/beklenmeyen EXECUTE alıcısı kaldı/);
  });
});

describe("B2 düzeltme: FK uzlaştırma (B bloğu)", () => {
  const b = blockWith("b2_b:");
  it("beklenen hedefler tam: feedback_id -> public.share_feedback(id), user_id -> auth.users(id)", () => {
    expect(b).toContain("('feedback_id', 'public', 'share_feedback', 'id')");
    expect(b).toContain("('user_id', 'auth', 'users', 'id')");
  });
  it("yerel kolon, referans tablo VE referans kolon (confkey) tam doğrulanır; çok kolonlu kısıt reddedilir", () => {
    expect(b).toMatch(/k\.conkey <> array\[v_local_attnum\] or k\.confkey <> array\[v_ref_attnum\] or k\.confrelid <> v_ref/);
    expect(b).toMatch(/a\.attname = r\.refcol/);
    expect(b).toMatch(/beklenen yapıda değil/);
  });
  it("0 eşleşme ve >1 eşleşme HATA; FK otomatik oluşturulmaz", () => {
    expect(b).toMatch(/v_count = 0 then\s+raise exception 'b2_b: [^']*YOK/);
    expect(b).toMatch(/v_count > 1 then\s+raise exception 'b2_b: [^']*tek olmalı/);
    // Yerel kolonu İÇEREN her FK sayılır (= any(conkey)): çok kolonlu kısıtlar da yakalanır.
    expect(b).toMatch(/v_local_attnum = any \(c\.conkey\)/);
    expect(b).not.toMatch(/conkey\[1\]/);
  });
  it("NOT VALID ve ertelenebilir kısıt hata; yalnız 'r' geçer, yalnız 'c' yeniden kurulur, diğerleri hata", () => {
    expect(b).toMatch(/not k\.convalidated then\s+raise exception/);
    expect(b).toMatch(/k\.condeferrable then\s+raise exception/);
    expect(b).toMatch(/k\.confdeltype = 'r' then\s+continue/);
    expect(b).toMatch(/elsif k\.confdeltype = 'c' then/);
    expect(b).toMatch(/else\s+raise exception 'b2_b: % kısıtı beklenmeyen ON DELETE davranışında/);
  });
  it("DROP/ADD CONSTRAINT yalnız tüm doğrulamalardan SONRA ve yalnız 'c' dalında; sonrasında yeniden doğrulanır", () => {
    const rebuild = b.indexOf("drop constraint %I, add constraint %I");
    for (const guard of ["v_count = 0 then", "v_count > 1 then", "beklenen yapıda değil", "not k.convalidated then", "k.condeferrable then", "elsif k.confdeltype = 'c' then"]) {
      expect(b.indexOf(guard), guard).toBeGreaterThan(-1);
      expect(b.indexOf(guard), guard).toBeLessThan(rebuild);
    }
    expect(b.slice(rebuild)).toMatch(/yeniden kurulumu doğrulanamadı/);
    expect(b.match(/drop constraint/g)).toHaveLength(1);
  });
  it("Migration 15 gerçekten bu iki FK'yi tanımlar (hedefler tahmin değil)", () => {
    const m15 = read("20261014150000_add_feedback_workflow.sql");
    expect(m15).toMatch(/feedback_id uuid not null references public\.share_feedback \(id\)/);
    expect(m15).toMatch(/user_id uuid not null references auth\.users \(id\)/);
  });
});

/** SQL'deki normalleştirmenin (parantez/boşluk sil + büyük harf) birebir JS karşılığı. */
const normalizeDef = (def: string) => def.replace(/[()\s]/g, "").toUpperCase();

describe("B2 düzeltme: CHECK kısıtı doğrulaması (D1)", () => {
  const d1 = blockWith("b2_d1:");
  const EXPECTED = {
    workspace_bootstrap_claim_consistency: "CHECKCLAIM_EXPIRES_ATISNULLORCLAIM_IDISNOTNULL",
    workspace_bootstrap_pending_requires_claim: "CHECKPENDING_USER_IDISNULLORCLAIM_IDISNOTNULL",
  };
  it("her kısıt için ad, ifade ve normalleştirilmiş beklenen tanım SQL'de tanımlıdır", () => {
    for (const [name, normalized] of Object.entries(EXPECTED)) {
      expect(d1).toContain(`'${name}'`);
      expect(d1).toContain(`'${normalized}'`);
    }
  });
  it("var olan kısıt: CHECK türü, VALIDATED ve tam tanım zorunlu; aksi halde HATA (atlanmaz, üzerine yazılmaz)", () => {
    expect(d1).toMatch(/v_type <> 'c' then\s+raise exception/);
    expect(d1).toMatch(/not v_valid then\s+raise exception/);
    expect(d1).toMatch(/upper\(regexp_replace\(v_def, '\[\(\)\[:space:\]\]', '', 'g'\)\) <> r\.normalized then\s+raise exception 'b2_d1: % beklenmeyen tanımda/);
    // "isim varsa atla" kalıbı YOK (eski, yetersiz davranış):
    expect(b2Code).not.toMatch(/if not exists \(\s*select 1 from pg_constraint\s+where conrelid = 'public\.workspace_bootstrap'::regclass and conname = 'workspace_bootstrap_claim_consistency'/);
  });
  it("yoksa eklenir ve eklendikten sonra tür/validated/tanım yeniden doğrulanır", () => {
    expect(d1).toMatch(/alter table public\.workspace_bootstrap add constraint %I check \(%s\)/);
    expect(d1).toMatch(/oluşturulduktan sonra doğrulanamadı/);
  });
  it("normalleştirme: PostgreSQL'in olası pg_get_constraintdef çıktıları beklenen değere eşit; yanlış mantık eşit DEĞİL", () => {
    const expected = EXPECTED.workspace_bootstrap_claim_consistency;
    expect(normalizeDef("CHECK (((claim_expires_at IS NULL) OR (claim_id IS NOT NULL)))")).toBe(expected);
    expect(normalizeDef("CHECK ((claim_expires_at IS NULL OR claim_id IS NOT NULL))")).toBe(expected);
    for (const wrong of [
      "CHECK (((claim_expires_at IS NOT NULL) OR (claim_id IS NOT NULL)))",
      "CHECK (((claim_expires_at IS NULL) AND (claim_id IS NOT NULL)))",
      "CHECK (((claim_id IS NULL) OR (claim_expires_at IS NOT NULL)))", // ters mantık
      "CHECK (((claim_expires_at IS NULL) OR (claim_id IS NOT NULL))) NOT VALID",
      "CHECK (true)",
      "UNIQUE (claim_id)",
    ]) {
      expect(normalizeDef(wrong), wrong).not.toBe(expected);
    }
    expect(normalizeDef("CHECK (((pending_user_id IS NULL) OR (claim_id IS NOT NULL)))")).toBe(EXPECTED.workspace_bootstrap_pending_requires_claim);
  });
  it("pending_user_id ⇒ claim_id değişmezi: RPC'ler claim_id'yi asla NULL yapmaz (kısıt geriye uyumlu)", () => {
    for (const name of CLAIM_FUNCTIONS) {
      const text = claim(name).text.replace(/--.*$/gm, "");
      expect(text, name).not.toMatch(/claim_id\s*=\s*null/i);
      expect(text, name).not.toMatch(/set[^;]*\bclaim_id\s*=\s*null/i);
    }
    // Eski sürüm yalnız id/owner_id yazar: NULL/NULL/NULL satır iki kısıtı da sağlar (ifadeler NULL ile başlar).
    expect(b2Code).toContain("'pending_user_id is null or claim_id is not null'");
  });
});

describe("B2 düzeltme: Migration 16 durum matrisi (C bloğu)", () => {
  const c = blockWith("b2_c:");
  const m16 = read("20261014160000_create_backup_management.sql");
  const functionNames = [...m16.matchAll(/create or replace function public\.(\w+)\(/g)].map((match) => match[1]).sort();
  const tableNames = [...m16.matchAll(/create table if not exists public\.(\w+)/g)].map((match) => match[1]).sort();

  it("beklenen 6 fonksiyon ve 5 tablo, Migration 16 dosyasından BİREBİR aynıdır (tahmin değil)", () => {
    expect(functionNames).toHaveLength(6);
    expect(tableNames).toHaveLength(5);
    const listed = (marker: RegExp) => [...(c.match(marker)?.[1] ?? "").matchAll(/'public\.(\w+)\(/g)].map((match) => match[1]).sort();
    expect(listed(/v_sigs constant text\[\] := array\[([\s\S]*?)\];/)).toEqual(functionNames);
    const declared = [...(c.match(/v_tables constant text\[\] := array\[([^\]]*)\]/)?.[1] ?? "").matchAll(/'(\w+)'/g)].map((match) => match[1]).sort();
    expect(declared).toEqual(tableNames);
  });
  it("trigger adları Migration 16'da gerçekten tanımlıdır", () => {
    for (const trigger of ["backup_jobs_protect_running_restore", "backup_audit_events_row_guard", "backup_audit_events_truncate_guard", "backup_restore_write_guard"]) {
      expect(m16, trigger).toMatch(new RegExp(`create trigger ${trigger}|create trigger %I|'create trigger ${trigger}`));
      expect(c, trigger).toContain(trigger);
    }
  });
  it("durum matrisi: 0/6+0/5 → atla (NOTICE); 6/6+5/5 → doğrula; DİĞER HER durum (kısmi) → HATA", () => {
    expect(c).toMatch(/v_fn_count = 0 and v_tbl_count = 0 then\s+raise notice 'b2_c: Migration 16 uygulanmamış[^']*'?;\s+return;/);
    expect(c).toMatch(/not \(v_fn_count = 6 and v_tbl_count = 5\) then\s+raise exception 'b2_c: Migration 16 KISMEN uygulanmış/);
    // Eski davranış (fonksiyonu tek tek 'yok' diye atlayan `continue`) KALMADI:
    expect(c).not.toMatch(/Migration 16 uygulanmamış olabilir\); atlandı/);
    expect(c).not.toMatch(/\bcontinue\b/);
  });
  it("durum matrisi MODELİ: SQL'deki karar kuralı tüm (fonksiyon, tablo) kombinasyonlarında yalnız 0/0 ve tam durumu kabul eder", () => {
    const decide = (functions: number, tables: number) => (functions === 0 && tables === 0 ? "skip" : functions === 6 && tables === 5 ? "verify" : "error");
    expect(decide(0, 0)).toBe("skip");
    expect(decide(6, 5)).toBe("verify");
    for (let f = 0; f <= 6; f += 1) for (let t = 0; t <= 5; t += 1) if (!(f === 0 && t === 0) && !(f === 6 && t === 5)) expect(decide(f, t), `${f}/${t}`).toBe("error");
    // Yalnız fonksiyon ya da yalnız tablo varlığı da kısmi sayılır (SQL her ikisini birlikte sayar):
    expect(c).toMatch(/foreach s in array v_sigs loop[\s\S]*?v_fn_count := v_fn_count \+ 1/);
    expect(c).toMatch(/foreach t in array v_tables loop[\s\S]*?v_tbl_count := v_tbl_count \+ 1/);
  });
  it("tam durumda trigger bağlantıları ve 10 yazma koruması doğrulanır", () => {
    expect(c).toMatch(/tgfoid = to_regprocedure\('public\.backup_protect_running_restore\(\)'\)/);
    expect(c).toMatch(/tgfoid = to_regprocedure\('public\.backup_audit_events_append_only\(\)'\)/);
    expect(c).toMatch(/v_guards <> 10 then\s+raise exception/);
  });
});

describe("B2 düzeltme: trigger fonksiyonu gövdeleri ve search_path uyumu (A bloğu)", () => {
  /** SQL A bloğundaki gövde kuralının JS karşılığı. */
  const forbidden = (body: string) => {
    const stripped = body.replace(/\bdistinct\s+from\b/gi, "");
    return /\b(select|insert|update|delete|from|join|execute|perform|call|set_config|current_setting)\b/i.test(stripped) || /\b(public|auth|extensions|storage)\s*\./i.test(stripped);
  };
  const A_FUNCTIONS = ["dijivo_touch_updated_at", "dijivo_touch_calendar_row", "dijivo_workspace_touch_updated_at", "dijivo_workspace_prefs_touch", "dijivo_instagram_import_jobs_touch_updated_at", "share_feedback_protect_customer_fields"];
  const definitions = (name: string) => migrationFiles
    .filter((file) => file !== B2)
    .flatMap((file) => functionsOf(read(file)).filter((fn) => fn.name === `public.${name}`).map((fn) => ({ file, fn })));

  it.each(A_FUNCTIONS)("%s: Migration'larda tanımlı, INVOKER trigger fonksiyonu; GERÇEK gövde yalnız yerleşik/NEW-OLD kullanır", (name) => {
    const all = definitions(name);
    expect(all.length, `${name} tanımı bulunamadı (isim tahmin edilmemeli)`).toBeGreaterThan(0);
    for (const { file, fn } of all) {
      expect(fn.text, `${file} ${name}`).toMatch(/returns trigger/i);
      expect(fn.text, `${file} ${name}`).not.toMatch(/security definer/i);
      const body = fn.text.replace(/^[\s\S]*?\bas\s+\$\w*\$/i, "").replace(/\$\w*\$$/, "").replace(/--.*$/gm, "");
      expect(forbidden(body), `${file} ${name}: gövde doğrulanamaz`).toBe(false);
      // Çağrılan fonksiyonlar yalnız pg_catalog yerleşikleri olmalı.
      const calls = new Set([...body.matchAll(/\b([a-z_]\w*)\s*\(/gi)].map((match) => match[1].toLowerCase()));
      for (const call of calls) expect(["now", "make_interval", "int", "if", "exists"], `${name}: ${call}`).toContain(call);
    }
  });

  it("gövde kuralı gerçekten ayırt eder: tablo başvurusu / nitelikli şema / dinamik SQL içeren gövdeler REDDEDİLİR", () => {
    expect(forbidden("begin new.updated_at := now(); return new; end;")).toBe(false);
    expect(forbidden("begin if new.a is distinct from old.a then raise exception 'x'; end if; return new; end;")).toBe(false);
    expect(forbidden("begin insert into audit(x) values (1); return new; end;")).toBe(true);
    expect(forbidden("begin new.x := (select max(x) from t); return new; end;")).toBe(true);
    expect(forbidden("begin perform public.helper(); return new; end;")).toBe(true);
    expect(forbidden("begin execute 'select 1'; return new; end;")).toBe(true);
    expect(forbidden("begin new.x := auth.uid(); return new; end;")).toBe(true);
  });

  it("A bloğu aynı kuralı SQL'de uygular ve doğrulanamayan gövdede DURUR; ALTER FUNCTION yalnız doğrulamalardan sonra", () => {
    const a = blockWith("b2_a:");
    expect(a).toMatch(/regexp_replace\(v_proc\.prosrc, '\\mdistinct\\s\+from\\M', '', 'gi'\)/);
    expect(a).toMatch(/\\m\(select\|insert\|update\|delete\|from\|join\|execute\|perform\|call\|set_config\|current_setting\)\\M/);
    expect(a).toMatch(/\\m\(public\|auth\|extensions\|storage\)\\s\*\\\./);
    expect(a).toMatch(/gövdesi doğrulanamadı/);
    expect(a.indexOf("gövdesi doğrulanamadı")).toBeLessThan(a.indexOf("alter function"));
    expect(a.indexOf("beklenmedik biçimde SECURITY DEFINER")).toBeLessThan(a.indexOf("alter function"));
    // Zaten başka bir search_path ile sabitlenmişse sessizce ezilmez:
    expect(a).toMatch(/beklenmeyen bir search_path ile sabitlenmiş/);
  });

  it("dispatch_due_reminders gerekçesi doğrulanabilir: 202610080001 onu kaldırır ve EXECUTE yalnız service_role/postgres'tedir", () => {
    expect(read("202610080001_cleanup_calendar_notifications.sql")).toMatch(/drop function if exists public\.dispatch_due_reminders\(integer\) cascade/);
    expect(read("202610020003_create_calendar_tables.sql")).toMatch(/grant execute on function public\.dispatch_due_reminders\(integer\)\s+to service_role, postgres/);
    expect(b2).toMatch(/KAPSAM DIŞI: 202610080001 tarafından kaldırılır/);
  });

  it("EXECUTE REVOKE'u mevcut trigger'ı bozmaz: trigger'lar fonksiyonu EXECUTE gerektirmeden ateşler (yalnız public/anon/authenticated alıcıları kaldırılır, sahip ve service_role dokunulmaz)", () => {
    const a = blockWith("b2_a:");
    expect(a).toMatch(/revoke all on function %s from public, anon, authenticated'/);
    expect(a).not.toMatch(/revoke[^']*service_role/);
  });
});

describe("B2 düzeltme: teknik belge — B1 Auth yarış koşulu ve doğrulama ayrımı", () => {
  const doc = readFileSync(path.join(process.cwd(), "docs", "migrations", "B2-definer-hardening-and-bootstrap-claim.md"), "utf8");
  it("B1 Auth race condition açıkça belgelenmiştir ve zorunlu tasarım koşullarını listeler", () => {
    for (const phrase of [
      "Auth yarış koşulu",
      "tek bir başarısız `getUserById`",
      "Pending ID hemen değiştirilmemeli",
      "sınırlı yeniden deneme",
      "claim serbest bırakılmamalı",
      "owner atamasını",
      "orphan",
    ]) {
      expect(doc.toLowerCase(), phrase).toContain(phrase.toLowerCase());
    }
  });
  it("record_pending'in aynı pending ID için `recorded` dönmesi idempotency'dir; Auth kullanıcısının varlığını KANITLAMAZ", () => {
    expect(doc).toMatch(/aynı pending ID[\s\S]{0,200}`recorded`[\s\S]{0,300}kanıtlamaz/i);
  });
  it("yerel statik testlerin doğruladıkları ile staging'de doğrulanacaklar ayrı bölümlerdir; güvenlik garantisi iddia edilmez", () => {
    expect(doc).toMatch(/## .*Yerel statik testlerin doğruladığı/);
    expect(doc).toMatch(/## .*Staging.*doğrulanması gereken/);
    expect(doc).toMatch(/kesin(?:likle)? güvenli çalışacağı anlamına gelmez/);
  });
  it("rol/OID, FK, CHECK, Migration 16 matrisi ve trigger yaklaşımı belgelenmiştir", () => {
    for (const phrase of ["to_regrole", "confkey", "convalidated", "KISMEN", "pg_catalog, pg_temp", "workspace_bootstrap_pending_requires_claim"]) {
      expect(doc, phrase).toContain(phrase);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// service_role yetkileri: B2 yetkiyi ŞART KOŞMAZ, VERMEZ ve DARALTMAZ; ölçüm KOLON DÜZEYİNDEDİR (has_column_privilege).
// Staging'de gerçek model: kolon yetkileri (id: SELECT+INSERT, owner_id: SELECT+UPDATE) + tablo DELETE.
// ---------------------------------------------------------------------------------------------------------------------

describe("B2 service_role yetkileri: en az ayrıcalık, kolon düzeyi ölçüm ve korunma", () => {
  const preflight = blockWith("b2_preflight");
  const final = blockWith("b2_e:");
  const svcDoc = readFileSync(path.join(process.cwd(), "docs", "migrations", "B2-definer-hardening-and-bootstrap-claim.md"), "utf8");
  const KEYS = ["select_id", "select_owner_id", "insert_id", "update_owner_id", "delete"] as const;
  type Key = (typeof KEYS)[number];
  type Privileges = Record<Key, boolean>;

  /** E bloğundaki karar kuralının JS modeli (baseline = preflight kaydı; after = migration sonrası yetkiler). */
  function decide(baseline: Partial<Privileges> | null, after: Privileges) {
    const warnings: string[] = [];
    for (const key of KEYS) {
      if (baseline && baseline[key] === true && !after[key]) return { ok: false, error: `${key} kayboldu`, warnings };
    }
    if (!baseline) warnings.push("baseline okunamadı");
    const lacking = KEYS.filter((key) => !after[key]);
    if (lacking.length > 0) warnings.push(`eksik: ${lacking.join(", ")}`);
    return { ok: true, error: null, warnings };
  }
  const all: Privileges = { select_id: true, select_owner_id: true, insert_id: true, update_owner_id: true, delete: true };
  /** Staging'in GERÇEK durumu (salt okunur sorguyla doğrulandı): kolon düzeyi + tablo DELETE. has_column_privilege hepsi için true döner. */
  const stagingColumnModel = all;
  /** has_table_privilege'in (yanlış) gördüğü: tablo düzeyinde yalnız DELETE. Eski E kontrolü bunu "yetki yok" saydı. */
  const tableLevelOnlyView: Privileges = { select_id: false, select_owner_id: false, insert_id: false, update_owner_id: false, delete: true };

  it("preflight service_role yetkilerini KOLON düzeyinde kaydeder (has_column_privilege), DELETE tablo düzeyinde; işlem-yerel set_config", () => {
    expect(preflight).toMatch(/set_config\('b2\.svc_wb_privs'/);
    for (const [key, column, privilege] of [["select_id", "id", "SELECT"], ["select_owner_id", "owner_id", "SELECT"], ["insert_id", "id", "INSERT"], ["update_owner_id", "owner_id", "UPDATE"]]) {
      expect(preflight).toContain(`'${key}=' || has_column_privilege(v_service, 'public.workspace_bootstrap', '${column}', '${privilege}')::text`);
    }
    expect(preflight).toContain("'delete=' || has_table_privilege(v_service, 'public.workspace_bootstrap', 'DELETE')::text");
    expect(preflight).toMatch(/, true\);/); // is_local = true
    // Tablo düzeyi SELECT/INSERT/UPDATE ölçümü KALMADI (kolon modelinde yanlış negatif üretirdi):
    expect(preflight).not.toMatch(/has_table_privilege\(v_service, 'public\.workspace_bootstrap', '(?:SELECT|INSERT|UPDATE)'\)/);
  });
  it("E: ölçüm kolon düzeyindedir; yalnız KORUNMA denetlenir — baseline'da var olan yetki kaybolduysa hata; eksik yetki uyarıdır", () => {
    for (const row of ["('select_id', 'id', 'SELECT')", "('select_owner_id', 'owner_id', 'SELECT')", "('insert_id', 'id', 'INSERT')", "('update_owner_id', 'owner_id', 'UPDATE')", "('delete', null::text, 'DELETE')"]) {
      expect(final).toContain(row);
    }
    expect(final).toMatch(/has_column_privilege\(v_service, 'public\.workspace_bootstrap', v_k\.col, v_k\.priv\)/);
    expect(final).toMatch(/has_table_privilege\(v_service, 'public\.workspace_bootstrap', v_k\.priv\)/); // yalnız DELETE satırı için
    expect(final).toMatch(/v_base <> '' and position\(v_k\.key \|\| '=true' in v_base\) > 0 and not v_has then\s+raise exception 'b2_e: service_role''ün workspace_bootstrap üzerindeki % yetkisi B2 sırasında kayboldu/);
    expect(final).toMatch(/raise warning 'b2_e: service_role''ün workspace_bootstrap üzerinde % yetkisi \(tablo veya kolon düzeyinde\) YOK/);
    expect(final).toMatch(/raise warning 'b2_e: preflight yetki kaydı okunamadı/);
    // Hata yalnız "kayboldu" durumunda; eksiklik tek başına exception üretmez. EXECUTE yokluğu ayrıca hata.
    const exceptions = [...final.matchAll(/raise exception 'b2_e: service_role[^']*(?:''[^']*)*'/g)].map((match) => match[0]);
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatch(/kayboldu/);
    expect(final).toMatch(/service_role için EXECUTE yok/);
    expect(final).not.toMatch(/not \(has_table_privilege\(v_service/); // eski, yanlış varsayım
  });
  it("model: staging'in gerçek kolon-düzeyi modeli (has_column_privilege = tümü true) uyarısız ve hatasız geçer", () => {
    expect(decide(stagingColumnModel, stagingColumnModel)).toEqual({ ok: true, error: null, warnings: [] });
  });
  it("model: has_table_privilege yanlış negatifi (yalnız DELETE görünür) migration'ı DURDURMAZ; yalnız uyarı üretir (eski ölçümün sorunu)", () => {
    const result = decide(tableLevelOnlyView, tableLevelOnlyView);
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(["eksik: select_id, select_owner_id, insert_id, update_owner_id"]);
  });
  it("model: B2 sırasında bir yetki KAYBOLURSA (daraltma) hata verir; kolon veya tablo DELETE fark etmez", () => {
    for (const key of KEYS) expect(decide(all, { ...all, [key]: false }).ok, key).toBe(false);
  });
  it("model: baseline okunamazsa (işlem bölünmüş) uyarı verir, hata vermez", () => {
    const result = decide(null, all);
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain("baseline okunamadı");
  });
  it("B2 service_role'e TABLO/KOLON yetkisi VERMEZ ve ALMAZ (en az ayrıcalık): tek tablo ifadesi anon/authenticated/public REVOKE'udur", () => {
    const statements = [...b2Code.matchAll(/^(?:grant|revoke)\s[\s\S]*?;/gim)].map((match) => match[0]);
    const tableStatements = statements.filter((statement) => /\bon table\b/i.test(statement));
    expect(tableStatements).toHaveLength(1);
    expect(tableStatements[0]).toMatch(/^revoke all on table public\.workspace_bootstrap from public, anon, authenticated;$/i);
    expect(b2Code).not.toMatch(/(?:grant|revoke)[^';]*on table[^';]*service_role/i);
    expect(b2Code).not.toMatch(/(?:grant|revoke)\s+(?:select|insert|update|delete|all)\s*\(/i); // kolon düzeyi GRANT/REVOKE yok
  });
  it("service_role için statik GRANT'ler yalnız 5 claim RPC'sinin EXECUTE'üdür; C bloğu EXECUTE'ü yalnız export/apply için verir", () => {
    const grants = [...b2Code.matchAll(/^grant\s[\s\S]*?;/gim)].map((match) => match[0]);
    expect(grants).toHaveLength(5);
    for (const grant of grants) expect(grant).toMatch(/^grant execute on function public\.workspace_bootstrap_claim_\w+\([^)]*\) to service_role;$/);
    const c = blockWith("b2_c:");
    expect(c).toContain("('public.backup_export_snapshot()', true, true)");
    expect(c).toContain("('public.backup_apply_restore(uuid, jsonb)', true, true)");
    for (const name of ["backup_protect_running_restore", "backup_restore_bypass_active", "backup_block_writes_during_restore", "backup_audit_events_append_only"]) {
      expect(c).toMatch(new RegExp(`\\('public\\.${name}\\(\\)', (?:true|false), false\\)`));
    }
  });
  it("claim RPC'leri service_role tablo/kolon yetkisine bağımlı DEĞİL: SECURITY DEFINER + sahip yetkisi; E sahibin yetkilerini doğrular", () => {
    for (const name of CLAIM_FUNCTIONS) {
      expect(claim(name).text).toMatch(/security definer/i);
      expect(claim(name).text.replace(/--.*$/gm, "")).not.toMatch(/service_role|current_user|session_user|auth\.role\(\)/i);
    }
    expect(final).toMatch(/has_table_privilege\(v_proc\.proowner, 'public\.workspace_bootstrap', 'SELECT'\)/);
  });
  it("EXECUTE sınırı korunur: PUBLIC/anon/authenticated yok, alıcılar yalnız sahip + service_role", () => {
    expect(final).toMatch(/a\.grantee <> v_proc\.proowner and a\.grantee <> v_service/);
    expect(b2Code).toMatch(/revoke all on function public\.workspace_bootstrap_claim_acquire\(integer\) from public, anon, authenticated, service_role;/);
  });
  it("uygulama kodunun gerçek workspace_bootstrap erişimi, kolon düzeyi gereksinim tablosuyla tutarlıdır (yalnız id ve owner_id kolonları)", () => {
    const readSource = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    const bootstrap = readSource("src/app/api/auth/bootstrap/route.ts");
    expect(bootstrap).toMatch(/from\("workspace_bootstrap"\)\.insert\(\{ id: true \}\)/); // INSERT(id)
    expect(bootstrap).toMatch(/\.update\(\{ owner_id: userId \}\)\s*\.eq\("id", true\)\s*\.is\("owner_id", null\)\s*\.select\("id"\)/); // UPDATE(owner_id), SELECT(id, owner_id)
    expect(bootstrap).toMatch(/from\("workspace_bootstrap"\)\.delete\(\)\.eq\("id", true\)\.is\("owner_id", null\)/); // tablo DELETE
    for (const file of ["src/app/api/shares/[token]/route.ts", "src/app/api/workspace/clear-all/route.ts", "src/lib/backup/server.ts", "src/lib/backup/supabase.ts"]) {
      expect(readSource(file), file).toMatch(/from\("workspace_bootstrap"\)\s*\.select\("owner_id"\)\.eq\("id", true\)/); // SELECT(owner_id), SELECT(id)
    }
    // created_at kolonu hiçbir service_role yolunda okunmaz/yazılmaz:
    expect(bootstrap).not.toMatch(/created_at/);
  });
  it("belge service_role için nihai yetkileri ve kolon düzeyi modeli açıkça listeler; eski yanlış iddiayı içermez", () => {
    expect(svcDoc).toMatch(/## .*service_role.*nihai yetki/i);
    for (const phrase of ["workspace_bootstrap_claim_acquire", "backup_export_snapshot", "backup_apply_restore", "has_column_privilege", "SELECT(id)", "UPDATE(owner_id)", "INSERT(id)", "kayboldu", "dDxtm"]) {
      expect(svcDoc, phrase).toContain(phrase);
    }
    expect(svcDoc).not.toMatch(/Staging'in mevcut `dDxtm` durumunda `SELECT` yoktur/);
    expect(svcDoc).not.toMatch(/staging'de zaten çalışmaz/);
  });
});

describe("B2 PL/pgSQL değişken–takma ad çakışması (regresyon: record \"k\" is not assigned yet)", () => {
  /** DECLARE bölümündeki record/%rowtype değişken adları ile aynı bloktaki SQL takma adları KESİŞMEMELİ. */
  const declared = (block: string) => {
    const decl = block.slice(0, block.search(/\bbegin\b/i));
    return [...decl.matchAll(/^\s*([a-z_]\w*)\s+(?:record|[\w.]+%rowtype)\b/gim)].map((match) => match[1]);
  };
  const aliases = (block: string) => [...block.matchAll(/\b(?:from|join)\s+[\w.]+(?:\([^)]*\))?\s+(?:as\s+)?([a-z_]\w*)\b(?=\s*(?:where|on|join|cross|left|,|\)|;|$|\n))/gi)]
    .map((match) => match[1].toLowerCase())
    .filter((name) => !["where", "join", "cross", "left", "on", "select", "union", "group", "order", "limit"].includes(name));
  const blocks = doBlocks(b2Code);

  it("hiçbir DO bloğunda record/rowtype değişkeni, aynı bloktaki bir tablo takma adıyla aynı adı taşımaz", () => {
    expect(blocks.length).toBeGreaterThanOrEqual(6);
    for (const block of blocks) {
      const clash = declared(block).filter((name) => aliases(block).includes(name.toLowerCase()));
      expect(clash, `çakışan ad(lar): ${clash.join(", ")}`).toEqual([]);
    }
  });
  it("kontrol gerçekten çakışmayı yakalar (E bloğunun eski, hatalı hali)", () => {
    const broken = "\ndeclare\n  k record;\nbegin\n  if (select count(*) from pg_catalog.pg_constraint k where k.conrelid = 1) <> 2 then null; end if;\nend\n";
    expect(declared(broken).filter((name) => aliases(broken).includes(name))).toEqual(["k"]);
  });
  it("E bloğu döngü değişkenini v_k olarak adlandırır ve CHECK sayımındaki 'k' takma adı değişkenle çakışmaz", () => {
    const final = blockWith("b2_e:");
    expect(final).toMatch(/^\s*v_k record;/m);
    expect(final).toMatch(/for v_k in/);
    expect(final).toMatch(/pg_catalog\.pg_constraint k\b/);
    expect(final).not.toMatch(/^\s*k record;/m);
    expect(final).not.toMatch(/for k in/);
  });
});
