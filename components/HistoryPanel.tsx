"use client";

import { readableSize } from "@/lib/blob-client";
import type { HistoryEntry } from "@/lib/converter-types";

interface HistoryPanelProps {
  entries: HistoryEntry[];
  now: number;
  onDownload: (entry: HistoryEntry) => void;
  onClearAll: () => void;
}

export function HistoryPanel({ entries, now, onDownload, onClearAll }: HistoryPanelProps) {
  if (entries.length === 0) {
    return (
      <div className="history-empty">
        <strong>No conversions in this browser session yet</strong>
        <p>
          Completed conversions and compressions appear here while this tab session is active.
          Files stay in temporary storage only until downloaded or expired, and never persist to localStorage.
        </p>
      </div>
    );
  }

  return (
    <div className="history-wrap">
      <div className="history-toolbar">
        <span>Session history · {entries.length} {entries.length === 1 ? "item" : "items"}</span>
        <button type="button" className="text-button" onClick={onClearAll}>
          Clear history &amp; purge files
        </button>
      </div>

      <ul className="history-list">
        {entries.map((entry) => {
          const isExpired =
            entry.status === "expired" ||
            (entry.status === "ready" && entry.expiresAt !== undefined && entry.expiresAt <= now);
          const effectiveStatus = isExpired ? "expired" : entry.status;
          const canDownload = effectiveStatus === "ready" && Boolean(entry.fileToken);

          const statusLabel =
            effectiveStatus === "ready"
              ? "Ready"
              : effectiveStatus === "downloaded"
                ? "Downloaded · Purged"
                : effectiveStatus === "expired"
                  ? "Expired · Purged"
                  : "Failed";

          const timeLabel = new Date(entry.createdAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          });

          return (
            <li key={entry.id} className="history-item">
              <div className="history-main">
                <strong title={entry.originalFilename}>{entry.originalFilename}</strong>
                <span className="history-sub">
                  {entry.sourceFormat.toUpperCase()} → {entry.outputFormat.toUpperCase()} ·{" "}
                  {entry.mode === "compress" ? "Compressed" : "Converted"} · {timeLabel}
                  {entry.outputSize !== undefined && (
                    <>
                      {" "}
                      · {readableSize(entry.originalSize)} → {readableSize(entry.outputSize)}
                      {entry.savedPercent && entry.savedPercent > 0 ? ` (−${entry.savedPercent}%)` : ""}
                    </>
                  )}
                </span>
              </div>
              <div className="history-actions">
                <span className={`status-pill is-${effectiveStatus}`}>{statusLabel}</span>
                {canDownload && (
                  <button
                    type="button"
                    className="mini-btn is-primary"
                    onClick={() => onDownload(entry)}
                  >
                    Download
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
