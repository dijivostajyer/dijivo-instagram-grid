import { NextResponse } from "next/server";

import { buildMediaObjectPath, isInstagramObjectId, isSafePurpose, validateMediaUpload } from "@/lib/media-upload-policy";
import { createRateLimiter } from "@/lib/rate-limit";
import { authenticateRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const rateLimiter = createRateLimiter({ max: 60, windowMs: 10 * 60 * 1000 });
const MAX_BODY_BYTES = 2048;

/**
 * Büyük medya (resumable) yüklemesi öncesi sunucu doğrulaması: oturum + bildirilen boyut/MIME/yol.
 * Yüklemenin kendisi tarayıcıdan doğrudan Supabase Storage'a (kullanıcının oturum belirteciyle, RLS ile) gider;
 * service-role anahtarı tarayıcıya ASLA verilmez. Bu uç yalnızca nesne yolunu üretir ve metaveriyi doğrular.
 * İçe aktarılan Instagram medyası için istemci sabit bir nesne kimliği (`objectId`, yalnız `ig-<32 hex>`) bildirebilir:
 * yol o zaman rastgele değil deterministiktir, böylece aynı medya yeniden aktarıldığında aynı nesneye denk gelir.
 * İstemci yolun yalnız SON segmentini (uzantısız) etkiler; kullanıcı öneki oturumdan, uzantı doğrulanan MIME'dan gelir.
 * Bayt düzeyindeki limit/MIME zorlaması Storage (bucket + proje limiti) tarafındadır.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequest(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!rateLimiter.take(auth.userId)) return NextResponse.json({ error: "Çok fazla yükleme isteği. Biraz bekleyin." }, { status: 429 });

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return NextResponse.json({ error: "İstek çok büyük." }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Geçersiz istek." }, { status: 400 });
  }
  const { purpose, size, mime, objectId } = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (!isSafePurpose(purpose)) return NextResponse.json({ error: "Geçersiz yükleme amacı." }, { status: 400 });
  // Alan gönderildiyse (null/boş dahil) biçimi tam tutmalı; sessizce rastgele yola düşülmez.
  if (objectId !== undefined && !isInstagramObjectId(objectId)) return NextResponse.json({ error: "Geçersiz medya kimliği." }, { status: 400 });
  const verdict = validateMediaUpload({ size, mime });
  if (!verdict.ok) return NextResponse.json({ error: verdict.error }, { status: 400 });

  const path = buildMediaObjectPath(auth.userId, purpose, verdict.extension, objectId ?? crypto.randomUUID());
  return NextResponse.json({ path, contentType: verdict.contentType });
}
