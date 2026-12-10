"use client";

import { useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";

import GridManager from "@/components/GridManager";
import SetupCompletionBanner from "@/components/SetupCompletionBanner";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import { withBasePath } from "@/lib/base-path";
import { BOOTSTRAP_STAY_ON_FORM_CODES } from "@/lib/bootstrap-codes";

/** Ağ çağrıları sonsuza dek beklemesin: süre dolunca istek iptal edilir ve ekran hata/yeniden deneme durumuna geçer. */
const BOOTSTRAP_CHECK_TIMEOUT_MS = 15_000;
const BOOTSTRAP_SUBMIT_TIMEOUT_MS = 30_000;
const SESSION_VERIFY_TIMEOUT_MS = 20_000;

async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const TIMED_OUT = Symbol("timed-out");

/** Zaman aşımı: iş bitmezse `TIMED_OUT` döner (iş iptal edilmez; sonucu yok sayılır). */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function ErrorCard({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <main className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <section className="w-full max-w-sm rounded-2xl bg-white p-7 text-center shadow-sm">
        <AuthBrand title="Dijivo Workspace" />
        <p role="alert" className="mt-4 text-sm text-rose-700">{message}</p>
        <button type="button" onClick={onRetry} className="mt-5 w-full rounded bg-slate-900 p-2 text-white">
          Yeniden dene
        </button>
      </section>
    </main>
  );
}

function AuthBrand({ title }: { title: string }) {
  return (
    <div className="flex items-center gap-3">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={withBasePath("/brand/dijivo-logo.png")}
        alt="Dijivo"
        className="h-9 w-auto max-w-32 object-contain"
      />
      <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
    </div>
  );
}

export default function AuthGate() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [canBootstrap, setCanBootstrap] = useState<boolean | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
  const [showBootstrapForm, setShowBootstrapForm] = useState(false);
  const [sessionError, setSessionError] = useState(false);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [workspaceKey, setWorkspaceKey] = useState(0);
  const supabase = getSupabaseBrowserClient();

  useEffect(() => {
    if (!supabase) {
      setSession(null);
      return;
    }
    let cancelled = false;
    const verifySession = async (candidate?: Session | null) => {
      try {
        const verified = await withTimeout((async (): Promise<Session | null> => {
          const sessionResult = candidate === undefined
            ? await supabase.auth.getSession()
            : { data: { session: candidate } };
          const current = sessionResult.data.session;
          if (!current) return null;
          // `getSession` yerel depodaki eski token'ı döndürebilir. Uygulama
          // yalnız `/auth/v1/user` doğrulamasından geçen session ile açılır.
          const { data, error } = await supabase.auth.getUser();
          if (error || !data.user) return null;
          return { ...current, user: data.user };
        })(), SESSION_VERIFY_TIMEOUT_MS);
        if (cancelled) return;
        if (verified === TIMED_OUT) {
          // Doğrulama yanıt vermedi: sonsuz "Yükleniyor…" yerine yeniden deneme ekranı (içerik erişimi verilmez).
          setSessionError(true);
          return;
        }
        setSessionError(false);
        setSession(verified);
      } catch {
        // Ağ/Auth hatasında içerik erişimi verme; bootstrap kontrolüne düş.
        if (!cancelled) setSession(null);
      }
    };
    void verifySession();
    const { data: subscription } = supabase.auth.onAuthStateChange((_event, next) => {
      void verifySession(next);
    });
    return () => {
      cancelled = true;
      subscription.subscription.unsubscribe();
    };
  }, [supabase, sessionAttempt]);

  useEffect(() => {
    if (session !== null) return;
    let cancelled = false;
    setCanBootstrap(null);
    setBootstrapError(null);
    void fetchWithTimeout(withBasePath("/api/auth/bootstrap"), { cache: "no-store" }, BOOTSTRAP_CHECK_TIMEOUT_MS)
      .then(async (response) => {
        const data: unknown = await response.json().catch(() => null);
        // 503: sunucu hedef proje koruması/yapılandırması başarısız. Koruma atlanmaz; yalnız nedeni açıklanır.
        if (response.status === 503) throw new Error("SERVER_CONFIG");
        if (!response.ok || typeof (data as { canBootstrap?: unknown } | null)?.canBootstrap !== "boolean") {
          throw new Error("Bootstrap durumu doğrulanamadı.");
        }
        return data as { canBootstrap: boolean };
      })
      .then((data) => {
        if (!cancelled) setCanBootstrap(data.canBootstrap);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setBootstrapError(
          error instanceof Error && error.message === "SERVER_CONFIG"
            ? "Sunucu yapılandırması eksik veya hatalı olduğu için giriş durumu doğrulanamıyor. Lütfen sistem yöneticisine başvurun."
            : "Giriş durumu doğrulanamadı. Lütfen tekrar deneyin.",
        );
      });
    return () => { cancelled = true; };
  }, [session, bootstrapAttempt]);

  if (session === undefined) {
    if (sessionError) {
      return <ErrorCard
        message="Oturum durumu zamanında doğrulanamadı. Bağlantınızı kontrol edip tekrar deneyin."
        onRetry={() => { setSessionError(false); setSessionAttempt((attempt) => attempt + 1); }}
      />;
    }
    return <main className="min-h-screen grid place-items-center">Yükleniyor…</main>;
  }
  const handleLogout = async () => {
    if (!supabase) return;
    try {
      const { error } = await supabase.auth.signOut();
      if (error) setMessage("Çıkış yapılamadı. Lütfen tekrar deneyin.");
    } catch {
      setMessage("Çıkış yapılamadı. Lütfen tekrar deneyin.");
    }
  };
  if (!supabase) return <main className="min-h-screen grid place-items-center p-6 text-center">Supabase Auth yapılandırılmadı. <code>NEXT_PUBLIC_SUPABASE_URL</code> ve <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code> ekleyin.</main>;

  const handleSignIn = async () => {
    setBusy(true); setMessage(null);
    try {
      const result = await supabase.auth.signInWithPassword({ email, password });
      if (result.error) setMessage(result.error.message);
    } catch {
      setMessage("Giriş yapılamadı. Bağlantınızı kontrol edip tekrar deneyin.");
    } finally {
      setBusy(false);
    }
  };

  const handleBootstrap = async () => {
    const normalizedEmail = email.trim();
    if (!normalizedEmail) {
      setMessage("E-posta adresi gerekli.");
      return;
    }
    if (password.length < 6) {
      setMessage("Şifre en az 6 karakter olmalı.");
      return;
    }
    if (password !== confirmPassword) {
      setMessage("Şifreler uyuşmuyor.");
      return;
    }
    setBusy(true); setMessage(null);
    let response: Response;
    try {
      response = await fetchWithTimeout(withBasePath("/api/auth/bootstrap"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: normalizedEmail, password }),
      }, BOOTSTRAP_SUBMIT_TIMEOUT_MS);
    } catch {
      // Ağ hatası/zaman aşımı: sunucu işlemi tamamlamış olabilir. Form açık kalır; aynı bilgilerle yeniden deneme güvenlidir
      // (sunucu idempotent: tamamlanmışsa aynı hesap kurtarılır, yoksa ikinci hesap oluşmaz).
      setBusy(false);
      setMessage("Sunucuya ulaşılamadı veya yanıt zamanında gelmedi. Kurulum tamamlanmış olabilir; birkaç saniye bekleyip aynı bilgilerle tekrar deneyin.");
      return;
    }
    const body: unknown = await response.json().catch(() => null);
    const code = typeof (body as { code?: unknown } | null)?.code === "string" ? (body as { code: string }).code : undefined;
    const serverMessage = typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error.trim() : "";
    if (!response.ok) {
      setBusy(false);
      // 409 owner_exists: hesap zaten var → giriş formu. Süren kurulum/çakışma/geçici hata/doğrulama hatası: form açık kalır.
      if (response.status === 409 && !(code && BOOTSTRAP_STAY_ON_FORM_CODES.includes(code))) {
        setCanBootstrap(false);
        setMessage(serverMessage || "İlk hesap zaten oluşturuldu. Lütfen giriş yapın.");
        return;
      }
      setMessage(serverMessage || (response.status >= 500 ? "İlk hesap şu an oluşturulamadı. Lütfen biraz sonra tekrar deneyin." : "İlk hesap oluşturulamadı."));
      return;
    }
    try {
      const result = await supabase.auth.signInWithPassword({ email: normalizedEmail, password });
      if (result.error) {
        // Hesap oluştu ama otomatik giriş olmadı: bootstrap formunda KALMA (yeniden gönderim 409 verir); giriş formuna geç.
        setCanBootstrap(false);
        setMessage("Hesap oluşturuldu ancak otomatik giriş yapılamadı. Lütfen aynı bilgilerle giriş yapın.");
      } else {
        setMessage("Hesap oluşturuldu. Giriş yapılıyor…");
      }
    } catch {
      setCanBootstrap(false);
      setMessage("Hesap oluşturuldu ancak otomatik giriş yapılamadı. Lütfen aynı bilgilerle giriş yapın.");
    } finally {
      setBusy(false);
    }
  };

  if (session) {
    return (
      <>
        {/* F6: yarım kalmış ilk kurulumda yalnız hak sahibi hesapta (sunucu doğrular) bir defalık "Kurulumu Tamamla". */}
        <SetupCompletionBanner key={session.user.id} accessToken={session.access_token} onCompleted={() => setWorkspaceKey((key) => key + 1)} />
        <GridManager key={workspaceKey} userEmail={session.user.email ?? ""} onLogout={() => void handleLogout()} />
      </>
    );
  }

  if (bootstrapError) {
    return <ErrorCard message={bootstrapError} onRetry={() => setBootstrapAttempt((attempt) => attempt + 1)} />;
  }

  // Kullanıcı varsa - normal giriş formu
  if (canBootstrap === false) {
    return <main className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <form className="w-full max-w-sm rounded-2xl bg-white p-7 shadow-sm" onSubmit={(event) => { event.preventDefault(); void handleSignIn(); }}>
        <AuthBrand title="Dijivo Workspace" />
        <p className="mt-2 text-sm text-slate-600">Workspace'ınıza güvenle giriş yapın.</p>
        <label className="mt-5 block text-sm">E-posta<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="mt-1 w-full rounded border p-2" /></label>
        <label className="mt-3 block text-sm">Şifre<input required minLength={6} type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded border p-2" /></label>
        {message && <p className="mt-3 text-sm text-rose-700">{message}</p>}
        <button disabled={busy} className="mt-5 w-full rounded bg-slate-900 p-2 text-white">Giriş yap</button>
      </form>
    </main>;
  }

  // Kullanıcı yok - iki aşamalı bootstrap
  if (canBootstrap === true) {
    if (!showBootstrapForm) {
      // İlk aşama: Sadece açıklama + buton
      return <main className="min-h-screen grid place-items-center bg-slate-50 p-6">
        <div className="w-full max-w-sm rounded-2xl bg-white p-7 shadow-sm text-center">
          <AuthBrand title="Dijivo Workspace" />
          <p className="mt-4 text-sm text-slate-600">
            Bu çalışma alanında henüz bir kullanıcı bulunmuyor. İlk yönetici hesabını oluşturarak başlayabilirsiniz.
          </p>
          <button
            type="button"
            onClick={() => setShowBootstrapForm(true)}
            className="mt-6 w-full rounded bg-slate-900 p-3 text-white font-medium"
          >
            İlk Hesabı Oluştur
          </button>
        </div>
      </main>;
    }

    // İkinci aşama: Form
    return <main className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <form className="w-full max-w-sm rounded-2xl bg-white p-7 shadow-sm" onSubmit={(event) => { event.preventDefault(); void handleBootstrap(); }}>
        <AuthBrand title="İlk Hesabı Oluştur" />
        <p className="mt-2 text-sm text-slate-600">Yönetici hesabınızı oluşturun.</p>
        <label className="mt-5 block text-sm">E-posta<input required type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="mt-1 w-full rounded border p-2" /></label>
        <label className="mt-3 block text-sm">Şifre<input required minLength={6} type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded border p-2" /></label>
        <label className="mt-3 block text-sm">Şifreyi tekrar gir<input required minLength={6} type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} className="mt-1 w-full rounded border p-2" /></label>
        {message && <p className="mt-3 text-sm text-rose-700">{message}</p>}
        <button disabled={busy} className="mt-5 w-full rounded bg-slate-900 p-2 text-white">Hesabı Oluştur</button>
        <button
          type="button"
          disabled={busy}
          onClick={() => { setShowBootstrapForm(false); setEmail(""); setPassword(""); setConfirmPassword(""); setMessage(null); }}
          className="mt-3 w-full text-sm text-slate-600 hover:text-slate-900"
        >
          İptal
        </button>
      </form>
    </main>;
  }

  // Loading state
  return <main className="min-h-screen grid place-items-center">Yükleniyor…</main>;
}
