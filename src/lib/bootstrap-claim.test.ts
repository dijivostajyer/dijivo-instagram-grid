import { describe, expect, it } from "vitest";

import {
  CLAIM_TTL_SECONDS,
  LOOKUP_ATTEMPTS,
  runClaimBootstrap,
  type BootstrapDeps,
  type ClaimRpcName,
  type CreateUserResult,
  type LookupResult,
  type RpcResult,
} from "./bootstrap-claim";

/**
 * Yerel, izole sahte dünya: veritabanı + Auth. Gerçek Supabase/ağ YOK.
 *
 * `FakeDb`, B2 migration'ındaki claim RPC'lerinin (20261126100000_..., bölüm D2) durum makinesinin birebir
 * port'udur (status değerleri, koşullar, süre = "veritabanı saati" = `now`). SQL'in kendisi ayrıca PGlite ile
 * (repo dışı: dijivo-backups/b2-claim-tests) sınanır; bu dosya istemci/sunucu orkestrasyonunu sınar.
 */
type Row = { owner_id: string | null; claim_id: string | null; pending: string | null; expires: number | null; created_at: number };

const LEGACY_TTL_MS = 10 * 60 * 1000;

class FakeWorld {
  now = 1_700_000_000_000;
  row: Row | null = null;
  users = new Map<string, { id: string; email: string }>();
  claimSeq = 0;
  idSeq = 0;
  calls: string[] = [];
  deleted: string[] = [];
  logs: string[] = [];
  sleeps = 0;
  /** rpc adı → ardışık davranışlar ("throw" | "error" | "malformed" | "missing" | "pass") */
  rpcPlan = new Map<string, Array<"throw" | "error" | "malformed" | "missing" | "pass">>();
  createPlan: Array<"ok" | "invalid" | "email_exists" | "uncertain" | "lost_response" | "throw"> = [];
  lookupPlan: Array<"real" | "error"> = [];
  listUsersFails = false;
  gates = new Map<string, Promise<void>>();
  hooks = new Map<string, () => void>();

  advance(seconds: number) {
    this.now += seconds * 1000;
  }

  // --- B2 RPC durum makinesi (SQL port'u) ---
  private run(name: ClaimRpcName, args: Record<string, unknown> = {}): Record<string, unknown> {
    const now = this.now;
    const row = this.row;
    switch (name) {
      case "workspace_bootstrap_claim_acquire": {
        const ttl = Number(args.p_ttl_seconds ?? 120);
        if (!(ttl >= 30 && ttl <= 900)) throw new Error("bootstrap_claim_invalid_ttl");
        const claim = `claim-${++this.claimSeq}`;
        const expires = now + ttl * 1000;
        if (!row) {
          this.row = { owner_id: null, claim_id: claim, pending: null, expires, created_at: now };
          return { status: "acquired", claim_id: claim, claim_expires_at: expires, pending_user_id: null, recovered: false };
        }
        if (row.owner_id === null && (row.expires ?? row.created_at + LEGACY_TTL_MS) <= now) {
          const previousPending = row.pending;
          row.claim_id = claim;
          row.expires = expires;
          return { status: "acquired", claim_id: claim, claim_expires_at: expires, pending_user_id: previousPending, recovered: true };
        }
        if (row.owner_id !== null) return { status: "owner_exists" };
        return { status: "claim_active", retry_after_seconds: Math.max(1, Math.ceil(((row.expires ?? row.created_at + LEGACY_TTL_MS) - now) / 1000)) };
      }
      case "workspace_bootstrap_claim_record_pending": {
        const claim = String(args.p_claim_id);
        const user = String(args.p_user_id);
        if (!row) return { status: "none" };
        if (row.owner_id !== null) return { status: "owner_exists" };
        if (row.claim_id !== claim) return { status: "not_current" };
        if (row.expires !== null && row.expires <= now) return { status: "expired" };
        if (row.pending === user) return { status: "recorded", pending_user_id: user };
        if (row.pending !== null && this.users.has(row.pending)) return { status: "pending_user_exists", pending_user_id: row.pending };
        if (this.users.has(user)) return { status: "user_exists" };
        row.pending = user;
        return { status: "recorded", pending_user_id: user };
      }
      case "workspace_bootstrap_claim_set_owner": {
        const claim = String(args.p_claim_id);
        const user = String(args.p_user_id);
        if (!row) return { status: "none" };
        if (row.owner_id !== null) return row.owner_id === user && row.claim_id === claim ? { status: "owner_set" } : { status: "owner_exists" };
        if (row.claim_id !== claim) return { status: "not_current" };
        if (row.pending !== user) return { status: "pending_mismatch" };
        if (!this.users.has(user)) return { status: "user_not_found" };
        row.owner_id = user;
        row.expires = null;
        return { status: "owner_set" };
      }
      case "workspace_bootstrap_claim_release": {
        const claim = String(args.p_claim_id);
        if (!row) return { status: "none" };
        if (row.owner_id !== null) return { status: "owner_exists" };
        if (row.claim_id !== claim) return { status: "not_current" };
        if (row.pending !== null && this.users.has(row.pending)) return { status: "pending_user_exists", pending_user_id: row.pending };
        this.row = null;
        return { status: "released" };
      }
      case "workspace_bootstrap_pending_check": {
        // B9-C6 SQL port'u (salt okunur): yalnız iki boolean.
        const user = String(args.p_user_id);
        if (!row) return { owner_assigned: false, pending_is_user: false };
        if (row.owner_id !== null) return { owner_assigned: true, pending_is_user: false };
        return { owner_assigned: false, pending_is_user: row.pending === user && this.users.has(user) };
      }
    }
  }

  async rpc(name: ClaimRpcName, args?: Record<string, unknown>): Promise<RpcResult> {
    await Promise.resolve(); // başka isteklerle serpiştirmeye izin ver
    this.calls.push(`rpc:${name.replace("workspace_bootstrap_claim_", "")}`);
    const plan = this.rpcPlan.get(name)?.shift() ?? "pass";
    if (plan === "throw") throw new Error("sahte-ag-istisnasi postgres://gizli-host");
    if (plan === "error") return { data: null, error: { code: "XX000", message: "sahte hata ayrintisi (gizli@ornek.com)" } };
    if (plan === "missing") return { data: null, error: { code: "PGRST202", message: "Could not find the function public.x in the schema cache" } };
    if (plan === "malformed") return { data: { not: "a status" }, error: null };
    try {
      return { data: this.run(name, args), error: null };
    } catch (error) {
      return { data: null, error: { code: "22023", message: (error as Error).message } };
    }
  }

  // --- Auth ---
  async createUser(input: { id: string; email: string; password: string }): Promise<CreateUserResult> {
    this.calls.push("auth:createUser");
    const gate = this.gates.get("createUser");
    if (gate) {
      this.gates.delete("createUser");
      this.hooks.get("createUserEntered")?.();
      await gate;
    }
    const plan = this.createPlan.shift() ?? "ok";
    if (plan === "throw") throw new Error("sahte-createUser-istisnasi");
    if (plan === "invalid") return { ok: false, kind: "invalid" };
    if (plan === "email_exists") return { ok: false, kind: "email_exists" };
    if (plan === "uncertain") return { ok: false, kind: "uncertain" };
    const emailTaken = [...this.users.values()].some((u) => u.email === input.email);
    if (this.users.has(input.id)) return { ok: false, kind: "uncertain" }; // yinelenen kimlik reddedilir
    if (emailTaken) return { ok: false, kind: "email_exists" };
    this.users.set(input.id, { id: input.id, email: input.email });
    if (plan === "lost_response") return { ok: false, kind: "uncertain" }; // kullanıcı oluştu, yanıt kayboldu
    return { ok: true, userId: input.id };
  }

  async getUserById(id: string): Promise<LookupResult> {
    this.calls.push("auth:getUserById");
    const plan = this.lookupPlan.shift() ?? "real";
    if (plan === "error") return { status: "error" };
    const user = this.users.get(id);
    return user ? { status: "found", user } : { status: "not_found" };
  }

  deps(): BootstrapDeps {
    return {
      rpc: (name, args) => this.rpc(name, args),
      hasAnyUser: async () => {
        this.calls.push("auth:listUsers");
        if (this.listUsersFails) throw new Error("sahte-listUsers");
        return this.users.size > 0;
      },
      getUserById: (id) => this.getUserById(id),
      createUser: (input) => this.createUser(input),
      deleteUser: async (id) => {
        this.calls.push("auth:deleteUser");
        this.deleted.push(id);
        return this.users.delete(id);
      },
      readOwnerId: async () => (this.row ? this.row.owner_id : null),
      newId: () => `new-user-${++this.idSeq}`,
      sleep: async () => {
        this.sleeps += 1;
      },
      log: (event, fields) => this.logs.push(`${event} ${JSON.stringify(fields ?? {})}`),
    };
  }
}

const A = { email: "a@ornek.com", password: "parola-A-123" };
const B = { email: "b@ornek.com", password: "parola-B-456" };
const run = (w: FakeWorld, who = A) => runClaimBootstrap(w.deps(), who);

describe("claim bootstrap: normal akış", () => {
  it("1) başarılı akış: sıra acquire → record_pending → createUser → set_owner; tek kullanıcı, sahip o", async () => {
    const w = new FakeWorld();
    const outcome = await run(w);
    expect(outcome).toEqual({ kind: "created" });
    expect(w.calls.filter((c) => c.startsWith("rpc:") || c === "auth:createUser")).toEqual([
      "rpc:acquire", "rpc:record_pending", "auth:createUser", "rpc:set_owner",
    ]);
    expect(w.users.size).toBe(1);
    const [user] = [...w.users.values()];
    expect(w.row?.owner_id).toBe(user.id);
    expect(w.row?.pending).toBe(user.id);
    expect(w.row?.expires).toBeNull(); // sahip yazılınca claim süresi temizlenir
  });

  it("2) tekrarlanan istek (owner mevcut): owner_exists; createUser/ikinci kullanıcı YOK, sahip değişmez", async () => {
    const w = new FakeWorld();
    await run(w);
    const owner = w.row?.owner_id;
    w.calls = [];
    expect(await run(w, B)).toEqual({ kind: "owner_exists" });
    expect(w.calls).not.toContain("auth:createUser");
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe(owner);
  });

  it("3) bootstrap dışında açılmış kullanıcı varken: yeni hesap yok, claim bırakılır (kilit sızmaz)", async () => {
    const w = new FakeWorld();
    w.users.set("legacy", { id: "legacy", email: "eski@ornek.com" });
    expect(await run(w)).toEqual({ kind: "owner_exists" });
    expect(w.users.size).toBe(1);
    expect(w.row).toBeNull();
    expect(w.calls).not.toContain("auth:createUser");
  });

  it("4) owner dolu satır: owner_exists, Auth'a hiç gidilmez", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: "o1", claim_id: "c0", pending: "o1", expires: null, created_at: w.now - 1000 };
    w.users.set("o1", { id: "o1", email: "o@ornek.com" });
    expect(await run(w)).toEqual({ kind: "owner_exists" });
    expect(w.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
  });
});

describe("claim bootstrap: claim edinme ve süre", () => {
  it("5) başkasının aktif claim'i: in_progress + kalan saniye; hiçbir Auth/yazma yok", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: "baska", pending: null, expires: w.now + 90_000, created_at: w.now };
    expect(await run(w)).toEqual({ kind: "in_progress", retryAfterSeconds: 90 });
    expect(w.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
    expect(w.row?.claim_id).toBe("baska");
  });

  it("6) süre dolmadan devralma yok; dolunca (süre + 1 sn) devralınır", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: "eski", pending: null, expires: w.now + CLAIM_TTL_SECONDS * 1000, created_at: w.now };
    w.advance(CLAIM_TTL_SECONDS - 1);
    expect((await run(w)).kind).toBe("in_progress");
    expect(w.row?.claim_id).toBe("eski");
    w.advance(2);
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.row?.claim_id).not.toBe("eski");
  });

  it("7) eski sürüm kilidi (claim süresiz): created_at + 10 dk dolana kadar korunur, sonra devralınır", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: null, pending: null, expires: null, created_at: w.now };
    w.advance(9 * 60);
    expect((await run(w)).kind).toBe("in_progress");
    w.advance(61);
    expect(await run(w)).toEqual({ kind: "created" });
  });

  it("8) retry_after sınırları: aşırı büyük/negatif/geçersiz değer 1..900 aralığına sıkıştırılır", async () => {
    for (const [given, expected] of [[99999, 900], [-5, 1], [undefined, 1], [0.2, 1]] as const) {
      const w = new FakeWorld();
      w.rpcPlan.set("workspace_bootstrap_claim_acquire", ["pass"]);
      const deps = w.deps();
      deps.rpc = async () => ({ data: { status: "claim_active", retry_after_seconds: given }, error: null });
      expect(await runClaimBootstrap(deps, A)).toEqual({ kind: "in_progress", retryAfterSeconds: expected });
    }
  });
});

describe("claim bootstrap: RPC hataları ve beklenmeyen yanıtlar", () => {
  it("9) RPC yok (B2 uygulanmamış) → legacy; hiçbir yan etki yok", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_acquire", ["missing"]);
    expect(await run(w)).toEqual({ kind: "legacy" });
    expect(w.calls).toEqual(["rpc:acquire"]);
  });

  it("10) acquire hata/istisna → unavailable (eski akışa DÜŞÜLMEZ); bozuk yanıt → unexpected; Auth'a gidilmez", async () => {
    for (const [plan, kind] of [["error", "unavailable"], ["throw", "unavailable"], ["malformed", "unexpected"]] as const) {
      const w = new FakeWorld();
      w.rpcPlan.set("workspace_bootstrap_claim_acquire", [plan]);
      expect((await run(w)).kind).toBe(kind);
      expect(w.calls.filter((c) => c.startsWith("auth:"))).toEqual([]);
      expect(w.users.size).toBe(0);
    }
  });

  it("11) bilinmeyen status veya eksik claim_id: unexpected; yazma yok", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    deps.rpc = async () => ({ data: { status: "acquired" }, error: null }); // claim_id yok
    expect((await runClaimBootstrap(deps, A)).kind).toBe("unexpected");
    deps.rpc = async () => ({ data: { status: "yeni_bilinmeyen" }, error: null });
    expect((await runClaimBootstrap(deps, A)).kind).toBe("unexpected");
    expect(w.users.size).toBe(0);
  });

  it("12) record_pending sonuçları: not_current/expired/none → conflict; owner_exists → owner_exists; belirsiz hata → uncertain ve createUser ÇAĞRILMAZ", async () => {
    for (const [status, kind] of [["not_current", "conflict"], ["expired", "conflict"], ["none", "conflict"], ["pending_user_exists", "conflict"], ["owner_exists", "owner_exists"]] as const) {
      const w = new FakeWorld();
      const deps = w.deps();
      const base = deps.rpc;
      deps.rpc = async (name, args) => (name === "workspace_bootstrap_claim_record_pending" ? { data: { status }, error: null } : base(name, args));
      expect((await runClaimBootstrap(deps, A)).kind).toBe(kind);
      expect(w.calls).not.toContain("auth:createUser");
    }
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_record_pending", ["throw"]);
    expect((await run(w)).kind).toBe("uncertain");
    expect(w.calls).not.toContain("auth:createUser");
    expect(w.row?.claim_id).toBeTruthy(); // claim bırakılmadı
  });

  it("13) record_pending user_exists: kimlik çakışması → claim bırakılır, unexpected", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    const base = deps.rpc;
    deps.rpc = async (name, args) => (name === "workspace_bootstrap_claim_record_pending" ? { data: { status: "user_exists" }, error: null } : base(name, args));
    expect((await runClaimBootstrap(deps, A)).kind).toBe("unexpected");
    expect(w.row).toBeNull();
  });

  it("14) listUsers başarısız: claim bırakılır, unexpected, hesap oluşmaz", async () => {
    const w = new FakeWorld();
    w.listUsersFails = true;
    expect((await run(w)).kind).toBe("unexpected");
    expect(w.row).toBeNull();
    expect(w.users.size).toBe(0);
  });
});

describe("claim bootstrap: createUser sonuçları", () => {
  it("15) kesin geçersiz kimlik bilgisi (4xx): claim bırakılır, invalid_credentials, hesap yok; yeniden deneme mümkün", async () => {
    const w = new FakeWorld();
    w.createPlan = ["invalid"];
    expect(await run(w)).toEqual({ kind: "invalid_credentials" });
    expect(w.row).toBeNull();
    expect(w.users.size).toBe(0);
    expect(await run(w)).toEqual({ kind: "created" }); // temiz yeniden deneme
  });

  it("16) geçersiz kimlik + kilit bırakılamadı: lock_stuck (sessizce başarı değil)", async () => {
    const w = new FakeWorld();
    w.createPlan = ["invalid"];
    w.rpcPlan.set("workspace_bootstrap_claim_release", ["error"]);
    expect(await run(w)).toEqual({ kind: "lock_stuck" });
  });

  it("17) e-posta başka hesapta kayıtlı: owner_exists, claim bırakılır", async () => {
    const w = new FakeWorld();
    w.createPlan = ["email_exists"];
    expect(await run(w)).toEqual({ kind: "owner_exists" });
    expect(w.row).toBeNull();
  });

  it("18) createUser istisna/belirsiz ve kullanıcı oluşmadı: uncertain; claim KORUNUR, kullanıcı silinmez, kimlik kayıtlı", async () => {
    for (const plan of ["throw", "uncertain"] as const) {
      const w = new FakeWorld();
      w.createPlan = [plan];
      const outcome = await run(w);
      expect(outcome).toEqual({ kind: "uncertain", retryAfterSeconds: CLAIM_TTL_SECONDS });
      expect(w.row?.pending).toBeTruthy();
      expect(w.row?.owner_id).toBeNull();
      expect(w.deleted).toEqual([]);
      expect(w.users.size).toBe(0);
      expect(w.calls.filter((c) => c === "auth:getUserById").length).toBe(LOOKUP_ATTEMPTS); // sınırlı yeniden arama
    }
  });

  it("19) yanıtı kaybolan createUser (kullanıcı OLUŞTU): bulunur, sahip yapılır, başarı; ikinci kullanıcı yok", async () => {
    const w = new FakeWorld();
    w.createPlan = ["lost_response"];
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe([...w.users.keys()][0]);
  });

  it("20) lookup geçici hata verip sonra bulursa: bulunan kullanıcı kullanılır (tek hata 'yok' demek değildir)", async () => {
    const w = new FakeWorld();
    w.createPlan = ["lost_response"];
    w.lookupPlan = ["error", "real"];
    expect(await run(w)).toEqual({ kind: "created" });
  });

  it("21) lookup hep hata veriyorsa: uncertain; kullanıcı silinmez, claim korunur", async () => {
    const w = new FakeWorld();
    w.createPlan = ["lost_response"];
    w.lookupPlan = ["error", "error", "error"];
    expect((await run(w)).kind).toBe("uncertain");
    expect(w.deleted).toEqual([]);
    expect(w.row?.claim_id).toBeTruthy();
  });
});

describe("claim bootstrap: set_owner dayanıklılığı", () => {
  it("22) geçici RPC hataları: set_owner idempotent yeniden denenir ve başarılı olur", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_set_owner", ["throw", "error", "pass"]);
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.row?.owner_id).toBeTruthy();
    expect(w.users.size).toBe(1);
  });

  it("23) set_owner hep başarısız: owner_pending; kullanıcı SİLİNMEZ, claim korunur (sonraki istek tamamlar)", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_set_owner", ["throw", "throw", "throw"]);
    expect(await run(w)).toEqual({ kind: "owner_pending" });
    expect(w.users.size).toBe(1);
    expect(w.deleted).toEqual([]);
    expect(w.row?.owner_id).toBeNull();
    expect(w.row?.claim_id).toBeTruthy();
  });

  it("24) user_not_found (Auth yayılım gecikmesi) önce, sonra owner_set: yeniden denenir", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    const base = deps.rpc;
    let first = true;
    deps.rpc = async (name, args) => {
      if (name === "workspace_bootstrap_claim_set_owner" && first) {
        first = false;
        return { data: { status: "user_not_found" }, error: null };
      }
      return base(name, args);
    };
    expect(await runClaimBootstrap(deps, A)).toEqual({ kind: "created" });
  });

  it("25) set_owner owner_exists ve sahip BAŞKA kimlik: bu istekte oluşan, sahip olmayan kullanıcı silinir; sahip korunur", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    const base = deps.rpc;
    deps.rpc = async (name, args) => {
      if (name === "workspace_bootstrap_claim_set_owner") {
        w.users.set("meşru-sahip", { id: "meşru-sahip", email: "sahip@ornek.com" });
        w.row = { owner_id: "meşru-sahip", claim_id: "baska", pending: "meşru-sahip", expires: null, created_at: w.now };
      }
      return base(name, args);
    };
    expect(await runClaimBootstrap(deps, A)).toEqual({ kind: "owner_exists" });
    expect(w.deleted).toEqual(["new-user-1"]);
    expect(w.users.has("meşru-sahip")).toBe(true);
    expect(w.row?.owner_id).toBe("meşru-sahip");
  });

  it("26) set_owner not_current (claim devralındı): conflict; kullanıcı SİLİNMEZ (devralan aynı kimliği kullanabilir)", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    const base = deps.rpc;
    deps.rpc = async (name, args) => {
      if (name === "workspace_bootstrap_claim_set_owner" && w.row) w.row.claim_id = "devralan";
      return base(name, args);
    };
    expect(await runClaimBootstrap(deps, A)).toEqual({ kind: "conflict" });
    expect(w.deleted).toEqual([]);
    expect(w.users.size).toBe(1);
  });
});

describe("claim bootstrap: yarım kalmış kurulum ve kurtarma", () => {
  it("27) createUser'dan ÖNCE kesilen kurulum (kullanıcı yok): TTL sonrası AYNI kimlikle tamamlanır", async () => {
    const w = new FakeWorld();
    w.createPlan = ["throw"]; // A: uncertain
    expect((await run(w)).kind).toBe("uncertain");
    const pendingId = w.row?.pending;
    expect(pendingId).toBeTruthy();
    expect((await run(w, B)).kind).toBe("in_progress"); // süre dolmadan devralınamaz
    w.advance(CLAIM_TTL_SECONDS + 1);
    expect(await run(w, B)).toEqual({ kind: "created" });
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe(pendingId); // yeni kimlik ÜRETİLMEDİ
    expect(w.idSeq).toBe(1);
  });

  it("28) createUser'dan SONRA kesilen kurulum (yetim kullanıcı), AYNI e-posta: TTL sonrası sahip yapılır ve başarı döner", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_set_owner", ["throw", "throw", "throw"]);
    expect((await run(w)).kind).toBe("owner_pending");
    const orphan = [...w.users.keys()][0];
    w.advance(CLAIM_TTL_SECONDS + 1);
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe(orphan);
    expect(w.deleted).toEqual([]);
  });

  it("29) yetim kullanıcı varken BAŞKA e-postayla kurtarma denemesi: yetim sahip olur, saldırgan hesap OLUŞMAZ, yetim SİLİNMEZ", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_set_owner", ["throw", "throw", "throw"]);
    await run(w, A);
    const orphan = [...w.users.keys()][0];
    w.advance(CLAIM_TTL_SECONDS + 1);
    expect(await run(w, B)).toEqual({ kind: "owner_exists" });
    expect(w.users.size).toBe(1);
    expect(w.users.get(orphan)?.email).toBe(A.email);
    expect(w.row?.owner_id).toBe(orphan);
    expect(w.deleted).toEqual([]);
    expect([...w.users.values()].some((u) => u.email === B.email)).toBe(false);
  });

  it("30) owner'ı silinmiş kilit (FK ON DELETE SET NULL: owner NULL, pending silinmiş kullanıcıyı gösterir): yeniden kurulum mümkün", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: "eski", pending: "silinmis-sahip", expires: null, created_at: w.now - 30 * 60 * 1000 };
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe("silinmis-sahip"); // pending kimlik yeniden kullanılır (silinmiş kullanıcı yok)
  });

  it("31) yetim kullanıcı bulundu ve set_owner owner_exists döndü: readOwnerId sahibi doğrular; eşleşmezse hesap ele geçirilmez", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: "eski", pending: "u-yetim", expires: w.now - 1000, created_at: w.now - 99999 };
    w.users.set("u-yetim", { id: "u-yetim", email: A.email });
    const deps = w.deps();
    const base = deps.rpc;
    deps.rpc = async (name, args) => {
      if (name === "workspace_bootstrap_claim_set_owner" && w.row) {
        w.row.owner_id = "baska-sahip";
        w.row.claim_id = "baska";
      }
      return base(name, args);
    };
    expect(await runClaimBootstrap(deps, A)).toEqual({ kind: "owner_exists" });
    expect(w.deleted).toEqual([]);
  });

  it("32) devralınan pending kullanıcısı aranırken lookup hep hata: uncertain; claim ve kullanıcı korunur", async () => {
    const w = new FakeWorld();
    w.row = { owner_id: null, claim_id: "eski", pending: "u-1", expires: w.now - 1000, created_at: w.now - 99999 };
    w.lookupPlan = ["error", "error", "error"];
    expect((await run(w)).kind).toBe("uncertain");
    expect(w.calls).not.toContain("auth:createUser");
    expect(w.row?.pending).toBe("u-1");
  });
});

describe("claim bootstrap: eşzamanlılık ve eski claim sahibi", () => {
  it("33) eşzamanlı iki istek: tam bir başarılı kurulum; diğeri in_progress/owner_exists; tek kullanıcı, tek sahip", async () => {
    for (let i = 0; i < 25; i += 1) {
      const w = new FakeWorld();
      const [x, y] = await Promise.all([run(w, A), run(w, B)]);
      const kinds = [x.kind, y.kind].sort();
      expect(kinds.filter((k) => k === "created")).toHaveLength(1);
      expect(["in_progress", "owner_exists"]).toContain(kinds.find((k) => k !== "created"));
      expect(w.users.size).toBe(1);
      expect(w.row?.owner_id).toBe([...w.users.keys()][0]);
    }
  });

  it("34) eşzamanlı üç istek (aynı e-posta, istemci yeniden denemesi): en fazla bir hesap", async () => {
    const w = new FakeWorld();
    const results = await Promise.all([run(w, A), run(w, A), run(w, A)]);
    expect(results.filter((r) => r.kind === "created")).toHaveLength(1);
    expect(w.users.size).toBe(1);
  });

  it("35) eski istek createUser'da askıdayken claim devralınır; ikisi de bitince TEK kullanıcı, TEK sahip, hiçbir silme yok", async () => {
    const w = new FakeWorld();
    let release!: () => void;
    w.gates.set("createUser", new Promise<void>((resolve) => { release = resolve; }));
    const entered = new Promise<void>((resolve) => w.hooks.set("createUserEntered", resolve));
    const aPromise = run(w, A); // acquire → record_pending → createUser (askıda)
    await entered;
    const pendingId = w.row?.pending;
    w.advance(CLAIM_TTL_SECONDS + 1);
    const bOutcome = await run(w, B); // devralır, AYNI kimliği yeniden kullanır, kullanıcıyı kendisi oluşturur
    release();
    const aOutcome = await aPromise;
    expect(bOutcome).toEqual({ kind: "created" });
    expect(aOutcome.kind).toBe("owner_exists"); // A'nın kullanıcısı B'nin kullanıcısıyla çakıştı; A yetkisiz
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe(pendingId);
    expect(w.users.get(pendingId!)?.email).toBe(B.email);
    expect(w.deleted).toEqual([]);
  });

  it("36) eski istek set_owner'da askıdayken claim devralınır: devralan yetimi sahip yapar; eski claim DB'de reddedilir, kullanıcı silinmez", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    const base = deps.rpc;
    let proceedA!: () => void;
    const gateA = new Promise<void>((resolve) => { proceedA = resolve; });
    let held = false;
    let aReachedSetOwner!: () => void;
    const reached = new Promise<void>((resolve) => { aReachedSetOwner = resolve; });
    deps.rpc = async (name, args) => {
      if (name === "workspace_bootstrap_claim_set_owner" && !held) {
        held = true;
        aReachedSetOwner();
        await gateA;
      }
      return base(name, args);
    };
    const aPromise = runClaimBootstrap(deps, A);
    await reached;
    w.advance(CLAIM_TTL_SECONDS + 1);
    const bOutcome = await run(w, B); // yetim (A'nın kullanıcısı) bulunur, B'nin claim'iyle sahip yapılır; e-posta eşleşmez
    proceedA();
    const aOutcome = await aPromise; // A'nın claim'i eski → DB not_current/owner_exists; sahip A'nın kullanıcısı
    expect(bOutcome).toEqual({ kind: "owner_exists" });
    expect(w.users.size).toBe(1);
    const orphan = [...w.users.keys()][0];
    expect(w.row?.owner_id).toBe(orphan);
    expect(aOutcome).toEqual({ kind: "created" }); // sahip A'nın kendi kullanıcısı: A için doğru sonuç
    expect(w.deleted).toEqual([]);
  });

  it("37) bayat claim ile owner atanamaz (DB): devralınmış satırda eski claim set_owner = not_current", async () => {
    const w = new FakeWorld();
    const first = await w.rpc("workspace_bootstrap_claim_acquire", { p_ttl_seconds: 30 });
    const oldClaim = (first.data as { claim_id: string }).claim_id;
    // record_pending, kullanıcı HENÜZ yokken yazılır (SQL: user_exists reddi); sonra Auth kullanıcıyı oluşturur.
    const recorded = await w.rpc("workspace_bootstrap_claim_record_pending", { p_claim_id: oldClaim, p_user_id: "u1" });
    expect((recorded.data as { status: string }).status).toBe("recorded");
    w.users.set("u1", { id: "u1", email: A.email });
    w.advance(31);
    const second = await w.rpc("workspace_bootstrap_claim_acquire", { p_ttl_seconds: 30 });
    expect((second.data as { recovered: boolean; pending_user_id: string }).recovered).toBe(true);
    expect((second.data as { pending_user_id: string }).pending_user_id).toBe("u1");
    const stale = await w.rpc("workspace_bootstrap_claim_set_owner", { p_claim_id: oldClaim, p_user_id: "u1" });
    expect((stale.data as { status: string }).status).toBe("not_current");
    expect(w.row?.owner_id).toBeNull();
    const staleRelease = await w.rpc("workspace_bootstrap_claim_release", { p_claim_id: oldClaim });
    expect((staleRelease.data as { status: string }).status).toBe("not_current");
    expect(w.row).not.toBeNull(); // eski sahip kilidi bırakamaz
  });
});

describe("claim bootstrap: sağlayıcı kimliği yok sayarsa", () => {
  it("39) createUser id_mismatch: claim bırakılır, unexpected, owner YAZILMAZ (fail-closed)", async () => {
    const w = new FakeWorld();
    const deps = w.deps();
    deps.createUser = async () => ({ ok: false, kind: "id_mismatch" });
    expect((await runClaimBootstrap(deps, A)).kind).toBe("unexpected");
    expect(w.row).toBeNull(); // claim bırakıldı
    expect(w.users.size).toBe(0);
    expect(w.calls).not.toContain("rpc:set_owner");
  });
});

describe("claim bootstrap: 'e-posta zaten var' yanıtı ve doğrulanamayan arama (B8)", () => {
  it("40) createUser 'zaten var' (email_exists sınıfı) ve kimlikle arama HATA verirse: 'hesap var' DENMEZ; claim BIRAKILMAZ (uçuştaki kendi kullanıcımız yetim kalmasın), kullanıcı silinmez, belirsiz", async () => {
    const w = new FakeWorld();
    w.createPlan = ["email_exists"];
    w.lookupPlan = ["error", "error", "error"];
    const outcome = await run(w);
    expect(outcome).toEqual({ kind: "uncertain", retryAfterSeconds: CLAIM_TTL_SECONDS });
    expect(w.calls).not.toContain("rpc:release");
    expect(w.deleted).toEqual([]);
    expect(w.row?.claim_id).toBeTruthy();
    expect(w.row?.pending).toBeTruthy();
  });

  it("41) aynı durumun güvenli sonu: TTL sonra aynı kimlikle yeniden denendiğinde uçuştaki kullanıcı bulunur ve sahip yapılır (yetim kalmaz)", async () => {
    const w = new FakeWorld();
    w.createPlan = ["lost_response"]; // kullanıcı OLUŞTU ama yanıt/arama başarısız
    w.lookupPlan = ["error", "error", "error"];
    expect((await run(w)).kind).toBe("uncertain");
    expect(w.users.size).toBe(1);
    w.advance(CLAIM_TTL_SECONDS + 1);
    expect(await run(w)).toEqual({ kind: "created" });
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe([...w.users.keys()][0]);
  });

  it("42) kimlikle arama kullanıcıyı KESİN olarak bulamazsa (404) 'zaten var' hâlâ owner_exists + claim bırakılır (mevcut davranış korunur)", async () => {
    const w = new FakeWorld();
    w.createPlan = ["email_exists"];
    expect(await run(w)).toEqual({ kind: "owner_exists" });
    expect(w.row).toBeNull();
  });
});

describe("claim bootstrap: gizlilik", () => {
  it("38) günlüklerde e-posta, parola, kimlik, sağlayıcı iletisi veya URL yok", async () => {
    const w = new FakeWorld();
    w.rpcPlan.set("workspace_bootstrap_claim_set_owner", ["throw", "error", "throw"]);
    w.createPlan = ["lost_response"];
    await run(w, A);
    w.advance(CLAIM_TTL_SECONDS + 1);
    await run(w, B);
    const all = w.logs.join("\n");
    expect(all.length).toBeGreaterThan(0);
    for (const secret of [A.email, A.password, B.email, B.password, "gizli-host", "gizli@ornek", "postgres://", "new-user-", "claim-"]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("B9-C5: hasAnyUser -> createUser yarisi (arada disaridan hesap acilmasi)", () => {
  /** createUser'da askida tutar; arada `inject` calisir (disaridan hesap acilmasi), sonra devam eder. */
  async function runWithOutsider(w: FakeWorld, inject: () => void, who = A) {
    let release!: () => void;
    w.gates.set("createUser", new Promise<void>((resolve) => { release = resolve; }));
    const entered = new Promise<void>((resolve) => w.hooks.set("createUserEntered", resolve));
    const pending = run(w, who);
    await entered; // hasAnyUser(false) ve record_pending gecti; createUser henuz yazmadi
    inject();
    release();
    return pending;
  }

  it("B9-C5-1) farkli e-postayla arada hesap acilir: bootstrap yine kendi kimligini olusturur; owner YALNIZ claim'deki kullanici (disaridan acilan owner OLAMAZ)", async () => {
    const w = new FakeWorld();
    const outcome = await runWithOutsider(w, () => w.users.set("disaridan", { id: "disaridan", email: "disaridan@ornek.com" }));
    expect(outcome).toEqual({ kind: "created" });
    expect(w.users.size).toBe(2); // yaris penceresi: iki hesap (bilinen sinir; DB bunu engelleyemez, Auth atomik degil)
    expect(w.row?.owner_id).not.toBe("disaridan");
    expect(w.row?.owner_id).toBe(w.row?.pending);
    expect(w.users.get(w.row!.owner_id!)?.email).toBe(A.email);
    expect(w.deleted).toEqual([]);
  });

  it("B9-C5-2) ayni e-postayla arada hesap acilir: createUser email_exists; kimlik yok -> claim birakilir, owner ATANMAZ, silme yok (operator kurtarmasi gerekir)", async () => {
    const w = new FakeWorld();
    const outcome = await runWithOutsider(w, () => w.users.set("disaridan", { id: "disaridan", email: A.email }));
    expect(outcome).toEqual({ kind: "owner_exists" });
    expect(w.users.size).toBe(1);
    expect(w.row).toBeNull(); // kilit sizmaz
    expect(w.deleted).toEqual([]);
    expect([...w.users.keys()]).toEqual(["disaridan"]); // hesap sahipsiz kalir: otomatik devir YOK
  });

  it("B9-C5-3) arada AYNI kimlikle hesap (imkansiza yakin): hicbir durumda ikinci owner, silme veya yanlis hesap sahibi olusmaz", async () => {
    const w = new FakeWorld();
    const pendingId = "new-user-1"; // FakeWorld.newId ilk kimlik
    const outcome = await runWithOutsider(w, () => w.users.set(pendingId, { id: pendingId, email: "baska@ornek.com" }));
    expect(["created", "owner_exists", "uncertain", "conflict", "unexpected", "owner_pending"]).toContain(outcome.kind);
    expect(w.deleted).toEqual([]);
    if (w.row?.owner_id) expect(w.row.owner_id).toBe(pendingId); // owner varsa yalniz claim'deki kimlik
    expect(w.users.size).toBe(1);
  });

  it("B9-C5-4) ayni e-posta, ayni istemci tekrar (claim devralma): eski istek askidayken yenisi devralir; tek kullanici, tek owner, silme yok", async () => {
    const w = new FakeWorld();
    let release!: () => void;
    w.gates.set("createUser", new Promise<void>((resolve) => { release = resolve; }));
    const entered = new Promise<void>((resolve) => w.hooks.set("createUserEntered", resolve));
    const first = run(w, A);
    await entered;
    const pendingId = w.row?.pending;
    w.advance(CLAIM_TTL_SECONDS + 1);
    const second = await run(w, A);
    release();
    const firstOutcome = await first;
    expect(second).toEqual({ kind: "created" });
    expect(["owner_exists", "created", "conflict"]).toContain(firstOutcome.kind);
    expect(w.users.size).toBe(1);
    expect(w.row?.owner_id).toBe(pendingId);
    expect(w.deleted).toEqual([]);
  });

  it("B9-C5-5) farkli e-posta, ayni anda iki istek (farkli kimlik): tek hesap, tek owner (DB claim tekil)", async () => {
    for (let i = 0; i < 25; i += 1) {
      const w = new FakeWorld();
      const [x, y] = await Promise.all([run(w, A), run(w, B)]);
      expect([x.kind, y.kind].filter((k) => k === "created")).toHaveLength(1);
      expect(w.users.size).toBe(1);
      expect(w.row?.owner_id).toBe([...w.users.keys()][0]);
    }
  });
});
