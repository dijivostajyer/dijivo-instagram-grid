/**
 * Büyük (6 MB üstü) Instagram videolarında tekrar kopya önleme — entegrasyon testi.
 *
 * Gerçek kod çalışır: `uploadWorkspaceMediaBlob` → `uploadResumable` → `startResumableUpload`
 * ve gerçek `/api/media/upload-intent` rota işleyicisi. Sahte olan yalnız DIŞ sınırlardır:
 *  - Supabase istemcisi ve tus aktarımı, bellek içi tek bir Storage arka ucuna bağlanır
 *    (RLS: yalnız kendi önek; upsert kapalı: var olan yola yazma 409);
 *  - sunucu oturum doğrulaması Bearer belirtecinden kullanıcıyı çözer.
 * Ağa, Supabase'e veya Apify'a çıkılmaz.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MB = 1024 * 1024;
const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|jpg)$/;

interface TusRecord { objectName: string; contentType: string; size: number; offset: number; owner: string }
type Fault = "network" | "hang" | "gate";

const backend = vi.hoisted(() => ({
  currentUser: "user-1",
  objects: new Map<string, { size: number; mime: string }>(),
  tusUploads: new Map<string, TusRecord>(),
  /** Tarayıcının localStorage'ındaki tus parmak izleri: sayfa yenilemesinden sonra da kalır. */
  urlStorage: new Map<string, string>(),
  counters: { tusCreated: 0, tusBytes: 0, signedWrites: 0, signedTickets: 0, intents: 0, listCalls: 0 },
  /** Sıradaki parça gönderimlerine enjekte edilecek hatalar (FIFO). */
  chunkFaults: [] as Fault[],
  /** "gate" hatası bu söz çözülene kadar parçayı bekletir (testin araya girmesi için, zamanlamadan bağımsız). */
  gate: Promise.resolve() as Promise<void>,
  gateReached: 0,
  listFailures: 0,
  /** Listeleme sonucuna eklenecek ham girdiler (klasör girdisi, boyutsuz satır vb.). */
  listExtras: [] as Array<{ name: string; id: string | null; metadata: { size?: number } | null }>,
  intentOverride: null as null | ((body: Record<string, unknown>) => { status: number; json: unknown }),
  nextUrl: 0,
}));

const httpError = (status: number, body: string) =>
  Object.assign(new Error(`tus: unexpected response (${status})`), { originalResponse: { getStatus: () => status, getBody: () => body } });
const networkError = () => Object.assign(new Error("tus: failed to upload chunk"), { originalResponse: null });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

vi.mock("./supabase-browser", () => ({
  getSupabaseBrowserClient: () => {
    const uid = backend.currentUser;
    const owns = (path: string) => path.startsWith(`${uid}/`);
    return {
      auth: {
        getUser: async () => ({ data: { user: { id: uid } } }),
        getSession: async () => ({ data: { session: { access_token: `token-${uid}` } } }),
      },
      storage: {
        from: () => ({
          createSignedUploadUrl: async (path: string) => {
            backend.counters.signedTickets += 1;
            if (!owns(path)) return { data: null, error: { statusCode: "403", message: "new row violates row-level security policy" } };
            if (backend.objects.has(path)) return { data: null, error: { statusCode: "409", error: "Duplicate", message: "The resource already exists" } };
            return { data: { token: `ticket:${path}`, path }, error: null };
          },
          uploadToSignedUrl: async (path: string, _token: string, blob: Blob, options: { contentType: string }) => {
            if (backend.objects.has(path)) return { data: null, error: { statusCode: "409", error: "Duplicate", message: "The resource already exists" } };
            backend.counters.signedWrites += 1;
            backend.objects.set(path, { size: blob.size, mime: options.contentType });
            return { data: { path }, error: null };
          },
          list: async (prefix: string, options?: { search?: string }) => {
            backend.counters.listCalls += 1;
            if (backend.listFailures > 0) {
              backend.listFailures -= 1;
              return { data: null, error: { message: "list unavailable" } };
            }
            if (!owns(`${prefix}/`)) return { data: [], error: null }; // RLS: başkasının öneki boş görünür
            const data = [...backend.objects.entries()]
              .filter(([path]) => path.startsWith(`${prefix}/`) && !path.slice(prefix.length + 1).includes("/"))
              .map(([path, meta]) => ({ name: path.slice(prefix.length + 1), id: `id:${path}`, metadata: { size: meta.size, mimetype: meta.mime } }))
              .filter((entry) => !options?.search || entry.name.includes(options.search));
            return { data: [...backend.listExtras, ...data], error: null };
          },
        }),
      },
    };
  },
}));

vi.mock("tus-js-client", () => {
  class Upload {
    url: string | null = null;
    private stopped = false;
    constructor(private blob: Blob, private options: Record<string, any>) {}
    async findPreviousUploads() {
      const url = backend.urlStorage.get(await this.options.fingerprint());
      return url ? [{ uploadUrl: url }] : [];
    }
    resumeFromPreviousUpload(previous: { uploadUrl: string }) { this.url = previous.uploadUrl; }
    async abort() { this.stopped = true; }
    start() { void this.run(); }
    private async authorize(): Promise<string> {
      const headers: Record<string, string> = {};
      await this.options.onBeforeRequest({ setHeader: (name: string, value: string) => { headers[name] = value; } });
      return (headers.authorization ?? "").replace(/^Bearer token-/, "");
    }
    /** Hata: gerçek tus gibi önce onShouldRetry'a sorar; `true` ise çağıran yeniden dener. */
    private retryable(error: unknown, attempt: number): boolean {
      if (this.options.onShouldRetry(error, attempt, this.options)) return true;
      this.options.onError(error);
      return false;
    }
    private async run() {
      const fingerprint = await this.options.fingerprint();
      const { objectName, contentType } = this.options.metadata as { objectName: string; contentType: string };
      const uid = await this.authorize();
      let record = this.url ? backend.tusUploads.get(this.url) : undefined;
      if (this.url && !record) { backend.urlStorage.delete(fingerprint); this.url = null; } // HEAD 404: yeni yükleme
      if (!record) {
        if (!objectName.startsWith(`${uid}/`)) return void this.retryable(httpError(403, "new row violates row-level security policy"), 0);
        if (backend.objects.has(objectName) && this.options.headers["x-upsert"] !== "true") {
          return void this.retryable(httpError(409, '{"message":"The resource already exists"}'), 0);
        }
        this.url = `https://storage.test/upload/resumable/${++backend.nextUrl}`;
        record = { objectName, contentType, size: this.blob.size, offset: 0, owner: uid };
        backend.tusUploads.set(this.url, record);
        backend.urlStorage.set(fingerprint, this.url);
        backend.counters.tusCreated += 1;
      }
      let attempt = 0;
      while (record.offset < record.size) {
        await tick(); // başka "sekme" araya girebilsin
        if (this.stopped) return;
        const fault = backend.chunkFaults.shift();
        if (fault === "hang") return; // sekme kapandı: ne başarı ne hata
        if (fault === "gate") {
          backend.gateReached += 1;
          await backend.gate;
          continue;
        }
        if (fault === "network") {
          if (!this.retryable(networkError(), attempt++)) return;
          continue;
        }
        const sent = Math.min(this.options.chunkSize, record.size - record.offset);
        record.offset += sent;
        backend.counters.tusBytes += sent;
        this.options.onProgress(record.offset, record.size);
      }
      backend.tusUploads.delete(this.url!);
      if (backend.objects.has(record.objectName)) {
        // Başka bir yükleme aynı yolu bu arada tamamladı (upsert kapalı).
        return void this.retryable(httpError(409, '{"message":"The resource already exists"}'), 0);
      }
      backend.objects.set(record.objectName, { size: record.size, mime: record.contentType });
      if (this.options.removeFingerprintOnSuccess) backend.urlStorage.delete(fingerprint);
      this.options.onSuccess();
    }
  }
  return { Upload };
});

vi.mock("@/lib/server-auth", () => ({
  authenticateRequest: async (request: Request) => {
    const match = /^Bearer token-(.+)$/.exec(request.headers.get("authorization") ?? "");
    return match ? { ok: true, userId: match[1] } : { ok: false, status: 401, error: "Oturum gerekli." };
  },
}));

/** Yeni bir "sekme": modül içi bellek (uçuştaki yüklemeler, yol belleği, yükleme durumu) sıfırdan başlar. */
async function openTab() {
  vi.resetModules();
  const [store, state, importMedia] = await Promise.all([
    import("./workspace-media-store"),
    import("./media-upload-state"),
    import("./instagram/import-media"),
  ]);
  return { store, state, importMedia };
}

const MP4_HEAD = [0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32];
const video = (bytes: number) => {
  const data = new Uint8Array(bytes);
  data.set(MP4_HEAD);
  return new Blob([data], { type: "video/mp4" });
};
const ID_A = `ig-${"a".repeat(32)}`;
const ID_B = `ig-${"b".repeat(32)}`;
const PURPOSE = "brand-1/video";
const pathOf = (ref: string) => ref.replace("storage:workspace-media/", "");
const objectPaths = () => [...backend.objects.keys()].sort();

beforeEach(() => {
  backend.currentUser = "user-1";
  backend.objects.clear();
  backend.tusUploads.clear();
  backend.urlStorage.clear();
  Object.assign(backend.counters, { tusCreated: 0, tusBytes: 0, signedWrites: 0, signedTickets: 0, intents: 0, listCalls: 0 });
  backend.chunkFaults = [];
  backend.listFailures = 0;
  backend.gate = Promise.resolve();
  backend.gateReached = 0;
  backend.listExtras = [];
  backend.intentOverride = null;
  backend.nextUrl = 0;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://storage.test");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-test-key");
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.endsWith("/api/media/upload-intent")) throw new Error(`beklenmeyen ağ isteği: ${url}`);
    backend.counters.intents += 1;
    if (backend.intentOverride) {
      const forged = backend.intentOverride(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(forged.json), { status: forged.status });
    }
    const { POST } = await import("@/app/api/media/upload-intent/route"); // gerçek rota işleyicisi
    return POST(new Request("http://localhost/api/media/upload-intent", { method: "POST", headers: init?.headers, body: init?.body as string }));
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("6 MB sınırı: hangi yükleme yolu, hangi nesne adı", () => {
  it("6 MB altı video: imzalı URL yolu, sabit ad; tekrar yüklemede yeni yazma yok", async () => {
    const { store } = await openTab();
    const first = await store.uploadWorkspaceMediaBlob(video(2 * MB), "video/mp4", PURPOSE, ID_A);
    expect(first).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters).toMatchObject({ signedWrites: 1, tusCreated: 0, intents: 0 });
    const again = await store.uploadWorkspaceMediaBlob(video(2 * MB), "video/mp4", PURPOSE, ID_A);
    expect(again).toBe(first);
    expect(backend.counters).toMatchObject({ signedWrites: 1, tusCreated: 0 }); // 409 → mevcut nesne
    expect(objectPaths()).toEqual([pathOf(first)]);
  });

  it("tam 6 MB video: hâlâ imzalı URL yolu (eşik 'büyüktür'), sabit ad", async () => {
    const { store } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(6 * MB), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters).toMatchObject({ signedWrites: 1, tusCreated: 0, intents: 0 });
  });

  it("6 MB + 1 bayt video: parça parça yükleme, AMA aynı sabit ad şeması", async () => {
    const { store, state } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(6 * MB + 1), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters).toMatchObject({ signedWrites: 0, tusCreated: 1, intents: 1, tusBytes: 6 * MB + 1 });
    expect(backend.objects.get(pathOf(ref))).toEqual({ size: 6 * MB + 1, mime: "video/mp4" });
    expect(state.getMediaUploadSnapshot()).toEqual([]); // ilerleme çubuğu temizlendi
  });
});

describe("Büyük videoda tekrar kopya önleme", () => {
  it("aynı video tekrar yüklenince yeni upload başlamaz; nesne sayısı 1 kalır", async () => {
    const { store, state } = await openTab();
    const first = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    const snapshot = { ...backend.counters };
    const second = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(second).toBe(first);
    expect(backend.counters).toMatchObject({ tusCreated: snapshot.tusCreated, tusBytes: snapshot.tusBytes, intents: snapshot.intents });
    expect(objectPaths()).toEqual([pathOf(first)]);
    expect(state.getMediaUploadSnapshot()).toEqual([]); // var olan dosya için yükleme göstergesi açılmaz
  });

  it("yeni oturumda (sayfa yenilendikten sonra) da var olan nesne kullanılır", async () => {
    const first = await (await openTab()).store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    const second = await (await openTab()).store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(second).toBe(first);
    expect(backend.counters).toMatchObject({ tusCreated: 1, intents: 1, tusBytes: 8 * MB });
  });

  it("URL imza parametreleri değişse de aynı Storage yolu üretilir (gerçek copyInstagramMedia + gerçek yükleme)", async () => {
    const { store, importMedia } = await openTab();
    const body = video(7 * MB);
    const fetchImpl = (async () => new Response(body, { headers: { "content-type": "video/mp4", "content-length": String(body.size) } })) as typeof fetch;
    const expiry = Math.floor((Date.now() + 86_400_000) / 1000).toString(16);
    const url = (signature: string, host: string) => `https://${host}.cdninstagram.com/o1/v/t16/f2/m86/AQreel.mp4?efg=x&oh=${signature}&oe=${expiry}`;
    const deps = { fetchImpl, upload: store.uploadWorkspaceMediaBlob, maxVideoBytes: 50 * MB };
    const first = await importMedia.copyInstagramMedia(url("sig-one", "scontent-ist1-1"), PURPOSE, deps);
    const second = await importMedia.copyInstagramMedia(url("sig-two", "scontent-fra3-2"), PURPOSE, deps);
    expect(first).toMatch(new RegExp(`^storage:workspace-media/user-1/${PURPOSE}/ig-[0-9a-f]{32}\\.mp4$`));
    expect(second).toBe(first);
    expect(first).not.toMatch(/sig-|oh=|oe=/);
    expect(backend.counters).toMatchObject({ tusCreated: 1, tusBytes: 7 * MB });
    expect(objectPaths()).toEqual([pathOf(first)]);
    // Farklı medya (farklı kaynak yolu) farklı nesnedir.
    const other = await importMedia.copyInstagramMedia(url("sig-one", "scontent-ist1-1").replace("AQreel", "AQother"), PURPOSE, deps);
    expect(other).not.toBe(first);
    expect(backend.objects.size).toBe(2);
  });

  it("varlık kontrolü yapılamazsa yükleme denenir; Storage 409 verirse yeniden denenmez ve mevcut nesne kullanılır", async () => {
    backend.objects.set(`user-1/${PURPOSE}/${ID_A}.mp4`, { size: 8 * MB, mime: "video/mp4" });
    backend.listFailures = 1; // ilk listeleme hata verir → "bilinmiyor"
    const { store, state } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters).toMatchObject({ tusCreated: 0, tusBytes: 0 }); // 409: tek bayt gitmedi
    expect(backend.objects.size).toBe(1);
    expect(state.getMediaUploadSnapshot()).toEqual([]); // hata durumu ekranda kalmaz
  });
});

describe("Varlık kontrolünün sınırları", () => {
  it("listeleme sürekli bozuksa bile Storage'ın 409 yanıtı mevcut nesne olarak kabul edilir (hata döngüsü yok)", async () => {
    backend.objects.set(`user-1/${PURPOSE}/${ID_A}.mp4`, { size: 8 * MB, mime: "video/mp4" });
    backend.listFailures = 99;
    const { store, state } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters.tusCreated).toBe(0);
    expect(backend.objects.size).toBe(1);
    expect(state.getMediaUploadSnapshot()).toEqual([]);
  });

  it("aynı adlı klasör girdisi, boyutsuz veya metaverisiz satır 'var' sayılmaz; yükleme yapılır", async () => {
    const name = `${ID_A}.mp4`;
    backend.listExtras = [
      { name, id: null, metadata: null }, // klasör girdisi
      { name, id: "row-1", metadata: null },
      { name, id: "row-2", metadata: { size: 0 } },
      { name: `x${name}`, id: "row-3", metadata: { size: 5 } }, // arama alt dize eşleşmesi, ad farklı
    ];
    const { store } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, ID_A);
    expect(backend.counters).toMatchObject({ tusCreated: 1, tusBytes: 7 * MB });
    expect(objectPaths()).toEqual([pathOf(ref)]);
  });

  it("başka sekme nesneyi tamamladıysa bu sekmede kalan hata kartı temizlenir", async () => {
    const { store, state } = await openTab();
    backend.chunkFaults = Array<Fault>(8).fill("network");
    await expect(store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A)).rejects.toThrow();
    expect(state.getMediaUploadSnapshot()).toMatchObject([{ phase: "error" }]);
    backend.chunkFaults = [];
    backend.tusUploads.clear();
    backend.urlStorage.clear();
    backend.objects.set(`user-1/${PURPOSE}/${ID_A}.mp4`, { size: 8 * MB, mime: "video/mp4" }); // başka sekme bitirdi
    await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(state.getMediaUploadSnapshot()).toEqual([]);
  });
});

describe("Kullanıcı iptali (sabit yol)", () => {
  it("iptal edilen yükleme nesne oluşturmaz ve iptal hatası verir; 'Tekrar dene' sonrası aynı yola yüklenir", async () => {
    const { store, state } = await openTab();
    const key = `${PURPOSE}/${ID_A}`;
    let openGate = () => {};
    backend.gate = new Promise<void>((resolve) => { openGate = resolve; });
    backend.chunkFaults = [undefined as unknown as Fault, "gate"]; // 1. parça gider, 2. parçadan önce bekler
    const pending = store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A);
    const settled = pending.then(() => "ok", (error: Error) => error.name);
    await vi.waitFor(() => expect(backend.gateReached).toBe(1));
    expect(backend.counters.tusBytes).toBe(6 * MB);
    state.cancelMediaUpload(key); // yükleme sürerken iptal
    expect(await settled).toBe("MediaUploadCancelledError");
    openGate();
    await tick();
    await tick();
    expect(backend.counters.tusBytes).toBe(6 * MB); // iptalden sonra bayt gitmedi
    expect(backend.objects.size).toBe(0);
    backend.tusUploads.clear(); // gerçek tus iptalde sunucudaki yarım yüklemeyi sonlandırır (abort(true))
    backend.urlStorage.clear();
    // İptal kalıcıdır: kullanıcı yeniden istemeden otomatik kayıt yüklemeyi tekrar başlatmaz.
    await expect(store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A)).rejects.toMatchObject({ name: "MediaUploadCancelledError" });
    state.retryMediaUpload(key);
    const ref = await store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A);
    expect(objectPaths()).toEqual([`user-1/${PURPOSE}/${ID_A}.mp4`]);
    expect(pathOf(ref)).toBe(objectPaths()[0]);
  });
});

describe("Eş zamanlı istekler", () => {
  it("aynı sekmede aynı video için iki istek tek yüklemeyi paylaşır", async () => {
    const { store } = await openTab();
    const [one, two] = await Promise.all([
      store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A),
      store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A),
    ]);
    expect(one).toBe(two);
    expect(backend.counters).toMatchObject({ tusCreated: 1, intents: 1, tusBytes: 8 * MB });
    expect(objectPaths()).toEqual([pathOf(one)]);
    // Uçuş kaydı temizlendi: sonraki çağrı takılı bir söze bağlanmaz, var olan nesneyi bulur.
    expect(await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A)).toBe(one);
    expect(backend.counters.tusCreated).toBe(1);
  });

  it("iki ayrı sekme aynı anda yüklerse tek nesne oluşur; kaybeden 409'u mevcut nesneye çevirir", async () => {
    const tabA = await openTab();
    const tabB = await openTab();
    const [one, two] = await Promise.all([
      tabA.store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A),
      tabB.store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A),
    ]);
    expect(one).toBe(two);
    expect(backend.counters.tusCreated).toBe(2); // ikisi de başladı (yarış gerçekten oluştu)
    expect(objectPaths()).toEqual([`user-1/${PURPOSE}/${ID_A}.mp4`]);
    expect(tabA.state.getMediaUploadSnapshot()).toEqual([]);
    expect(tabB.state.getMediaUploadSnapshot()).toEqual([]);
  });

  it("farklı videolar birbirini beklemez ve ayrı nesnelere gider", async () => {
    const { store } = await openTab();
    const [one, two] = await Promise.all([
      store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, ID_A),
      store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, ID_B),
    ]);
    expect(one).not.toBe(two);
    expect(backend.counters.tusCreated).toBe(2);
    expect(backend.objects.size).toBe(2);
  });
});

describe("Yarım kalan yükleme ve sayfa yenileme", () => {
  it("yenilemeden sonra AYNI yola kaldığı yerden devam eder; dönen referans gerçek nesneyi gösterir", async () => {
    const first = await openTab();
    backend.chunkFaults = [undefined as unknown as Fault, "hang"]; // 1. parça gider, 2. parçada sekme kapanır
    void first.store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A).catch(() => undefined);
    await vi.waitFor(() => expect(backend.counters.tusBytes).toBe(6 * MB));
    await tick();
    await tick();
    expect(backend.objects.size).toBe(0);
    expect(backend.urlStorage.size).toBe(1); // parmak izi "localStorage"da kaldı

    const reloaded = await openTab();
    const ref = await reloaded.store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters.tusCreated).toBe(1); // yeni yükleme oluşturulmadı
    expect(backend.counters.tusBytes).toBe(13 * MB); // yalnız kalan 7 MB gönderildi
    expect(objectPaths()).toEqual([pathOf(ref)]); // referans = gerçekten yazılan nesne
    expect(backend.urlStorage.size).toBe(0);
  });

  it("eski sürümden kalan (rastgele yola ait) yarım yükleme kaydına devam EDİLMEZ", async () => {
    // Düzeltmeden önceki parmak izi biçimi: kullanıcı|kaynak anahtarı|boyut → rastgele adlı nesne.
    const size = 13 * MB;
    const legacyUrl = "https://storage.test/upload/resumable/legacy";
    backend.tusUploads.set(legacyUrl, { objectName: `user-1/${PURPOSE}/11111111-2222-3333-4444-555555555555.mp4`, contentType: "video/mp4", size, offset: 6 * MB, owner: "user-1" });
    backend.urlStorage.set(`dijivo-tus:user-1|${PURPOSE}/${ID_A}|${size}`, legacyUrl);
    const { store } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(size), "video/mp4", PURPOSE, ID_A);
    expect(objectPaths()).toEqual([`user-1/${PURPOSE}/${ID_A}.mp4`]);
    expect(pathOf(ref)).toBe(objectPaths()[0]); // kırık referans yok
    expect(backend.tusUploads.get(legacyUrl)?.offset).toBe(6 * MB); // eski kayda dokunulmadı
  });
});

describe("Geçici hata ve yeniden deneme", () => {
  it("parça gönderiminde ağ kesintisi otomatik yeniden denenir ve yükleme tamamlanır", async () => {
    const { store } = await openTab();
    backend.chunkFaults = ["network", "network"];
    const ref = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(backend.counters).toMatchObject({ tusCreated: 1, tusBytes: 8 * MB });
    expect(objectPaths()).toEqual([pathOf(ref)]);
  });

  it("denemeler tükenirse hata verir, nesne oluşmaz; sonraki çağrı aynı yola kaldığı yerden devam eder", async () => {
    const { store, state } = await openTab();
    backend.chunkFaults = [undefined as unknown as Fault, ...Array<Fault>(7).fill("network")]; // 1. parça gider, sonrası hep kesinti
    await expect(store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A)).rejects.toThrow(/Bağlantı kesildi/);
    expect(backend.objects.size).toBe(0);
    expect(state.getMediaUploadSnapshot()).toMatchObject([{ phase: "error" }]);
    backend.chunkFaults = [];
    const ref = await store.uploadWorkspaceMediaBlob(video(13 * MB), "video/mp4", PURPOSE, ID_A);
    expect(ref).toBe(`storage:workspace-media/user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.counters).toMatchObject({ tusCreated: 1, tusBytes: 13 * MB, intents: 2 });
    expect(objectPaths()).toEqual([pathOf(ref)]);
    expect(state.getMediaUploadSnapshot()).toEqual([]);
  });

  it("copyInstagramMedia üzerinden: yükleme hatası geçici 'upload' hatasıdır, sonraki deneme başarılı olur", async () => {
    const { store, importMedia } = await openTab();
    const body = video(7 * MB);
    const fetchImpl = (async () => new Response(body, { headers: { "content-type": "video/mp4" } })) as typeof fetch;
    const expiry = Math.floor((Date.now() + 86_400_000) / 1000).toString(16);
    const url = `https://scontent-ist1-1.cdninstagram.com/o1/v/t16/reel.mp4?oh=s&oe=${expiry}`;
    const deps = { fetchImpl, upload: store.uploadWorkspaceMediaBlob, maxVideoBytes: 50 * MB };
    backend.intentOverride = () => ({ status: 429, json: { error: "Çok fazla yükleme isteği. Biraz bekleyin." } });
    const failure = await importMedia.copyInstagramMedia(url, PURPOSE, deps).catch((error) => error);
    expect(failure).toBeInstanceOf(importMedia.InstagramMediaCopyError);
    expect(failure).toMatchObject({ reason: "upload", permanent: false });
    backend.intentOverride = null;
    const ref = await importMedia.copyInstagramMedia(url, PURPOSE, deps);
    expect(objectPaths()).toEqual([pathOf(ref)]);
  });
});

describe("Yetki ve yol güvenliği", () => {
  it("başka kullanıcı aynı medyayı yüklerse KENDİ önekine yazar; ilk kullanıcının nesnesine erişmez", async () => {
    const { store } = await openTab();
    const mine = await store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    backend.currentUser = "user-2";
    const theirs = await (await openTab()).store.uploadWorkspaceMediaBlob(video(8 * MB), "video/mp4", PURPOSE, ID_A);
    expect(theirs).toBe(`storage:workspace-media/user-2/${PURPOSE}/${ID_A}.mp4`);
    expect(theirs).not.toBe(mine);
    expect(backend.counters.tusCreated).toBe(2); // user-1'in nesnesi "var" sayılmadı
    expect(objectPaths()).toEqual([pathOf(mine), pathOf(theirs)]);
  });

  it("aynı medya başka markada ayrı nesnedir (marka silme yalnız kendi önekini temizler)", async () => {
    const { store } = await openTab();
    const one = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", "brand-1/video", ID_A);
    const two = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", "brand-2/video", ID_A);
    expect(pathOf(one)).toBe(`user-1/brand-1/video/${ID_A}.mp4`);
    expect(pathOf(two)).toBe(`user-1/brand-2/video/${ID_A}.mp4`);
    expect(backend.objects.size).toBe(2);
  });

  it("sunucu beklenenden farklı bir yol dönerse (başka kullanıcı, başka marka, rastgele ad) yükleme başlamaz", async () => {
    const { store } = await openTab();
    for (const path of [
      `victim/${PURPOSE}/${ID_A}.mp4`,
      `user-1/brand-9/video/${ID_A}.mp4`,
      `user-1/${PURPOSE}/11111111-2222-3333-4444-555555555555.mp4`,
      `user-1/${PURPOSE}/../${ID_A}.mp4`,
    ]) {
      backend.intentOverride = () => ({ status: 200, json: { path, contentType: "video/mp4" } });
      // Kullanıcıya giden metin mevcut hata çevirisinden geçer (genel mesaj); önemli olan yüklemenin BAŞLAMAMASI.
      await expect(store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, ID_A), path).rejects.toThrow();
    }
    expect(backend.counters.intents).toBe(4);
    expect(backend.counters.tusCreated).toBe(0);
    expect(backend.objects.size).toBe(0);
  });

  it("geçersiz kimlik veya amaç ağa çıkmadan reddedilir (yol enjeksiyonu)", async () => {
    const { store } = await openTab();
    const badIds = [
      "ig-" + "a".repeat(31), "ig-" + "a".repeat(33), "ig-" + "A".repeat(32), "ig-" + "g".repeat(32),
      "../" + ID_A, ID_A + "/x", ID_A + ".mp4", "x" + ID_A, ID_A + "\n", "ig-" + "a".repeat(30) + "..", "a".repeat(35),
    ];
    for (const id of badIds) {
      await expect(store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, id), JSON.stringify(id)).rejects.toThrow(/Geçersiz medya kimliği/);
    }
    for (const purpose of ["../brand-1/video", "brand-1/../../victim/video", "/brand-1/video", "brand-1//video", "brand-1/video?x=1", "brand 1/video"]) {
      await expect(store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", purpose, ID_A), purpose).rejects.toThrow(/Geçersiz medya kimliği/);
    }
    expect(backend.counters).toMatchObject({ intents: 0, tusCreated: 0, listCalls: 0, signedTickets: 0 });
    expect(backend.objects.size).toBe(0);
  });

  it("oturumu olmayan istek sunucuda 401 alır; yükleme başlamaz", async () => {
    const { store } = await openTab();
    backend.currentUser = ""; // belirteç "token-" → sunucu kullanıcıyı çözemez
    await expect(store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE, ID_A)).rejects.toThrow();
    expect(backend.counters.tusCreated).toBe(0);
    expect(backend.objects.size).toBe(0);
  });
});

describe("Mevcut davranış korunur", () => {
  it("küçük görsel: sabit kimlikle imzalı URL yolu ve 409'da mevcut nesne", async () => {
    const { store } = await openTab();
    const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], { type: "image/jpeg" });
    const first = await store.uploadWorkspaceMediaBlob(jpeg, "image/jpeg", "brand-1/post", ID_A);
    expect(first).toBe(`storage:workspace-media/user-1/brand-1/post/${ID_A}.jpg`);
    expect(await store.uploadWorkspaceMediaBlob(jpeg, "image/jpeg", "brand-1/post", ID_A)).toBe(first);
    expect(backend.counters).toMatchObject({ signedWrites: 1, tusCreated: 0, intents: 0, listCalls: 0 });
  });

  it("kimliksiz yüklemeler (kullanıcının kendi dosyaları) rastgele ada gider: küçük ve büyük", async () => {
    const { store } = await openTab();
    const small = await store.uploadWorkspaceMediaBlob(video(1 * MB), "video/mp4", PURPOSE);
    const large = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE);
    const largeAgain = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/mp4", PURPOSE);
    for (const ref of [small, large, largeAgain]) expect(pathOf(ref).split("/").pop()).toMatch(UUID_FILE);
    expect(new Set([small, large, largeAgain]).size).toBe(3); // kullanıcı dosyalarında tekilleştirme yok (değişmedi)
    expect(backend.counters).toMatchObject({ signedWrites: 1, tusCreated: 2, listCalls: 0 });
  });

  it("baytlardan yükleme (paylaşım hazırlığı) rastgele adla çalışmaya devam eder", async () => {
    const { store } = await openTab();
    const ref = await store.uploadWorkspaceMediaBytes(new Uint8Array(7 * MB), "video/mp4", "share");
    expect(ref).toMatch(/^storage:workspace-media\/user-1\/share\/[0-9a-f-]{36}\.mp4$/);
    expect(backend.counters.tusCreated).toBe(1);
  });

  it("MOV içerik mp4 olarak sabit yola yazılır", async () => {
    const { store } = await openTab();
    const ref = await store.uploadWorkspaceMediaBlob(video(7 * MB), "video/quicktime", PURPOSE, ID_A);
    expect(pathOf(ref)).toBe(`user-1/${PURPOSE}/${ID_A}.mp4`);
    expect(backend.objects.get(pathOf(ref))?.mime).toBe("video/mp4");
  });
});
