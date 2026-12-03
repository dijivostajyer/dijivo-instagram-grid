"use client";

import { useSyncExternalStore } from "react";

import {
  cancelMediaUpload,
  dismissMediaUpload,
  formatMegabytes,
  getMediaUploadSnapshot,
  retryMediaUpload,
  subscribeMediaUploads,
  type MediaUploadEntry,
} from "@/lib/media-upload-state";

const EMPTY: readonly MediaUploadEntry[] = [];

function percentOf(entry: MediaUploadEntry): number {
  if (!entry.total) return 0;
  return Math.min(100, Math.floor((entry.loaded / entry.total) * 100));
}

/**
 * Büyük medya (resumable) yüklemelerinin ilerleme paneli: yüzde, yüklenen MB / toplam MB,
 * iptal ve tekrar dene. Hiç yükleme yoksa hiçbir şey çizmez.
 */
export default function UploadProgressPanel() {
  const entries = useSyncExternalStore(subscribeMediaUploads, getMediaUploadSnapshot, () => EMPTY);
  if (entries.length === 0) return null;

  return (
    <div className="mb-4 space-y-2" data-testid="upload-progress-panel">
      {entries.map((entry) => {
        const percent = percentOf(entry);
        const failed = entry.phase === "error" || entry.phase === "cancelled";
        const active = entry.phase === "uploading" || entry.phase === "retrying";
        return (
          <div
            key={entry.key}
            role={failed ? "alert" : "status"}
            className={`rounded-xl border px-4 py-3 text-sm ${
              failed ? "border-red-200 bg-red-50 text-red-800" : "border-sky-200 bg-sky-50 text-sky-900"
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 flex-1 truncate font-medium">
                {entry.label}
                {entry.phase === "uploading" ? " yükleniyor" : null}
                {entry.phase === "retrying" ? " — bağlantı yeniden deneniyor" : null}
                {entry.phase === "cancelled" ? " — iptal edildi" : null}
                {entry.phase === "error" ? " — yüklenemedi" : null}
              </span>
              <span className="shrink-0 tabular-nums">
                {active ? `%${percent} · ` : null}
                {formatMegabytes(entry.loaded)} MB / {formatMegabytes(entry.total)} MB
              </span>
              <div className="flex shrink-0 gap-2">
                {active ? (
                  <button
                    type="button"
                    onClick={() => cancelMediaUpload(entry.key)}
                    className="rounded-lg border border-sky-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-sky-100"
                  >
                    İptal
                  </button>
                ) : null}
                {failed ? (
                  <button
                    type="button"
                    onClick={() => retryMediaUpload(entry.key)}
                    className="rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-red-100"
                  >
                    Tekrar dene
                  </button>
                ) : null}
                {failed ? (
                  <button
                    type="button"
                    onClick={() => dismissMediaUpload(entry.key)}
                    className="rounded-lg border border-red-300 bg-white px-2.5 py-1 text-xs font-medium hover:bg-red-100"
                  >
                    Kapat
                  </button>
                ) : null}
              </div>
            </div>
            {active ? (
              <div
                role="progressbar"
                aria-label={`${entry.label} yükleme ilerlemesi`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-sky-100"
              >
                <div className="h-full bg-sky-600 transition-[width]" style={{ width: `${percent}%` }} />
              </div>
            ) : null}
            {entry.message && entry.phase !== "uploading" ? <p className="mt-1.5 text-xs">{entry.message}</p> : null}
          </div>
        );
      })}
    </div>
  );
}
