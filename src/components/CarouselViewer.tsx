"use client";

import { useEffect, useState } from "react";

import { stepGalleryIndex } from "@/lib/carousel";

/**
 * Carousel görüntüleyici: sol/sağ ok, "n / toplam" sayacı ve aktif nokta.
 * Tek fotoğrafta ok ve gösterge çizilmez (düz görsel). İlk fotoğrafta geri,
 * son fotoğrafta ileri oku devre dışıdır (sarmalama yok).
 */
export default function CarouselViewer({
  images,
  alt,
  imgClassName = "block h-auto max-h-[80vh] w-full object-contain",
}: {
  images: string[];
  alt: string;
  imgClassName?: string;
}) {
  const [index, setIndex] = useState(0);
  const count = images.length;

  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(count - 1, 0)));
  }, [count]);

  const safeIndex = Math.min(index, Math.max(count - 1, 0));
  const multiple = count > 1;
  const arrow =
    "absolute top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-lg leading-none text-white hover:bg-black/75 disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600";

  return (
    <div
      className="relative flex w-full items-center justify-center bg-neutral-100"
      role={multiple ? "group" : undefined}
      aria-roledescription={multiple ? "carousel" : undefined}
      aria-label={multiple ? `${alt} (${count} fotoğraf)` : undefined}
      onKeyDown={(event) => {
        if (!multiple) return;
        if (event.key === "ArrowLeft") setIndex(stepGalleryIndex(safeIndex, count, -1));
        if (event.key === "ArrowRight") setIndex(stepGalleryIndex(safeIndex, count, 1));
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={images[safeIndex]} alt={multiple ? `${alt} – ${safeIndex + 1}/${count}` : alt} className={imgClassName} />
      {multiple ? (
        <>
          <button
            type="button"
            aria-label="Önceki fotoğraf"
            onClick={() => setIndex(stepGalleryIndex(safeIndex, count, -1))}
            disabled={safeIndex === 0}
            className={`${arrow} left-2`}
          >
            ‹
          </button>
          <button
            type="button"
            aria-label="Sonraki fotoğraf"
            onClick={() => setIndex(stepGalleryIndex(safeIndex, count, 1))}
            disabled={safeIndex === count - 1}
            className={`${arrow} right-2`}
          >
            ›
          </button>
          <span
            data-testid="carousel-counter"
            className="absolute right-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-xs font-medium text-white"
          >
            {safeIndex + 1}/{count}
          </span>
          <div className="absolute inset-x-0 bottom-2 flex items-center justify-center gap-1" aria-hidden="true">
            {images.map((_, i) => (
              <span key={i} className={`size-1.5 rounded-full ${i === safeIndex ? "bg-sky-500" : "bg-white/70"}`} />
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
