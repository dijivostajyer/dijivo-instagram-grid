import { describe, expect, it } from "vitest";

import { computeGrid } from "./grid";
import { prepareShareInput } from "./share-client";
import { SHARE_IMAGE_CONCURRENCY, SHARE_VIDEO_CONCURRENCY, SupabaseShareStore, type SnapshotRow, type SupabaseShareDriver } from "./supabase-share-store";
import type { Brand, ExistingPost } from "./types";

/**
 * Paylaşım oluşturma performansı: workspace-media'dan indirme + share-images'e yükleme artık sınırlı eşzamanlılıkla paralel.
 * Değişmezler: yükleme/carousel sırası, tek-fotoğraf davranışı, bayt-özdeş görselin tek yüklenmesi, hata temizliği.
 */
const BRAND: Brand = { id: "b1", name: "Dijivo", username: "dijivo" };
const OWNER = "123e4567-e89b-42d3-a456-426614174000";
const PNG = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, 1]);
const MP4 = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Metrics = { downloads: number; uploads: string[]; mediaUploads: string[]; maxInflight: number; maxVideoInflight: number };

function latencyDriver(options: { downloadMs: number; uploadMs: number; jitter?: (index: number) => number }): SupabaseShareDriver & { rows: Map<string, SnapshotRow>; removed: string[]; metrics: Metrics } {
  const rows = new Map<string, SnapshotRow>();
  const removed: string[] = [];
  const metrics: Metrics = { downloads: 0, uploads: [], mediaUploads: [], maxInflight: 0, maxVideoInflight: 0 };
  let inflight = 0;
  let videoInflight = 0;
  const track = async (fn: () => Promise<void>, video = false) => {
    inflight += 1; metrics.maxInflight = Math.max(metrics.maxInflight, inflight);
    if (video) { videoInflight += 1; metrics.maxVideoInflight = Math.max(metrics.maxVideoInflight, videoInflight); }
    try { await fn(); } finally { inflight -= 1; if (video) videoInflight -= 1; }
  };
  return {
    rows, removed, metrics,
    async downloadWorkspaceMedia(path) {
      metrics.downloads += 1;
      const index = Number(/-(\d+)\.(png|mp4)$/.exec(path)![1]);
      let bytes: Uint8Array = PNG(index);
      await track(async () => { await sleep(options.downloadMs + (options.jitter?.(index) ?? 0)); }, path.endsWith(".mp4"));
      if (path.endsWith(".mp4")) bytes = MP4;
      return bytes;
    },
    async upload(path) { await track(() => sleep(options.uploadMs)); metrics.uploads.push(path); },
    async uploadMedia(path) { await track(() => sleep(options.uploadMs), true); metrics.mediaUploads.push(path); },
    async remove(paths) { removed.push(...paths); },
    async removeMedia() {},
    async insert(row) { rows.set(row.token, row); },
    async find(token) { return rows.get(token) ?? null; },
    async sign(path) { return `https://signed.test/${path}`; },
    async signMedia(path) { return `https://signed-media.test/${path}`; },
    async revoke() {},
  };
}

const ref = (n: number, ext = "png") => `storage:workspace-media/${OWNER}/p-${n}.${ext}`;

async function inputFor(posts: ExistingPost[]) {
  return prepareShareInput(BRAND, computeGrid(posts, []), { reader: async () => null });
}
const post = (id: string, urls: string[], extra: Partial<ExistingPost> = {}): ExistingPost => ({
  id, source: "mevcut", imageUrl: urls[0], alt: id, recencyIndex: Number(id.slice(1)), pinned: false,
  postType: urls.length === 1 ? "post" : "carousel", extraImageUrls: urls.length > 1 ? urls.slice(1) : undefined, ...extra,
});
const indexOf = (url: string) => parseInt(/\/([0-9a-z]+)-[^/]+$/.exec(url)![1], 36);

describe("paylaşım oluşturma: sınırlı eşzamanlı yükleme", () => {
  it("13 görsel: seriye göre belirgin hızlı, eşzamanlılık sınırı aşılmaz", async () => {
    const downloadMs = 20, uploadMs = 20;
    const driver = latencyDriver({ downloadMs, uploadMs });
    let n = 0;
    const posts = [post("c0", [ref(n++)]), post("c1", Array.from({ length: 10 }, () => ref(n++))), post("c2", [ref(n++), ref(n++)])];
    const store = new SupabaseShareStore(driver, 30, () => "11111111-1111-4111-8111-111111111111");
    const started = performance.now();
    await store.create(await inputFor(posts), { ownerId: OWNER });
    const elapsed = performance.now() - started;
    const serialEstimate = 13 * (downloadMs + uploadMs); // 520 ms
    expect(driver.metrics.downloads).toBe(13);
    expect(driver.metrics.uploads).toHaveLength(13);
    expect(driver.metrics.maxInflight).toBeGreaterThan(1);
    expect(driver.metrics.maxInflight).toBeLessThanOrEqual(SHARE_IMAGE_CONCURRENCY);
    expect(elapsed).toBeLessThan(serialEstimate * 0.7);
  });

  it("tamamlanma sırası karışsa da yol indeksleri carousel sırasını izler; okuma aynı sırada", async () => {
    // Sondaki görseller önce biter (ters gecikme).
    const driver = latencyDriver({ downloadMs: 5, uploadMs: 5, jitter: (index) => (12 - index) * 6 });
    let n = 0;
    const posts = [post("c0", [ref(n++)]), post("c1", Array.from({ length: 10 }, () => ref(n++)))];
    const store = new SupabaseShareStore(driver, 30, () => "22222222-2222-4222-8222-222222222222");
    const created = await store.create(await inputFor(posts), { ownerId: OWNER });
    const ten = created.cells.find((cell) => cell.id === "c1")!;
    const indices = [ten.imageUrl, ...ten.extraImageUrls!].map(indexOf);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));
    expect(new Set(indices).size).toBe(10);
    const read = await store.get(created.token);
    const readTen = read!.cells.find((cell) => cell.id === "c1")!;
    expect([readTen.imageUrl, ...readTen.extraImageUrls!]).toEqual([ten.imageUrl, ...ten.extraImageUrls!].map((url) => `https://signed.test/${url.slice("storage:".length)}`));
    // Her indirilen görselin baytı kendi yoluna gitti (sıra karışmadı): görsel n → n. indirme çağrısı değil, kaynak p-n.
    expect(driver.metrics.uploads).toHaveLength(11);
  });

  it("tek fotoğraflı gönderi: tek indirme, tek yükleme, ek alan yok", async () => {
    const driver = latencyDriver({ downloadMs: 1, uploadMs: 1 });
    const store = new SupabaseShareStore(driver, 30, () => "33333333-3333-4333-8333-333333333333");
    const created = await store.create(await inputFor([post("c0", [ref(1)])]), { ownerId: OWNER });
    expect(driver.metrics.downloads).toBe(1);
    expect(driver.metrics.uploads).toHaveLength(1);
    expect(created.cells[0].extraImageUrls).toBeUndefined();
    expect(created.cells[0].imageUrl).toMatch(/^storage:shares\/[0-9a-f-]+\/0-[a-z0-9]+\.png$/);
  });

  it("aynı görsel bir hücrede iki alanda geçerse tek kez indirilir ve yüklenir (uçuştaki yinelenen iş yok)", async () => {
    const driver = latencyDriver({ downloadMs: 5, uploadMs: 5 });
    const store = new SupabaseShareStore(driver, 30, () => "44444444-4444-4444-8444-444444444444");
    const reel = post("c0", [ref(1, "mp4")], { postType: "reel", mediaType: "video", videoUrl: ref(1, "mp4"), coverImageUrl: ref(2), imageUrl: ref(2) });
    await store.create(await inputFor([reel]), { ownerId: OWNER });
    expect(driver.metrics.uploads).toHaveLength(1); // kapak = grid görseli → tek yükleme
    expect(driver.metrics.mediaUploads).toHaveLength(1);
  });

  it("videolar en çok SHARE_VIDEO_CONCURRENCY eşzamanlı işlenir", async () => {
    const driver = latencyDriver({ downloadMs: 8, uploadMs: 8 });
    const store = new SupabaseShareStore(driver, 30, () => "55555555-5555-4555-8555-555555555555");
    const reels = Array.from({ length: 6 }, (_, i) => post(`c${i}`, [ref(100 + i, "mp4")], { postType: "reel", mediaType: "video", videoUrl: ref(100 + i, "mp4"), coverImageUrl: ref(i), imageUrl: ref(i) }));
    await store.create(await inputFor(reels), { ownerId: OWNER });
    expect(driver.metrics.mediaUploads).toHaveLength(6);
    expect(driver.metrics.maxVideoInflight).toBeLessThanOrEqual(SHARE_VIDEO_CONCURRENCY);
  });

  it("hatada: uçuştaki tüm yüklemeler bittikten sonra temizlenir, yetim kalmaz, kök hata korunur", async () => {
    const driver = latencyDriver({ downloadMs: 3, uploadMs: 10 });
    const originalUpload = driver.upload.bind(driver);
    let calls = 0;
    driver.upload = async (path, body, mime) => {
      calls += 1;
      if (calls === 3) { await sleep(2); throw new Error("upload failed"); }
      await originalUpload(path, body, mime);
    };
    let n = 0;
    const posts = [post("c1", Array.from({ length: 10 }, () => ref(n++)))];
    const store = new SupabaseShareStore(driver, 30, () => "66666666-6666-4666-8666-666666666666");
    await expect(store.create(await inputFor(posts), { ownerId: OWNER })).rejects.toThrow("upload failed");
    // Temizlik, uçuştakiler bittikten SONRA: başarılı her yükleme silindi, snapshot yazılmadı.
    expect([...driver.removed].sort()).toEqual([...driver.metrics.uploads].sort());
    expect(driver.rows.size).toBe(0);
  });
});
