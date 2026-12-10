import type { NextResponse } from "next/server";

import { handleCalendarConfig } from "@/lib/calendar-config-service";

/**
 * İstemci store seçimi (§22): Supabase yapılandırılmış VE erişilebilir mi? Yalnızca boolean döner —
 * secret key asla dışarı çıkmaz. Önbellek, hız sınırı ve durum kodu anlamları için bkz.
 * `calendar-config-service.ts`.
 */
export async function GET(request: Request): Promise<NextResponse> {
  return handleCalendarConfig(request);
}
