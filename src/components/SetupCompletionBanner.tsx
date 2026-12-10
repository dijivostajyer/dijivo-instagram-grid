"use client";

import { useEffect, useRef, useState } from "react";

import { withBasePath } from "@/lib/base-path";
import { BOOTSTRAP_CODES } from "@/lib/bootstrap-codes";

/**
 * F6: yarım kalmış ilk kurulumda (hesap oluştu, sahiplik kaydedilemedi) oturum sahibine bir defalık "Kurulumu Tamamla".
 *
 * GÖSTERİLME KOŞULU (sunucu kararı): `GET /api/auth/bootstrap/complete` → `eligible: true` ⇔ çalışma alanı sahibi BOŞ ve
 * oturum sahibi mevcut Auth kullanıcılarının EN ESKİSİ. Bu salt okunur ön koşuldur (kesin yetki POST'ta: bekleyen kurulumun
 * kullanıcısı oturum sahibi olmalı). Owner atanmışsa, başka kullanıcıysa, sunucu hata verirse veya belirteç yoksa HİÇBİR
 * ŞEY çizilmez. İstemci kimlik göndermez; yalnız oturumun Bearer belirteci kullanılır.
 */
const CHECK_TIMEOUT_MS = 15_000;
const SUBMIT_TIMEOUT_MS = 30_000;
const OWNER_CACHE_KEY = "dijivo-owner-assigned"; // yalnız "owner atanmış" bilgisini (sessionStorage, sekme boyunca) önbelleğe alır

type Phase = "checking" | "hidden" | "ready" | "working" | "done" | "error";

function readCache(): boolean {
  try { return window.sessionStorage.getItem(OWNER_CACHE_KEY) === "1"; } catch { return false; }
}
function writeCache() {
  try { window.sessionStorage.setItem(OWNER_CACHE_KEY, "1"); } catch { /* depolama yoksa önbelleksiz devam */ }
}

async function timedFetch(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const errorText = (code: string | undefined, retry: number | undefined): { text: string; retryable: boolean; hideAction: boolean } => {
  switch (code) {
    case BOOTSTRAP_CODES.IN_PROGRESS:
      return { text: `Başka bir işlem sürüyor. ${retry ? `${retry} saniye` : "Biraz"} sonra tekrar deneyin.`, retryable: true, hideAction: false };
    case BOOTSTRAP_CODES.CONFLICT:
      return { text: "Kurulum başka bir işlemle çakıştı. Lütfen tekrar deneyin.", retryable: true, hideAction: false };
    case BOOTSTRAP_CODES.NOT_PENDING_USER:
      return { text: "Bu hesap, bekleyen kurulumun sahibi değil. Kurulumu yalnız ilk hesabın sahibi tamamlayabilir.", retryable: false, hideAction: true };
    case BOOTSTRAP_CODES.NOTHING_PENDING:
      return { text: "Tamamlanacak bekleyen bir kurulum bulunmuyor. Lütfen sistem yöneticisine başvurun.", retryable: false, hideAction: true };
    case BOOTSTRAP_CODES.OWNER_EXISTS:
      return { text: "Çalışma alanı sahibi zaten atanmış.", retryable: false, hideAction: true };
    default:
      return { text: "Kurulum şu an tamamlanamadı. Lütfen biraz sonra tekrar deneyin.", retryable: true, hideAction: false };
  }
};

export default function SetupCompletionBanner({ accessToken, onCompleted }: { accessToken: string | undefined; onCompleted?: () => void }) {
  const [phase, setPhase] = useState<Phase>("checking");
  const [message, setMessage] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(true);
  const busy = useRef(false); // çift tıklama/eşzamanlı gönderimi engeller

  useEffect(() => {
    if (!accessToken || readCache()) { setPhase("hidden"); return; }
    let cancelled = false;
    void timedFetch(withBasePath("/api/auth/bootstrap/complete"), { method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${accessToken}` } }, CHECK_TIMEOUT_MS)
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        if (cancelled) return;
        const data = (body && typeof body === "object" ? body : {}) as { eligible?: unknown; ownerAssigned?: unknown };
        if (response.ok && data.ownerAssigned === true) writeCache();
        setPhase(response.ok && data.eligible === true ? "ready" : "hidden");
      })
      .catch(() => { if (!cancelled) setPhase("hidden"); }); // ağ/zaman aşımı: sessizce gizli (normal akış etkilenmez)
    return () => { cancelled = true; };
  }, [accessToken]);

  if (phase === "checking" || phase === "hidden") return null;

  async function complete() {
    if (busy.current || !accessToken) return;
    busy.current = true;
    setPhase("working");
    setMessage(null);
    try {
      const response = await timedFetch(withBasePath("/api/auth/bootstrap/complete"), { method: "POST", headers: { Authorization: `Bearer ${accessToken}` } }, SUBMIT_TIMEOUT_MS);
      const body: unknown = await response.json().catch(() => null);
      if (response.ok) {
        writeCache();
        setPhase("done");
        setMessage("Kurulum tamamlandı. Hesabınız çalışma alanı sahibi olarak kaydedildi.");
        onCompleted?.();
        return;
      }
      const data = (body && typeof body === "object" ? body : {}) as { code?: unknown; retryAfterSeconds?: unknown };
      const code = typeof data.code === "string" ? data.code : undefined;
      const info = errorText(code, typeof data.retryAfterSeconds === "number" ? data.retryAfterSeconds : undefined);
      if (code === BOOTSTRAP_CODES.OWNER_EXISTS) writeCache();
      setCanRetry(info.retryable);
      setMessage(info.text);
      setPhase(info.hideAction ? "done" : "error");
    } catch {
      setCanRetry(true);
      setMessage("Sunucuya ulaşılamadı veya yanıt zamanında gelmedi. Kurulum tamamlanmış olabilir; birkaç saniye sonra tekrar deneyin.");
      setPhase("error");
    } finally {
      busy.current = false;
    }
  }

  const success = phase === "done" && message?.startsWith("Kurulum tamamlandı");
  return (
    <section
      aria-labelledby="setup-completion-title"
      className={`border-b px-4 py-3 text-sm ${success ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-amber-200 bg-amber-50 text-amber-900"}`}
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 id="setup-completion-title" className="font-semibold">{success ? "Kurulum tamamlandı" : "Kurulum tamamlanmadı"}</h2>
          {phase === "ready" || phase === "working" ? (
            <p className="mt-0.5">Hesabınız çalışma alanı sahibi olarak kaydedilemedi; yedekleme gibi sahip işlemleri şu an çalışmaz. Kurulumu bir kez tamamlayın.</p>
          ) : null}
          {message ? <p role={success ? "status" : "alert"} className="mt-0.5">{message}</p> : null}
        </div>
        {phase === "ready" || phase === "working" || (phase === "error" && canRetry) ? (
          <button
            type="button"
            onClick={() => void complete()}
            disabled={phase === "working"}
            className="inline-flex h-10 min-w-11 shrink-0 items-center justify-center rounded-lg bg-slate-900 px-4 font-medium text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-60"
          >
            {phase === "working" ? "Tamamlanıyor…" : "Kurulumu Tamamla"}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setPhase("hidden")}
            className="inline-flex h-10 min-w-11 shrink-0 items-center justify-center rounded-lg border border-current px-4 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600"
          >
            Tamam
          </button>
        )}
      </div>
    </section>
  );
}
