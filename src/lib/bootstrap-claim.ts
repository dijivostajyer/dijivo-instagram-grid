/**
 * İlk hesap (bootstrap) claim akışı: B2 claim RPC'leri üzerinde, Auth Admin API ile birlikte çalışan SUNUCU
 * orkestrasyonu. Sözleşme ve zorunlu tasarım koşulları: docs/migrations/B2-definer-hardening-and-bootstrap-claim.md
 * (özellikle bölüm 7).
 *
 * Bu modül ağ/Supabase'e doğrudan bağlanmaz; her bağımlılık enjekte edilir (test edilebilirlik). Günlüklere ve
 * yanıtlara e-posta, parola, anahtar, kullanıcı kimliği YAZILMAZ; yalnız durum/neden kodları.
 *
 * Güvenlik ilkeleri:
 *  - Sahiplik yalnız `set_owner` ile, yalnız güncel claim + kayıtlı pending kullanıcı için yazılır (DB doğrular).
 *  - Önceki claim'den kalan pending kimlik HEMEN DEĞİŞTİRİLMEZ; sınırlı yeniden aramadan sonra AYNI kimlik yeniden
 *    kullanılır (belirsiz uçuşan createUser çağrısı en fazla tek kullanıcı üretir; orphan oluşmaz).
 *  - Belirsizlikte claim bırakılmaz ve kullanıcı silinmez; bir sonraki istek (TTL sonrası) tamamlar.
 *  - Bulunan yetim (sahipsiz) kullanıcı SİLİNMEZ; sahip YAPILIR (kimlik bilgilerini onu oluşturan bilir). Böylece
 *    kurtarmayı tetikleyen üçüncü kişi, yarım kalmış bir kurulumu kendi hesabıyla ele geçiremez.
 */

export const CLAIM_TTL_SECONDS = 120;
export const LOOKUP_ATTEMPTS = 3;
export const LOOKUP_DELAY_MS = 400;
export const SET_OWNER_ATTEMPTS = 3;
/** Sahiplik tamamlama claim'i DB'nin izin verdiği EN KISA süreyle (30 sn) alınır: yetkisiz bir çağrının claim'i tutma süresini kısaltır. */
export const COMPLETE_CLAIM_TTL_SECONDS = 30;
/** Sunucu tarafı çağrı süre sınırları (route.ts uygular). Süre dolunca çağrı "belirsiz" sayılır. */
export const RPC_DEADLINE_MS = 8_000;
export const AUTH_DEADLINE_MS = 10_000;

export type ClaimRpcName =
  | "workspace_bootstrap_claim_acquire"
  | "workspace_bootstrap_claim_record_pending"
  | "workspace_bootstrap_claim_set_owner"
  | "workspace_bootstrap_claim_release"
  /** B9-C6: salt okunur uygunluk (claim ALMAZ). Yalnız {owner_assigned, pending_is_user} döner. */
  | "workspace_bootstrap_pending_check";

export type RpcResult = { data: unknown; error: { code?: string; message?: string } | null };

export type LookupResult =
  | { status: "found"; user: { id: string; email?: string | null } }
  | { status: "not_found" }
  | { status: "error" };

export type CreateUserResult =
  | { ok: true; userId: string }
  /** `id_mismatch`: sağlayıcı istenen kimliği yok sayıp başka kimlikle kullanıcı oluşturdu (çağıran o kullanıcıyı sildi). */
  | { ok: false; kind: "email_exists" | "invalid" | "uncertain" | "id_mismatch" };

export interface BootstrapDeps {
  rpc(name: ClaimRpcName, args?: Record<string, unknown>): Promise<RpcResult>;
  hasAnyUser(): Promise<boolean>;
  getUserById(id: string): Promise<LookupResult>;
  createUser(input: { id: string; email: string; password: string }): Promise<CreateUserResult>;
  deleteUser(id: string): Promise<boolean>;
  /** `workspace_bootstrap.owner_id`: dolu → kimlik, boş → null, okunamadı → "error". */
  readOwnerId(): Promise<string | null | "error">;
  newId(): string;
  sleep(ms: number): Promise<void>;
  log(event: string, fields?: Record<string, unknown>): void;
}

export type BootstrapOutcome =
  | { kind: "created" }
  | { kind: "owner_exists" }
  | { kind: "in_progress"; retryAfterSeconds: number }
  | { kind: "conflict" }
  | { kind: "invalid_credentials" }
  | { kind: "uncertain"; retryAfterSeconds: number }
  | { kind: "owner_pending" }
  | { kind: "lock_stuck" }
  | { kind: "unavailable" }
  | { kind: "unexpected" }
  /** RPC'ler bu veritabanında yok (B2 uygulanmamış): çağıran eski doğrudan-tablo akışına düşer. */
  | { kind: "legacy" };

type Parsed = { ok: true; body: Record<string, unknown> } | { ok: false; reason: "missing" | "error" | "malformed" };

function isFunctionMissing(error: { code?: string; message?: string }): boolean {
  const code = error.code ?? "";
  const message = error.message ?? "";
  return code === "PGRST202" || code === "42883" || /could not find the function/i.test(message);
}

type RpcDeps = Pick<BootstrapDeps, "rpc" | "log">;

async function call(deps: RpcDeps, name: ClaimRpcName, args?: Record<string, unknown>): Promise<Parsed> {
  let result: RpcResult;
  try {
    result = await deps.rpc(name, args);
  } catch {
    deps.log("rpc_exception", { rpc: name });
    return { ok: false, reason: "error" };
  }
  if (result.error) {
    if (isFunctionMissing(result.error)) return { ok: false, reason: "missing" };
    deps.log("rpc_error", { rpc: name, errorCode: result.error.code });
    return { ok: false, reason: "error" };
  }
  const data = result.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof (data as { status?: unknown }).status !== "string") {
    deps.log("rpc_malformed", { rpc: name });
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, body: data as Record<string, unknown> };
}

const clampRetry = (value: unknown) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.ceil(value) : 1;
  return Math.min(Math.max(n, 1), 900);
};

const sameEmail = (a: string | null | undefined, b: string) => typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Sınırlı yeniden arama: tek bir başarısız çağrı "kullanıcı yok" demek değildir (B2 §7). */
async function lookupBounded(deps: BootstrapDeps, id: string): Promise<LookupResult> {
  let sawError = false;
  for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt += 1) {
    const result = await deps.getUserById(id).catch((): LookupResult => ({ status: "error" }));
    if (result.status === "found") return result;
    if (result.status === "error") sawError = true;
    if (attempt < LOOKUP_ATTEMPTS) await deps.sleep(LOOKUP_DELAY_MS);
  }
  return sawError ? { status: "error" } : { status: "not_found" };
}

/** Kilidi bırakmayı dener; sonucu çağırana bildirir ama hiçbir yanıtı değiştirmez (claim TTL ile kendiliğinden dolar). */
async function releaseBestEffort(deps: RpcDeps, claimId: string): Promise<"released" | "refused" | "error"> {
  const parsed = await call(deps, "workspace_bootstrap_claim_release", { p_claim_id: claimId });
  if (!parsed.ok) return "error";
  const status = parsed.body.status;
  if (status === "released" || status === "none" || status === "not_current" || status === "owner_exists") return "released";
  return "refused"; // pending_user_exists: kayıtlı kullanıcı Auth'ta var; kilit BİLEREK bırakılmadı.
}

/**
 * `set_owner` (idempotent) — geçici hatalarda sınırlı yeniden deneme. Sonuç durumu döner;
 * "retry_exhausted": hiç yanıt alınamadı.
 */
async function setOwner(deps: RpcDeps & Pick<BootstrapDeps, "sleep">, claimId: string, userId: string): Promise<string> {
  for (let attempt = 1; attempt <= SET_OWNER_ATTEMPTS; attempt += 1) {
    const parsed = await call(deps, "workspace_bootstrap_claim_set_owner", { p_claim_id: claimId, p_user_id: userId });
    if (parsed.ok) {
      const status = String(parsed.body.status);
      if (status !== "user_not_found") return status; // user_not_found: Auth yayılımı gecikmesi olabilir → yeniden dene
    } else if (parsed.reason === "missing") {
      return "retry_exhausted";
    }
    if (attempt < SET_OWNER_ATTEMPTS) await deps.sleep(LOOKUP_DELAY_MS);
  }
  return "retry_exhausted";
}

/**
 * Bulunan (Auth'ta var) kullanıcıyı çalışma alanı sahibi yapar. KULLANICIYI SİLMEZ.
 * Kullanıcı bu isteğin e-postasıyla eşleşiyorsa kurulum bu istek için başarıdır ("created"); eşleşmiyorsa yarım kalmış
 * önceki kurulum tamamlanmıştır ve bu istek "owner_exists" alır (üçüncü kişi hesabı ele geçiremez).
 */
async function adoptUser(deps: BootstrapDeps, claimId: string, user: { id: string; email?: string | null }, email: string): Promise<BootstrapOutcome> {
  const status = await setOwner(deps, claimId, user.id);
  if (status === "owner_set") return sameEmail(user.email, email) ? { kind: "created" } : { kind: "owner_exists" };
  if (status === "owner_exists") {
    const owner = await deps.readOwnerId();
    if (owner === user.id && sameEmail(user.email, email)) return { kind: "created" };
    return { kind: "owner_exists" };
  }
  if (status === "not_current" || status === "pending_mismatch" || status === "none") return { kind: "conflict" };
  return { kind: "owner_pending" };
}

export async function runClaimBootstrap(deps: BootstrapDeps, input: { email: string; password: string }): Promise<BootstrapOutcome> {
  const { email, password } = input;

  // 1) Claim edin / devral.
  const acquired = await call(deps, "workspace_bootstrap_claim_acquire", { p_ttl_seconds: CLAIM_TTL_SECONDS });
  if (!acquired.ok) {
    if (acquired.reason === "missing") return { kind: "legacy" };
    return { kind: acquired.reason === "malformed" ? "unexpected" : "unavailable" };
  }
  const acq = acquired.body;
  if (acq.status === "owner_exists") return { kind: "owner_exists" };
  if (acq.status === "claim_active") return { kind: "in_progress", retryAfterSeconds: clampRetry(acq.retry_after_seconds) };
  if (acq.status !== "acquired" || typeof acq.claim_id !== "string" || !acq.claim_id) return { kind: "unexpected" };
  const claimId = acq.claim_id;
  const pendingId = typeof acq.pending_user_id === "string" && acq.pending_user_id ? acq.pending_user_id : null;
  deps.log("claim_acquired", { recovered: acq.recovered === true, hadPending: pendingId !== null });

  let userId: string;

  if (pendingId) {
    // 2a) Devralınan claim: önceki pending kullanıcı. Kimlik HEMEN DEĞİŞTİRİLMEZ.
    const found = await lookupBounded(deps, pendingId);
    if (found.status === "found") return adoptUser(deps, claimId, found.user, email);
    if (found.status === "error") return { kind: "uncertain", retryAfterSeconds: CLAIM_TTL_SECONDS };
    userId = pendingId; // sınırlı aramada bulunamadı: AYNI kimlik yeniden kullanılır
  } else {
    userId = deps.newId();
  }

  // 2b) Auth'ta (pending dışında) herhangi bir kullanıcı varsa kurulum zaten yapılmıştır (bootstrap dışında açılmış hesap
  // dahil): yeni hesap oluşturulmaz, claim bırakılır.
  let anyUser: boolean;
  try {
    anyUser = await deps.hasAnyUser();
  } catch {
    deps.log("list_users_failed");
    await releaseBestEffort(deps, claimId);
    return { kind: "unexpected" };
  }
  if (anyUser) {
    await releaseBestEffort(deps, claimId);
    return { kind: "owner_exists" };
  }

  // 3) Kimliği, createUser ÖNCESİNDE claim'e kaydet.
  const pending = await call(deps, "workspace_bootstrap_claim_record_pending", { p_claim_id: claimId, p_user_id: userId });
  if (!pending.ok) return { kind: "uncertain", retryAfterSeconds: CLAIM_TTL_SECONDS };
  const pendingStatus = String(pending.body.status);
  if (pendingStatus === "owner_exists") return { kind: "owner_exists" };
  if (pendingStatus === "not_current" || pendingStatus === "expired" || pendingStatus === "none" || pendingStatus === "pending_user_exists") return { kind: "conflict" };
  if (pendingStatus === "user_exists") {
    await releaseBestEffort(deps, claimId);
    return { kind: "unexpected" };
  }
  if (pendingStatus !== "recorded") return { kind: "unexpected" };

  // 4) Kullanıcıyı belirlenen kimlikle oluştur.
  const created = await deps.createUser({ id: userId, email, password }).catch((): CreateUserResult => ({ ok: false, kind: "uncertain" }));
  if (created.ok) {
    return finishCreated(deps, claimId, userId);
  }

  if (created.kind === "id_mismatch") {
    // Sağlayıcı `id`'yi desteklemiyor/yok saydı: claim kimliğiyle eşleşen kullanıcı yok, sahiplik yazılamaz. Fail-closed.
    deps.log("create_user_id_ignored");
    await releaseBestEffort(deps, claimId);
    return { kind: "unexpected" };
  }

  // createUser başarısız/belirsiz: önce kullanıcı gerçekten oluşmuş mu (uçuşan/yanıtı kaybolan çağrı) diye bak.
  const lookup = await lookupBounded(deps, userId);
  if (lookup.status === "found") return adoptUser(deps, claimId, lookup.user, email);
  if (created.kind === "email_exists" && lookup.status === "not_found") {
    // E-posta başka bir hesapta kayıtlı ve bizim kimliğimiz KESİN olarak yok: hesap zaten var.
    // (Arama hata verdiyse "yok" denemez: sağlayıcının "zaten var" yanıtı bizim uçuştaki kimliğimizden de gelebilir;
    // claim bırakılırsa oluşan kullanıcı sahipsiz yetim kalırdı → aşağıdaki "belirsiz" yoluna düşer.)
    await releaseBestEffort(deps, claimId);
    return { kind: "owner_exists" };
  }
  if (created.kind === "invalid" && lookup.status === "not_found") {
    const release = await releaseBestEffort(deps, claimId);
    if (release === "error") return { kind: "lock_stuck" };
    return { kind: "invalid_credentials" };
  }
  // Belirsiz: claim bırakılmaz, kullanıcı silinmez. Bir sonraki istek (TTL sonrası) aynı kimlikle sürdürür.
  deps.log("create_user_uncertain");
  return { kind: "uncertain", retryAfterSeconds: CLAIM_TTL_SECONDS };
}

/** Bu istekte KESİN oluşturulan kullanıcı için sahiplik yazımı. */
async function finishCreated(deps: BootstrapDeps, claimId: string, userId: string): Promise<BootstrapOutcome> {
  const status = await setOwner(deps, claimId, userId);
  if (status === "owner_set") return { kind: "created" };
  if (status === "owner_exists") {
    const owner = await deps.readOwnerId();
    if (owner === userId) return { kind: "created" };
    if (typeof owner === "string") {
      // Başka bir kimlik sahip; bu istekte KESİN oluşturulan ve sahip olmayan kullanıcı güvenle silinebilir.
      const deleted = await deps.deleteUser(userId).catch(() => false);
      deps.log("created_user_cleanup", { deleted });
    }
    return { kind: "owner_exists" };
  }
  // not_current / pending_mismatch / none: claim devralındı ya da kilit sıfırlandı. Kullanıcı SİLİNMEZ: devralan istek
  // aynı pending kimliği yeniden kullanır ve tamamlar (silmek onun sahibini yok ederdi).
  if (status === "not_current" || status === "pending_mismatch" || status === "none") return { kind: "conflict" };
  return { kind: "owner_pending" };
}

/** Çağrıya süre sınırı koyar (süren çağrı iptal EDİLEMEZ; sonradan tamamlanabilir). */
export class DeadlineError extends Error {
  constructor() {
    super("deadline");
    this.name = "DeadlineError";
  }
}
export function withDeadline<T>(work: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError()), ms);
    Promise.resolve(work).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export type CompleteDeps = Pick<BootstrapDeps, "rpc" | "readOwnerId" | "sleep" | "log">;

export type CompleteOutcome =
  | { kind: "completed" }
  | { kind: "owner_exists" }
  | { kind: "in_progress"; retryAfterSeconds: number }
  | { kind: "not_pending_user" }
  | { kind: "nothing_pending" }
  | { kind: "conflict" }
  | { kind: "owner_pending" }
  | { kind: "unavailable" }
  | { kind: "unexpected" };

/**
 * F6 — yetim kullanıcının KENDİ sahipliğini tamamlaması. Çağıran, kimliği SUNUCUDA doğrulanmış (Bearer → getUser)
 * oturum sahibidir; `authUserId` istek gövdesinden ALINMAZ.
 *
 * Güvenlik: sahiplik yalnız (1) claim süresi dolmuş ve sahipsiz kurulum devralınabildiğinde, (2) o kurulumun kayıtlı
 * pending kullanıcısı OTURUM SAHİBİNİN KENDİSİ olduğunda yazılır. Başkasının bekleyen kurulumuna, kimliği olmayan
 * kurulumlara ve dolu owner'a dokunulmaz. Yazım yalnız mevcut `set_owner` RPC'siyle yapılır (DB: claim sınırlaması,
 * pending eşleşmesi, kullanıcı varlığı, çift owner engeli). Yeni SQL/RLS/SECURITY DEFINER yoktur.
 */
export async function completePendingOwner(deps: CompleteDeps, authUserId: string, options: { ttlSeconds?: number } = {}): Promise<CompleteOutcome> {
  const acquired = await call(deps, "workspace_bootstrap_claim_acquire", { p_ttl_seconds: options.ttlSeconds ?? CLAIM_TTL_SECONDS });
  if (!acquired.ok) return { kind: acquired.reason === "malformed" ? "unexpected" : "unavailable" };
  const acq = acquired.body;
  // Owner zaten dolu: kullanıcı kendisiyse (ör. önceki isteğin yanıtı kayboldu) işlem idempotent başarıdır; değilse reddedilir.
  if (acq.status === "owner_exists") return (await deps.readOwnerId()) === authUserId ? { kind: "completed" } : { kind: "owner_exists" };
  if (acq.status === "claim_active") return { kind: "in_progress", retryAfterSeconds: clampRetry(acq.retry_after_seconds) };
  if (acq.status !== "acquired" || typeof acq.claim_id !== "string" || !acq.claim_id) return { kind: "unexpected" };
  const claimId = acq.claim_id;
  const pendingId = typeof acq.pending_user_id === "string" && acq.pending_user_id ? acq.pending_user_id : null;

  if (!pendingId) {
    // Bekleyen kurulum yok (ör. bootstrap dışında açılmış hesap): sahiplik ATANMAZ; bu çağrının açtığı kilit bırakılır.
    await releaseBestEffort(deps, claimId);
    return { kind: "nothing_pending" };
  }
  if (pendingId !== authUserId) {
    // Başkasının bekleyen kurulumu: dokunulmaz (kilit bırakmayı dener; pending kullanıcı varsa DB reddeder ve claim TTL ile söner).
    await releaseBestEffort(deps, claimId);
    return { kind: "not_pending_user" };
  }

  const status = await setOwner(deps, claimId, authUserId);
  if (status === "owner_set") return { kind: "completed" };
  if (status === "owner_exists") return (await deps.readOwnerId()) === authUserId ? { kind: "completed" } : { kind: "owner_exists" };
  if (status === "not_current" || status === "pending_mismatch" || status === "none") return { kind: "conflict" };
  return { kind: "owner_pending" };
}
