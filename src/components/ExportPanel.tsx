"use client";

import { useCallback, useRef, useState } from "react";

import { ArrowDownTrayIcon, DocumentTextIcon } from "@heroicons/react/24/outline";
import type { Brand, GridResult } from "@/lib/types";
import {
  buildExportData,
  buildFileName,
  buildJpgBytes,
  buildPdfBytes,
  buildPostsOnlyFileName,
  getExportAvailability,
  slugify,
} from "@/lib/export";

/** Exportnu başlattığımızda kullanıcıya kısa bir yükleniyor durumu gösterir. */
export interface ExportStep {
  key: string;
  fileName: string;
  loading: boolean;
  error?: string;
  done: boolean;
}

/** Export butonu: PDF ve JPG. */
export interface ExportPanelProps {
  brand: Brand;
  result: GridResult;
  imageUrls: Promise<string>[];
  options: ExportOptions;
  compact?: boolean;
}

/**
 * ExportPanel: PDF ve JPG indirme alanı.
 * - Sadece İndir butonları ve yükleniyor durumu; uygulama diğer alanları
 *   (form, sürükleme tutamaçları, silme/pinlet butonları) bozmaz.
 */
export default function ExportPanel({
  brand,
  result,
  imageUrls,
  options,
  compact = false,
}: ExportPanelProps) {
  const { download, showError } = options;
  const [steps, setSteps] = useState<ExportStep[]>([
    {
      key: "pdf",
      fileName: buildFileName(brand, "pdf"),
      loading: false,
      error: undefined,
      done: false,
    },
    {
      key: "jpg",
      fileName: buildFileName(brand, "jpg"),
      loading: false,
      error: undefined,
      done: false,
    },
    {
      key: "jpg-posts",
      fileName: buildPostsOnlyFileName(brand),
      loading: false,
      error: undefined,
      done: false,
    },
  ]);
  const busyRef = useRef(false);

  const startExport = useCallback(
    async (key: "pdf" | "jpg" | "jpg-posts") => {
      if (busyRef.current) return;
      const step = steps.find((s) => s.key === key);
      if (!step) return;
      busyRef.current = true;
      const suffix: "pdf" | "jpg" = key === "pdf" ? "pdf" : "jpg";

      setSteps((prev) =>
        prev.map((s) =>
          s.key === key
            ? { ...s, loading: true, error: undefined, done: false }
            : s,
        ),
      );

      try {
        // Export sırasında görseller yüklenir; boş PDF/JPG üretilmemeli.
        const data = await buildExportData(brand, result, imageUrls);
        const bytes =
          suffix === "pdf"
            ? await buildPdfBytes(brand, data.result, data.images)
            : await buildJpgBytes(brand, data.result, data.images, { includeProfile: key === "jpg" });

        if (!bytes || bytes.length === 0) {
          throw new Error("Dışaktarım dosyası oluşturulamadı.");
        }

        const blob = new Blob([bytes], {
          type: suffix === "pdf" ? "application/pdf" : "image/jpeg",
        });

        const fileName = key === "jpg-posts" ? buildPostsOnlyFileName(brand) : buildFileName(brand, suffix);
        await download(fileName, blob);

        setSteps((prev) =>
          prev.map((s) =>
            s.key === key ? { ...s, loading: false, done: true } : s,
          ),
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Dışa aktarım başarısız oldu.";
        setSteps((prev) =>
          prev.map((s) =>
            s.key === key
              ? { ...s, loading: false, error: message, done: false }
              : s,
          ),
        );
        showError(message);
      } finally {
        busyRef.current = false;
      }
    },
    [brand, result, imageUrls, download, showError, steps],
  );

  const canExport =
    steps.every((s) => !s.loading) && busyRef.current === false;
  // Boş gridde boş PDF/JPG üretilmez; butonlar kapalı ve açıklama görünür.
  const availability = getExportAvailability(result.cells.length);

  return (
    <section className={compact ? "" : "rounded-xl border border-black/10 bg-white p-4"}>
      {compact ? <p className="mb-2 text-sm font-medium text-neutral-700">Dışa aktar</p> : <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold"><DocumentTextIcon className="h-4 w-4 text-neutral-500" /> İndir</h2>}

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void startExport("pdf")}
          disabled={!canExport || !availability.enabled}
          className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-black/10 bg-white px-3 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <DocumentTextIcon className="h-4 w-4" />
          PDF İndir
        </button>
        <button
          type="button"
          onClick={() => void startExport("jpg")}
          disabled={!canExport || !availability.enabled}
          className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-black/10 bg-white px-3 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ArrowDownTrayIcon className="h-4 w-4" />
          JPG İndir
        </button>
        <button
          type="button"
          onClick={() => void startExport("jpg-posts")}
          disabled={!canExport || !availability.enabled}
          className="col-span-2 inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-black/10 bg-white px-3 text-sm font-medium text-neutral-700 hover:bg-neutral-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <ArrowDownTrayIcon className="h-4 w-4" />
          Sadece Gönderiler (JPG)
        </button>
      </div>

      {availability.enabled ? null : (
        <p className="mt-3 text-sm text-neutral-500">{availability.message}</p>
      )}

      {steps.some((s) => s.error) ? (
        <p role="alert" className="mt-3 text-sm font-medium text-red-600">
          {steps.find((s) => s.error)?.error}
        </p>
      ) : null}
      {steps.every((s) => s.done) ? (
        <p className="mt-3 text-sm text-green-700">Dosyalar indirildi.</p>
      ) : null}
    </section>
  );
}

export interface ExportOptions {
  setExporting?: (exporting: boolean) => void;
  isExporting?: (key: string) => boolean;
  download: (fileName: string, blob: Blob) => Promise<void>;
  showError: (message: string) => void;
}
