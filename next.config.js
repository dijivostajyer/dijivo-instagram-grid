const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

module.exports = {
  basePath,
  async headers() {
    return [
      {
        // Paylaşım bağlantısı (/share/<token>) yetki taşır: token, Referer üzerinden üçüncü taraf
        // kaynaklara/dış bağlantılara sızmasın. Yalnız bu yol etkilenir; global başlıklar değişmez.
        // (basePath, Next.js tarafından otomatik uygulanır.)
        source: "/share/:path*",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
    ];
  },
};
