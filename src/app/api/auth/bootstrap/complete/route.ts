import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

import {
  AUTH_DEADLINE_MS,
  COMPLETE_CLAIM_TTL_SECONDS,
  RPC_DEADLINE_MS,
  completePendingOwner,
  withDeadline,
  type CompleteDeps,
  type CompleteOutcome,
} from "@/lib/bootstrap-claim";
import { BOOTSTRAP_CODES } from "@/lib/bootstrap-codes";
import { collectUsersForEligibility, isEarliestUser } from "@/lib/bootstrap-eligibility";
import { bootstrapTargetGuardReason } from "@/lib/bootstrap-target-guard";
import { authenticateRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * F6: Yetim (sahipsiz) ilk hesabın KENDİ sahipliğini tamamlaması.
 *  - GET  : salt okunur UYGUNLUK (yalnız boolean'lar): `ownerAssigned` ve `eligible`.
 *  - POST : tamamlama. Kimlik gövdeden ALINMAZ (Bearer → getUser).
 *
 * Güvenlik katmanları (POST): (1) hedef proje koruması, (2) sunucuda doğrulanmış oturum, (3) dolu owner → claim ALINMAZ,
 * (4) uygunluk: salt okunur RPC `workspace_bootstrap_pending_check` (kayıtlı bekleyen kullanıcı = oturum sahibi) — RPC YOKSA
 * (PGRST202/42883) eski "en eski Auth kullanıcısı" yolu; uygun değilse claim ALINMAZ (F6-a), (5) claim en kısa süreyle (30 sn)
 * alınır, (6) sahiplik yalnız kayıtlı bekleyen kullanıcı = oturum sahibi ise `set_owner` ile yazılır (DB sınırları).
 * RPC: supabase/migrations/20261202120000_add_bootstrap_pending_check.sql (yerelde yazıldı/test edildi; hiçbir veritabanına uygulanmadı).
 */
function respond(outcome: CompleteOutcome): NextResponse {
  const json = (body: Record<string, unknown>, status: number, retryAfter?: number) =>
    NextResponse.json(body, { status, headers: { ...NO_STORE, ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) } });
  switch (outcome.kind) {
    case "completed":
      return json({ ok: true }, 200);
    case "owner_exists":
      return json({ error: "Çalışma alanı sahibi zaten atanmış.", code: BOOTSTRAP_CODES.OWNER_EXISTS }, 409);
    case "in_progress":
      return json({ error: `Bekleyen kurulum şu an başka bir işlemde. Lütfen ${outcome.retryAfterSeconds} saniye sonra tekrar deneyin.`, code: BOOTSTRAP_CODES.IN_PROGRESS, retryAfterSeconds: outcome.retryAfterSeconds }, 409, outcome.retryAfterSeconds);
    case "conflict":
      return json({ error: "Kurulum başka bir işlemle çakıştı. Lütfen durumu kontrol edip tekrar deneyin.", code: BOOTSTRAP_CODES.CONFLICT }, 409);
    case "not_pending_user":
      return json({ error: "Bu hesap, bekleyen kurulumun sahibi değil.", code: BOOTSTRAP_CODES.NOT_PENDING_USER }, 403);
    case "nothing_pending":
      return json({ error: "Tamamlanacak bekleyen bir kurulum bulunmuyor.", code: BOOTSTRAP_CODES.NOTHING_PENDING }, 409);
    case "owner_pending":
      return json({ error: "Sahiplik şu an kaydedilemedi. Birkaç dakika sonra tekrar deneyin. Lütfen sistem yöneticisine başvurun.", code: BOOTSTRAP_CODES.OWNER_PENDING }, 500);
    case "unavailable":
      return json({ error: "Sahiplik tamamlama şu an kullanılamıyor. Lütfen biraz sonra tekrar deneyin.", code: BOOTSTRAP_CODES.UNAVAILABLE }, 503);
    default:
      return json({ error: "Sahiplik tamamlanamadı." }, 500);
  }
}

type Context = { userId: string; client: SupabaseClient; deps: CompleteDeps };

/** Ortak: hedef koruması + oturum + sunucu istemcisi. Başarısızsa doğrudan yanıt döner. */
async function context(request: Request): Promise<Context | NextResponse> {
  const reason = bootstrapTargetGuardReason();
  if (reason) {
    console.error(`[auth/bootstrap/complete] Hedef proje korumasi istegi durdurdu: ${reason}`);
    return NextResponse.json({ error: "Bootstrap hedef proje korumasi nedeniyle devre disi." }, { status: 503, headers: NO_STORE });
  }
  const user = await authenticateRequest(request);
  if (!user.ok) return NextResponse.json({ error: user.error }, { status: user.status, headers: NO_STORE });
  const url = process.env.SUPABASE_URL?.trim();
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !secret) return NextResponse.json({ error: "Sunucu Supabase yapılandırması eksik." }, { status: 503, headers: NO_STORE });
  const client = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const deps: CompleteDeps = {
    rpc: async (name, args) => {
      const result = await withDeadline(client.rpc(name, args), RPC_DEADLINE_MS);
      return { data: result.data, error: result.error ? { code: result.error.code, message: result.error.message } : null };
    },
    readOwnerId: async () => {
      try {
        const { data, error } = await withDeadline(client.from("workspace_bootstrap").select("owner_id").eq("id", true).maybeSingle(), AUTH_DEADLINE_MS);
        if (error) return "error";
        return typeof data?.owner_id === "string" ? data.owner_id : null;
      } catch {
        return "error";
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (event, fields) => console.error(`[auth/bootstrap/complete] ${event}`, fields ?? {}),
  };
  return { userId: user.userId, client, deps };
}

type State = { ownerAssigned: boolean; ownerIsMe: boolean; eligible: boolean; failed: boolean };
const FAILED: State = { ownerAssigned: false, ownerIsMe: false, eligible: false, failed: true };

/** RPC yok (B9-C6 migration'ı uygulanmamış): yalnız bu durumda eski "en eski kullanıcı" ön koşuluna düşülür. */
function isFunctionMissing(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883" || /could not find the function/i.test(error.message ?? "");
}

type PendingCheck = { kind: "result"; ownerAssigned: boolean; pendingIsUser: boolean } | { kind: "missing" } | { kind: "failed" };

/** B9-C6: salt okunur RPC. Kimlik OTURUMDAN gelir (istemciden değil); claim ALINMAZ. */
async function pendingCheck(ctx: Context): Promise<PendingCheck> {
  try {
    const { data, error } = await ctx.deps.rpc("workspace_bootstrap_pending_check", { p_user_id: ctx.userId });
    if (error) return isFunctionMissing(error) ? { kind: "missing" } : { kind: "failed" };
    const body = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    if (!body || typeof body.owner_assigned !== "boolean" || typeof body.pending_is_user !== "boolean") return { kind: "failed" }; // bozuk yanıt: güvenli taraf
    return { kind: "result", ownerAssigned: body.owner_assigned, pendingIsUser: body.pending_is_user };
  } catch {
    return { kind: "failed" };
  }
}

/** Yedek (RPC yokken): owner boş VE oturum sahibi en eski Auth kullanıcısı. Liste eksik/okunamazsa güvenli taraf. */
async function oldestUserFallback(ctx: Context): Promise<State> {
  try {
    const users = await collectUsersForEligibility(async (page, perPage) => {
      const { data, error } = await withDeadline(ctx.client.auth.admin.listUsers({ page, perPage }), AUTH_DEADLINE_MS);
      if (error) return "error";
      return { users: data.users.map((u) => ({ id: u.id, created_at: u.created_at })), nextPage: data.nextPage, total: data.total };
    });
    if (users === "error") return FAILED;
    if (users === null) return { ownerAssigned: false, ownerIsMe: false, eligible: false, failed: false }; // eksik liste: uygun DEĞİL (claim alınmaz)
    return { ownerAssigned: false, ownerIsMe: false, eligible: isEarliestUser(users, ctx.userId), failed: false };
  } catch {
    return FAILED;
  }
}

/**
 * Salt okunur uygunluk. Sıra: (1) owner dolu mu, (2) RPC: kayıtlı bekleyen kullanıcı = oturum sahibi mi (B9-C6),
 * (3) YALNIZ RPC yoksa (PGRST202/42883) eski en-eski-kullanıcı yolu. RPC başka hata/bozuk yanıt verirse YEDEĞE DÜŞÜLMEZ
 * (güvenli taraf: uygun değil / 503). Kesin yetki yine POST'ta (`acquire` + `set_owner`).
 */
async function eligibility(ctx: Context): Promise<State> {
  const owner = await ctx.deps.readOwnerId();
  if (owner === "error") return FAILED;
  if (owner !== null) return { ownerAssigned: true, ownerIsMe: owner === ctx.userId, eligible: false, failed: false };

  const check = await pendingCheck(ctx);
  if (check.kind === "failed") return FAILED;
  if (check.kind === "missing") return oldestUserFallback(ctx);
  if (check.ownerAssigned) {
    // Okuma ile RPC arasında owner atandı: sahibi yeniden oku (idempotent 200 için "ben miyim").
    const again = await ctx.deps.readOwnerId();
    if (again === "error") return FAILED;
    return { ownerAssigned: again !== null, ownerIsMe: again === ctx.userId, eligible: false, failed: false };
  }
  return { ownerAssigned: false, ownerIsMe: false, eligible: check.pendingIsUser, failed: false };
}

export async function GET(request: Request) {
  const ctx = await context(request);
  if (ctx instanceof NextResponse) return ctx;
  const state = await eligibility(ctx);
  return NextResponse.json({ ownerAssigned: state.ownerAssigned, eligible: state.eligible }, { headers: NO_STORE });
}

export async function POST(request: Request) {
  const ctx = await context(request);
  if (ctx instanceof NextResponse) return ctx;
  try {
    const state = await eligibility(ctx);
    if (state.failed) return respond({ kind: "unavailable" });
    if (state.ownerAssigned) return respond(state.ownerIsMe ? { kind: "completed" } : { kind: "owner_exists" }); // claim ALINMAZ
    if (!state.eligible) return respond({ kind: "not_pending_user" }); // claim ALINMAZ (F6-a)
    return respond(await completePendingOwner(ctx.deps, ctx.userId, { ttlSeconds: COMPLETE_CLAIM_TTL_SECONDS }));
  } catch (error) {
    console.error("[auth/bootstrap/complete] Beklenmeyen hata.", { errorName: error instanceof Error ? error.name : "UnknownError" });
    return NextResponse.json({ error: "Sahiplik tamamlanamadı." }, { status: 500, headers: NO_STORE });
  }
}
