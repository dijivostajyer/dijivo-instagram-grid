/**
 * F6 sahiplik tamamlama — SALT OKUNUR uygunluk ön koşulu.
 *
 * Bekleyen kurulumun kullanıcısı SQL'den salt okunur öğrenilemez (claim kolonlarına service_role'ün SELECT yetkisi yoktur;
 * `acquire` ise claim'i ALIR). Ama bootstrap yalnız sistemde HİÇ kullanıcı yokken çalışır; dolayısıyla yarım kalmış
 * kurulumun kullanıcısı her zaman mevcut Auth kullanıcıları içinde EN ESKİ oluşturulandır. Bu, gerekli (yeterli değil)
 * bir koşuldur: ikinci ve sonraki hesaplar (ör. Dashboard'dan eklenenler) elenir; kesin yetki yine `set_owner` ve
 * bekleyen kullanıcı eşleşmesiyle (POST) verilir.
 */
export const ELIGIBILITY_USER_LIMIT = 1000;

export type UserStamp = { id: string; created_at?: string | null };

export type UserPage = { users: readonly UserStamp[]; nextPage?: number | null; total?: number | null };

/**
 * Eligibility için TÜM kullanıcıları güvenle toplar; okunamazsa `"error"`, eksik olduğundan emin olamazsa `null` (ikisi de fail-closed).
 *
 * Neden: `listUsers` yalnız bir sayfa döndürür. Sunucu `perPage` değerini kısarsa (doğrulanmadı) ya da kullanıcı sayısı sayfayı
 * aşarsa, ilk sayfadaki "en eski" kullanıcı gerçek en eski olmayabilir. SDK'nın `nextPage`/`total` alanları `link` başlığından
 * ayrıştırılır ve sayfa numarasının yalnız İLK hanesini okur (auth-js 2.117.2 GoTrueAdminApi.listUsers); başlık yoksa
 * `total` 0 kalır. Bu yüzden bu alanlara TEK BAŞINA güvenilmez. Kural: sayfa 1 tam dolu ise, SDK sonraki sayfa/toplam
 * bildiriyorsa ya da sayfa 2 boş değilse liste eksiktir.
 */
export async function collectUsersForEligibility(
  listPage: (page: number, perPage: number) => Promise<UserPage | "error">,
  perPage = ELIGIBILITY_USER_LIMIT,
): Promise<UserStamp[] | "error" | null> {
  const first = await listPage(1, perPage);
  if (first === "error") return "error";
  if (first.users.length >= perPage) return null;
  if (typeof first.nextPage === "number" && first.nextPage > 0) return null;
  if (typeof first.total === "number" && first.total > first.users.length) return null;
  // Sunucu perPage'i kısmış olabilir: başlıklardan bağımsız, ikinci sayfa BOŞ olmalı. (Sayfa parametresi yok sayılırsa aynı
  // kullanıcılar döner → boş değil → eksik sayılır: güvenli taraf.)
  const second = await listPage(2, perPage);
  if (second === "error") return "error";
  if (second.users.length > 0) return null;
  return [...first.users];
}

export function isEarliestUser(users: readonly UserStamp[], userId: string, limit = ELIGIBILITY_USER_LIMIT): boolean {
  // Liste sayfa sınırına ulaştıysa tüm kullanıcılar görülmemiş olabilir: fail-closed.
  if (!userId || users.length === 0 || users.length >= limit) return false;
  const stamped = users.map((user) => ({ id: user.id, time: Date.parse(String(user.created_at ?? "")) }));
  if (stamped.some((user) => !Number.isFinite(user.time))) return false;
  const earliest = Math.min(...stamped.map((user) => user.time));
  const ties = stamped.filter((user) => user.time === earliest);
  return ties.length === 1 && ties[0].id === userId;
}
