import { describe, expect, it } from "vitest";

import { completePendingOwner, CLAIM_TTL_SECONDS, type CompleteDeps, type RpcResult } from "./bootstrap-claim";

/**
 * F6 çözümü: yetim kullanıcının KENDİ sahipliğini tamamlaması (`completePendingOwner`). Yerel mock.
 * `FakeDb`, B2 claim RPC'lerinin (acquire / set_owner / release) durum makinesinin portudur; SQL'in kendisi ayrıca
 * gerçek PostgreSQL'e karşı (repo dışı harness: b9c2-owner-completion.test.mjs) sınanır.
 * Güvenlik özellikleri: başkası owner OLAMAZ, kimliği olmayan kurulum owner'a dönüşmez, çift owner OLUŞMAZ.
 */
const ORPHAN = "11111111-1111-4111-8111-111111111111";
const OTHER = "99999999-9999-4999-8999-999999999999";
const LEGACY_MS = 10 * 60 * 1000;

type Row = { owner: string | null; claim: string | null; pending: string | null; expires: number | null; created: number };

class FakeDb {
  now = 1_700_000_000_000;
  row: Row | null = null;
  users = new Set<string>();
  seq = 0;
  calls: string[] = [];
  plan = new Map<string, Array<"throw" | "error" | "malformed" | "missing" | "user_not_found">>();

  private claimId() { return `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}`; }

  async rpc(name: string, args: Record<string, unknown> = {}): Promise<RpcResult> {
    await Promise.resolve();
    const key = name.replace("workspace_bootstrap_claim_", "");
    this.calls.push(key);
    const step = this.plan.get(key)?.shift();
    if (step === "throw") throw new Error("bağlantı koptu postgres://gizli");
    if (step === "error") return { data: null, error: { code: "XX000", message: "gizli-ayrinti" } };
    if (step === "missing") return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
    if (step === "malformed") return { data: { yok: true }, error: null };
    if (step === "user_not_found") return { data: { status: "user_not_found" }, error: null };
    const r = this.row;
    if (key === "acquire") {
      const claim = this.claimId();
      const expires = this.now + 120_000;
      if (!r) { this.row = { owner: null, claim, pending: null, expires, created: this.now }; return { data: { status: "acquired", claim_id: claim, pending_user_id: null, recovered: false }, error: null }; }
      if (r.owner === null && (r.expires ?? r.created + LEGACY_MS) <= this.now) { const p = r.pending; r.claim = claim; r.expires = expires; return { data: { status: "acquired", claim_id: claim, pending_user_id: p, recovered: true }, error: null }; }
      if (r.owner !== null) return { data: { status: "owner_exists" }, error: null };
      return { data: { status: "claim_active", retry_after_seconds: Math.max(1, Math.ceil(((r.expires ?? r.created + LEGACY_MS) - this.now) / 1000)) }, error: null };
    }
    const claim = String(args.p_claim_id);
    if (key === "set_owner") {
      const user = String(args.p_user_id);
      if (!r) return { data: { status: "none" }, error: null };
      if (r.owner !== null) return { data: { status: r.owner === user && r.claim === claim ? "owner_set" : "owner_exists" }, error: null };
      if (r.claim !== claim) return { data: { status: "not_current" }, error: null };
      if (r.pending !== user) return { data: { status: "pending_mismatch" }, error: null };
      if (!this.users.has(user)) return { data: { status: "user_not_found" }, error: null };
      r.owner = user; r.expires = null;
      return { data: { status: "owner_set" }, error: null };
    }
    if (key === "release") {
      if (!r) return { data: { status: "none" }, error: null };
      if (r.owner !== null) return { data: { status: "owner_exists" }, error: null };
      if (r.claim !== claim) return { data: { status: "not_current" }, error: null };
      if (r.pending !== null && this.users.has(r.pending)) return { data: { status: "pending_user_exists" }, error: null };
      this.row = null;
      return { data: { status: "released" }, error: null };
    }
    throw new Error(`beklenmeyen rpc ${name}`);
  }

  deps(): CompleteDeps {
    return { rpc: (n, a) => this.rpc(n, a), readOwnerId: async () => this.row?.owner ?? null, sleep: async () => undefined, log: () => undefined };
  }
  /** Yetim kurulum: owner boş, pending = ORPHAN (Auth'ta var), claim süresi dolmuş. */
  orphan() {
    this.users.add(ORPHAN);
    this.row = { owner: null, claim: "00000000-0000-4000-8000-0000000000aa", pending: ORPHAN, expires: this.now - 1000, created: this.now - 500_000 };
  }
}
const complete = (db: FakeDb, who = ORPHAN) => completePendingOwner(db.deps(), who);

describe("F6: yetim kullanıcı kendi sahipliğini tamamlar", () => {
  it("1) süresi dolmuş yetim kurulumda oturum sahibi = bekleyen kullanıcı → completed; owner o olur", async () => {
    const db = new FakeDb(); db.orphan();
    expect(await complete(db)).toEqual({ kind: "completed" });
    expect(db.row?.owner).toBe(ORPHAN);
  });

  it("2) claim süresi dolmadıysa: in_progress + kalan saniye; owner YAZILMAZ, set_owner çağrılmaz", async () => {
    const db = new FakeDb(); db.orphan(); db.row!.expires = db.now + 90_000;
    expect(await complete(db)).toEqual({ kind: "in_progress", retryAfterSeconds: 90 });
    expect(db.row?.owner).toBeNull();
    expect(db.calls).not.toContain("set_owner");
  });

  it("3) BAŞKA oturumlu kullanıcı (pending ≠ oturum sahibi): not_pending_user; owner ASLA o olmaz, set_owner çağrılmaz", async () => {
    const db = new FakeDb(); db.orphan(); db.users.add(OTHER);
    expect(await complete(db, OTHER)).toEqual({ kind: "not_pending_user" });
    expect(db.row?.owner).toBeNull();
    expect(db.calls).not.toContain("set_owner");
  });

  it("4) bekleyen kurulum YOK (bootstrap dışında açılmış hesap): nothing_pending; owner atanmaz ve bu çağrının açtığı kilit bırakılır", async () => {
    const db = new FakeDb(); db.users.add(OTHER); // kilit satırı yok
    expect(await complete(db, OTHER)).toEqual({ kind: "nothing_pending" });
    expect(db.row).toBeNull();
    expect(db.calls).toContain("release");
  });

  it("5) owner zaten başkası: owner_exists, satıra dokunulmaz", async () => {
    const db = new FakeDb(); db.users.add(OTHER); db.row = { owner: OTHER, claim: "00000000-0000-4000-8000-0000000000bb", pending: OTHER, expires: null, created: db.now - 1 };
    expect(await complete(db, ORPHAN)).toEqual({ kind: "owner_exists" });
    expect(db.row?.owner).toBe(OTHER);
  });

  it("6) idempotent: owner zaten bu kullanıcıysa (önceki yanıt kayboldu) completed; ikinci owner yazılmaz", async () => {
    const db = new FakeDb(); db.orphan();
    await complete(db);
    const calls = db.calls.length;
    expect(await complete(db)).toEqual({ kind: "completed" });
    expect(db.row?.owner).toBe(ORPHAN);
    expect(db.calls.slice(calls)).not.toContain("set_owner");
  });
});

describe("F6: yarış ve hata dayanıklılığı", () => {
  it("7) aynı kullanıcıdan eşzamanlı iki tamamlama: ikisi de hatasız (completed / in_progress); tek owner", async () => {
    for (let i = 0; i < 20; i += 1) {
      const db = new FakeDb(); db.orphan();
      const [a, b] = await Promise.all([complete(db), complete(db)]);
      expect(["completed", "in_progress"]).toContain(a.kind);
      expect(["completed", "in_progress"]).toContain(b.kind);
      expect(db.row?.owner).toBe(ORPHAN);
    }
  });

  it("8) yetim ile BAŞKA kullanıcının eşzamanlı denemesi: owner ya boş ya yetim; ASLA başka kullanıcı", async () => {
    for (let i = 0; i < 30; i += 1) {
      const db = new FakeDb(); db.orphan(); db.users.add(OTHER);
      const [x, y] = await Promise.all([complete(db, ORPHAN), complete(db, OTHER)]);
      expect([null, ORPHAN]).toContain(db.row?.owner ?? null);
      expect(["completed", "in_progress", "conflict", "owner_pending"]).toContain(x.kind);
      expect(["not_pending_user", "in_progress", "owner_exists"]).toContain(y.kind);
    }
  });

  it("9) bayat claim: set_owner not_current dönerse conflict; owner yazılmaz", async () => {
    const db = new FakeDb(); db.orphan();
    const base = db.rpc.bind(db);
    db.rpc = async (name, args) => { if (name.endsWith("set_owner") && db.row) db.row.claim = "00000000-0000-4000-8000-0000000000cc"; return base(name, args); };
    expect(await complete(db)).toEqual({ kind: "conflict" });
    expect(db.row?.owner).toBeNull();
  });

  it("10) geçici set_owner hataları yeniden denenir (idempotent) → completed; kalıcı hatada owner_pending ve claim korunur", async () => {
    const a = new FakeDb(); a.orphan(); a.plan.set("set_owner", ["throw", "error"]);
    expect(await complete(a)).toEqual({ kind: "completed" });
    const b = new FakeDb(); b.orphan(); b.plan.set("set_owner", ["throw", "throw", "throw"]);
    expect(await complete(b)).toEqual({ kind: "owner_pending" });
    expect(b.row?.owner).toBeNull();
    expect(b.row?.claim).toBeTruthy();
  });

  it("11) acquire hatası/istisnası/RPC yok: unavailable (owner YAZILMAZ); bozuk yanıt: unexpected", async () => {
    for (const [step, kind] of [["error", "unavailable"], ["throw", "unavailable"], ["missing", "unavailable"], ["malformed", "unexpected"]] as const) {
      const db = new FakeDb(); db.orphan(); db.plan.set("acquire", [step]);
      expect((await complete(db)).kind).toBe(kind);
      expect(db.row?.owner).toBeNull();
    }
  });

  it("12) yanıtlarda hata ayrıntısı yoktur: sonuç yalnız tür içerir", async () => {
    const db = new FakeDb(); db.orphan(); db.plan.set("acquire", ["error"]);
    expect(JSON.stringify(await complete(db))).not.toContain("gizli");
  });
});

it("TTL sabiti B2 ile uyumlu (120 sn)", () => { expect(CLAIM_TTL_SECONDS).toBe(120); });
