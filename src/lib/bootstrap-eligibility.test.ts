import { describe, expect, it } from "vitest";

import { ELIGIBILITY_USER_LIMIT, collectUsersForEligibility, isEarliestUser, type UserPage } from "./bootstrap-eligibility";

describe("isEarliestUser (F6 salt okunur ön koşul)", () => {
  const u = (id: string, created_at: string | null | undefined) => ({ id, created_at });
  it("tek kullanıcı ve o oturum sahibi → true", () => { expect(isEarliestUser([u("a", "2026-01-01T00:00:00Z")], "a")).toBe(true); });
  it("en eski kullanıcı → true; sonradan açılanlar → false (sıra bağımsız)", () => {
    const users = [u("b", "2026-02-01T00:00:00Z"), u("a", "2026-01-01T00:00:00Z"), u("c", "2026-03-01T00:00:00Z")];
    expect(isEarliestUser(users, "a")).toBe(true);
    expect(isEarliestUser(users, "b")).toBe(false);
    expect(isEarliestUser(users, "c")).toBe(false);
  });
  it("kullanıcı listede yoksa / boş liste / boş kimlik → false", () => {
    expect(isEarliestUser([u("a", "2026-01-01T00:00:00Z")], "x")).toBe(false);
    expect(isEarliestUser([], "a")).toBe(false);
    expect(isEarliestUser([u("a", "2026-01-01T00:00:00Z")], "")).toBe(false);
  });
  it("fail-closed: eşit en eski zaman, eksik/bozuk zaman damgası veya sayfa sınırına ulaşan liste → false", () => {
    expect(isEarliestUser([u("a", "2026-01-01T00:00:00Z"), u("b", "2026-01-01T00:00:00Z")], "a")).toBe(false);
    expect(isEarliestUser([u("a", "2026-01-01T00:00:00Z"), u("b", null)], "a")).toBe(false);
    expect(isEarliestUser([u("a", "bozuk"), u("b", "2026-01-01T00:00:00Z")], "b")).toBe(false);
    const many = Array.from({ length: ELIGIBILITY_USER_LIMIT }, (_, i) => u(i === 0 ? "a" : `u${i}`, `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`));
    expect(isEarliestUser(many, "a")).toBe(false);
  });
});

describe("collectUsersForEligibility (sayfalama, fail-closed)", () => {
  const u = (id: string) => ({ id, created_at: "2026-01-01T00:00:00Z" });
  const pages = (list: Array<UserPage | "error">) => {
    const calls: number[] = [];
    return { calls, fn: async (page: number) => { calls.push(page); return list[page - 1] ?? { users: [] }; } };
  };
  it("kismi 1. sayfa + bos 2. sayfa -> kullanicilar doner", async () => {
    const p = pages([{ users: [u("a"), u("b")] }, { users: [] }]);
    expect(await collectUsersForEligibility(p.fn, 1000)).toEqual([u("a"), u("b")]);
    expect(p.calls).toEqual([1, 2]);
  });
  it("tam dolu 1. sayfa -> null (sayfa 2 istenmez)", async () => {
    const p = pages([{ users: [u("a"), u("b")] }]);
    expect(await collectUsersForEligibility(p.fn, 2)).toBeNull();
    expect(p.calls).toEqual([1]);
  });
  it("nextPage veya total eksik listeyi bildirirse -> null", async () => {
    expect(await collectUsersForEligibility(pages([{ users: [u("a")], nextPage: 2 }]).fn, 1000)).toBeNull();
    expect(await collectUsersForEligibility(pages([{ users: [u("a")], total: 3 }]).fn, 1000)).toBeNull();
  });
  it("2. sayfa bos degilse -> null (sunucu perPage degerini kismis olabilir)", async () => {
    expect(await collectUsersForEligibility(pages([{ users: [u("a")] }, { users: [u("b")] }]).fn, 1000)).toBeNull();
  });
  it("herhangi bir sayfada hata -> error", async () => {
    expect(await collectUsersForEligibility(pages(["error"]).fn, 1000)).toBe("error");
    expect(await collectUsersForEligibility(pages([{ users: [u("a")] }, "error"]).fn, 1000)).toBe("error");
  });
  it("nextPage=null ve total=0 (baslik yok) tek basina eksik sayilmaz", async () => {
    expect(await collectUsersForEligibility(pages([{ users: [u("a")], nextPage: null, total: 0 }, { users: [] }]).fn, 1000)).toEqual([u("a")]);
  });
});
