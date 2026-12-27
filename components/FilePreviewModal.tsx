"use client";

import { useEffect, useState } from "react";
import { buildFileUrl, formatDuration, readableSize } from "@/lib/blob-client";
import type { QueueItem } from "@/lib/converter-types";

interface FilePreviewModalProps {
  item: QueueItem | null;
  initialView?: "source" | "result" | "compare";
  onClose: () => void;
  onDownloadResult?: (item: QueueItem) => void;
}

export function FilePreviewModal({
  item,
  initialView = "source",
  onClose,
  onDownloadResult,
}: FilePreviewModalProps) {
  const [view, setView] = useState<"source" | "result" | "compare">(initialView);
  const [splitPos, setSplitPos] = useState(50);

  useEffect(() => {
    setView(initialView);
  }, [initialView, item?.id]);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const hasResult = Boolean(item.result && item.result.fileToken && !item.result.downloaded);
  const isImageSource = item.category === "image";
  const isImageResult =
    hasResult && ["png", "jpg", "jpeg", "webp"].includes(item.result!.outputFormat.toLowerCase());
  const canCompareImages = isImageSource && isImageResult;

  const resultUrl = hasResult ? buildFileUrl(item.result!.fileToken, "inline", false) : "";

  const metaParts: string[] = [
    readableSize(item.sizeBytes),
    item.sourceLabel || item.detectedFormat?.toUpperCase() || "FILE",
  ];
  if (item.details.width && item.details.height) {
    metaParts.push(`${item.details.width} × ${item.details.height} px`);
  }
  if (item.details.pageCount) {
    metaParts.push(`${item.details.pageCount} ${item.details.pageCount === 1 ? "page" : "pages"}`);
  }
  if (item.details.durationSeconds !== undefined) {
    metaParts.push(formatDuration(item.details.durationSeconds));
  }
  if (item.details.lineCount !== undefined) {
    metaParts.push(`${item.details.lineCount} lines`);
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-modal-title"
      onClick={onClose}
    >
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-group">
            <h2 id="preview-modal-title" title={item.filename}>
              {item.filename}
            </h2>
            <p className="modal-meta">{metaParts.join(" · ")}</p>
          </div>
          <button type="button" className="modal-close" onClick={onClose} aria-label="Close preview">
            ×
          </button>
        </div>

        {hasResult && (
          <div className="modal-tabs" role="tablist" aria-label="Preview view">
            <button
              type="button"
              role="tab"
              aria-selected={view === "source"}
              className={`modal-tab ${view === "source" ? "is-active" : ""}`}
              onClick={() => setView("source")}
            >
              Original ({readableSize(item.sizeBytes)})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "result"}
              className={`modal-tab ${view === "result" ? "is-active" : ""}`}
              onClick={() => setView("result")}
            >
              Output ({readableSize(item.result!.outputSize)})
            </button>
            {canCompareImages && (
              <button
                type="button"
                role="tab"
                aria-selected={view === "compare"}
                className={`modal-tab ${view === "compare" ? "is-active" : ""}`}
                onClick={() => setView("compare")}
              >
                Before / After
              </button>
            )}
          </div>
        )}

        <div className="modal-body">
          {view === "compare" && canCompareImages ? (
            <div className="compare-stage">
              <div className="compare-frame">
                <img src={item.localPreviewUrl} alt={`Original ${item.filename}`} className="compare-img" />
                <div
                  className="compare-overlay"
                  style={{ clipPath: `inset(0 ${100 - splitPos}% 0 0)` }}
                >
                  <img src={resultUrl} alt={`Processed ${item.result!.downloadFilename}`} className="compare-img" />
                </div>
                <div className="compare-divider" style={{ left: `${splitPos}%` }} aria-hidden="true" />
                <span className="compare-badge is-left">After · {readableSize(item.result!.outputSize)}</span>
                <span className="compare-badge is-right">Original · {readableSize(item.sizeBytes)}</span>
              </div>
              <label className="compare-slider-label">
                <span>Slide to compare original vs output</span>
                <input
                  type="range"
                  min={5}
                  max={95}
                  value={splitPos}
                  onChange={(e) => setSplitPos(Number(e.target.value))}
                />
              </label>
            </div>
          ) : view === "result" && hasResult ? (
            <div className="preview-stage">
              {isImageResult ? (
                <img src={resultUrl} alt={item.result!.downloadFilename} className="preview-media" />
              ) : item.result!.outputFormat === "pdf" ? (
                <iframe src={resultUrl} title={item.result!.downloadFilename} className="preview-pdf" />
              ) : ["txt", "html"].includes(item.result!.outputFormat) ? (
                <iframe src={resultUrl} title={item.result!.downloadFilename} sandbox="" className="preview-pdf" />
              ) : (
                <div className="preview-placeholder">
                  <strong>{item.result!.downloadFilename}</strong>
                  <p>
                    {item.result!.outputFormat === "zip"
                      ? `ZIP archive ready (${item.result!.details.pageCount ?? "multiple"} rendered pages). Download to open.`
                      : `Output ready (${readableSize(item.result!.outputSize)}).`}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="preview-stage">
              {item.category === "image" && (
                <img src={item.localPreviewUrl} alt={item.filename} className="preview-media" />
              )}
              {item.category === "pdf" && (
                <iframe src={item.localPreviewUrl} title={item.filename} className="preview-pdf" />
              )}
              {item.category === "audio" && (
                <div className="preview-audio-wrap">
                  <p>Audio preview (local browser playback)</p>
                  <audio controls src={item.localPreviewUrl} className="preview-audio" />
                </div>
              )}
              {item.category === "video" && (
                <video controls src={item.localPreviewUrl} className="preview-media" />
              )}
              {item.category === "document" && (
                <pre className="preview-text">{item.details.previewText || "Empty text document."}</pre>
              )}
              {(!item.category || item.category === "unknown") && (
                <div className="preview-placeholder">
                  <strong>{item.filename}</strong>
                  <p>{readableSize(item.sizeBytes)}</p>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          {hasResult ? (
            <>
              <span className="modal-savings">
                {item.result!.savedBytes > 0
                  ? `Saved ${readableSize(item.result!.savedBytes)} (${item.result!.savedPercent}%)`
                  : item.result!.savedBytes < 0
                    ? `Output ${readableSize(item.result!.outputSize)} (${Math.abs(item.result!.savedPercent)}% larger)`
                    : "Same size"}
              </span>
              {onDownloadResult && (
                <button
                  type="button"
                  className="convert-button modal-download-btn"
                  onClick={() => onDownloadResult(item)}
                >
                  Download {item.result!.outputFormat.toUpperCase()} ↗
                </button>
              )}
            </>
          ) : (
            <span className="modal-savings">Previewing locally before upload completion / conversion</span>
          )}
        </div>
      </div>
    </div>
  );
}
