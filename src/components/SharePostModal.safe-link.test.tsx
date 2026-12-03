// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import SharePostModal from "./SharePostModal";

/**
 * B9-C: herkese açık paylaşım modalındaki "dış bağlantı" yalnız http(s) olmalı. Saldırgan kontrollü `externalUrl`
 * (paylaşım anlık görüntüsünden gelir) veya `videoUrl` ile `javascript:` bağlantısı ÇİZİLMEMELİ.
 */
const brand = { name: "Marka", username: "marka", profileImageUrl: undefined };
// Dış bağlantı yalnız "oynatılamayan reel" yedeğinde çizilir (postType "reel" ve oynatılabilir video yok).
const basePost = { id: "p1", source: "mevcut", imageUrl: "https://example.com/a.jpg", alt: "a", aspectRatio: "9:16", postType: "reel" };
const links = () => [...document.querySelectorAll("a")].map((a) => a.getAttribute("href"));

afterEach(() => cleanup());

describe("SharePostModal: dış bağlantı güvenliği", () => {
  it("geçerli https externalUrl bağlantı olarak çizilir (rel=noreferrer, target=_blank)", () => {
    render(<SharePostModal post={{ ...basePost, externalUrl: "https://www.instagram.com/p/abc/" } as never} brand={brand} onClose={() => undefined} />);
    expect(links()).toContain("https://www.instagram.com/p/abc/");
    const anchor = document.querySelector('a[href="https://www.instagram.com/p/abc/"]')!;
    expect(anchor.getAttribute("rel")).toContain("noreferrer");
  });

  it("javascript:/data: externalUrl ASLA <a href> olmaz", () => {
    for (const bad of ["javascript:alert(document.domain)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>"]) {
      cleanup();
      render(<SharePostModal post={{ ...basePost, externalUrl: bad } as never} brand={brand} onClose={() => undefined} />);
      expect(links().some((h) => h && /^\s*(javascript|data|vbscript):/i.test(h)), bad).toBe(false);
    }
  });

  it("videoUrl 'javascript://instagram.com/p/…' (ana makine adı eşleşir) bağlantıya DÖNÜŞMEZ", () => {
    render(<SharePostModal post={{ ...basePost, mediaType: "video", videoUrl: "javascript://instagram.com/p/%0Aalert(1)" } as never} brand={brand} onClose={() => undefined} />);
    expect(links().some((h) => h && /^\s*javascript:/i.test(h))).toBe(false);
  });
});
