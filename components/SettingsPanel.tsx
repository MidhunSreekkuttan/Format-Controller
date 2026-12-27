"use client";

import type { CapabilitiesInfo, CompressionPreset, ConversionSettings, QueueItem } from "@/lib/converter-types";

interface SettingsPanelProps {
  mode: "convert" | "compress";
  item: QueueItem;
  capabilities: CapabilitiesInfo | null;
  onChange: (next: ConversionSettings) => void;
}

const PRESET_DESCRIPTIONS: Record<CompressionPreset, string> = {
  low: "Minimal quality impact (image quality 90; lossless stream cleanup on PDFs).",
  balanced: "Recommended trade-off (image quality 78; PDF images >180 DPI scaled to 144 DPI).",
  high: "Maximum size savings (image quality 58 & 2048px cap; PDF images scaled to 96 DPI).",
  custom: "Configure exact compression quality, DPI, and metadata stripping manually.",
};

export function SettingsPanel({ mode, item, capabilities, onChange }: SettingsPanelProps) {
  const s = item.settings;
  const target = item.targetFormat;
  const origW = item.details.width;
  const origH = item.details.height;

  const update = (patch: Partial<ConversionSettings>) => {
    onChange({ ...s, ...patch });
  };

  const handleWidthChange = (raw: string) => {
    if (!s.maintainAspect || !origW || !origH || !raw) {
      update({ width: raw });
      return;
    }
    const num = Number.parseInt(raw, 10);
    if (Number.isFinite(num) && num > 0) {
      update({ width: raw, height: String(Math.max(1, Math.round((num * origH) / origW))) });
    } else {
      update({ width: raw });
    }
  };

  const handleHeightChange = (raw: string) => {
    if (!s.maintainAspect || !origW || !origH || !raw) {
      update({ height: raw });
      return;
    }
    const num = Number.parseInt(raw, 10);
    if (Number.isFinite(num) && num > 0) {
      update({ height: raw, width: String(Math.max(1, Math.round((num * origW) / origH))) });
    } else {
      update({ height: raw });
    }
  };

  if (mode === "compress") {
    const isImage = item.category === "image";
    const isPdf = item.category === "pdf";
    const isVideo = item.category === "video" && capabilities?.mediaEngine.available;

    if (!isImage && !isPdf && !isVideo) {
      return null;
    }

    return (
      <div className="settings-panel">
        <div className="settings-section">
          <span className="settings-label">COMPRESSION PRESET</span>
          <div className="preset-grid" role="radiogroup" aria-label="Compression level">
            {(["low", "balanced", "high", "custom"] as CompressionPreset[]).map((preset) => (
              <button
                key={preset}
                type="button"
                role="radio"
                aria-checked={s.preset === preset}
                className={`preset-pill ${s.preset === preset ? "is-active" : ""}`}
                onClick={() => update({ preset })}
              >
                {preset.charAt(0).toUpperCase() + preset.slice(1)}
              </button>
            ))}
          </div>
          <p className="settings-note">{PRESET_DESCRIPTIONS[s.preset]}</p>
        </div>

        {isImage && s.preset === "custom" && (
          <div className="settings-grid">
            <div className="field-block">
              <label htmlFor={`comp-quality-${item.id}`}>Quality ({s.quality}%)</label>
              <input
                id={`comp-quality-${item.id}`}
                type="range"
                min={10}
                max={100}
                value={s.quality}
                onChange={(e) => update({ quality: Number(e.target.value) })}
              />
            </div>
            <div className="field-block">
              <label htmlFor={`comp-maxdim-${item.id}`}>Max edge (px, optional)</label>
              <input
                id={`comp-maxdim-${item.id}`}
                type="number"
                min={100}
                max={8192}
                placeholder="Original"
                value={s.maxDimension}
                onChange={(e) => update({ maxDimension: e.target.value })}
              />
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={s.stripMetadata}
                onChange={(e) => update({ stripMetadata: e.target.checked })}
              />
              <span>Strip EXIF metadata</span>
            </label>
          </div>
        )}

        {isPdf && s.preset === "custom" && (
          <div className="settings-grid">
            <label className="check-row">
              <input
                type="checkbox"
                checked={s.downsampleImages}
                onChange={(e) => update({ downsampleImages: e.target.checked })}
              />
              <span>Downsample high-DPI embedded images</span>
            </label>
            {s.downsampleImages && (
              <>
                <div className="field-block">
                  <label htmlFor={`pdf-dpi-target-${item.id}`}>Target image DPI</label>
                  <input
                    id={`pdf-dpi-target-${item.id}`}
                    type="number"
                    min={60}
                    max={300}
                    value={s.dpiTarget}
                    onChange={(e) => update({ dpiTarget: Number(e.target.value) })}
                  />
                </div>
                <div className="field-block">
                  <label htmlFor={`pdf-img-qual-${item.id}`}>Embedded image quality ({s.imageQuality}%)</label>
                  <input
                    id={`pdf-img-qual-${item.id}`}
                    type="range"
                    min={30}
                    max={95}
                    value={s.imageQuality}
                    onChange={(e) => update({ imageQuality: Number(e.target.value) })}
                  />
                </div>
              </>
            )}
            <label className="check-row">
              <input
                type="checkbox"
                checked={s.stripMetadata}
                onChange={(e) => update({ stripMetadata: e.target.checked })}
              />
              <span>Scrub metadata & thumbnails</span>
            </label>
          </div>
        )}
      </div>
    );
  }

  // Convert mode settings: only show controls actually supported by the active target & engine
  if (item.category === "image" && ["png", "jpg", "jpeg", "webp"].includes(target)) {
    const supportsQuality = target === "jpg" || target === "jpeg" || target === "webp";
    return (
      <div className="settings-panel">
        <div className="settings-grid">
          {supportsQuality ? (
            <div className="field-block">
              <label htmlFor={`img-quality-${item.id}`}>Output quality ({s.quality}%)</label>
              <input
                id={`img-quality-${item.id}`}
                type="range"
                min={10}
                max={100}
                value={s.quality}
                onChange={(e) => update({ quality: Number(e.target.value) })}
              />
            </div>
          ) : (
            <div className="field-block">
              <span className="settings-label">COMPRESSION</span>
              <p className="settings-note">PNG uses lossless DEFLATE optimization.</p>
            </div>
          )}

          <div className="field-block">
            <label htmlFor={`resize-mode-${item.id}`}>Resize mode</label>
            <select
              id={`resize-mode-${item.id}`}
              value={s.resizeMode}
              onChange={(e) => update({ resizeMode: e.target.value as ConversionSettings["resizeMode"] })}
            >
              <option value="fit">Fit within bounds</option>
              <option value="fill">Fill &amp; crop</option>
              <option value="exact">Exact stretch</option>
            </select>
          </div>

          <div className="field-block">
            <label htmlFor={`img-width-${item.id}`}>Width (px)</label>
            <input
              id={`img-width-${item.id}`}
              type="number"
              min={1}
              max={8192}
              placeholder={origW ? String(origW) : "Auto"}
              value={s.width}
              onChange={(e) => handleWidthChange(e.target.value)}
            />
          </div>

          <div className="field-block">
            <label htmlFor={`img-height-${item.id}`}>Height (px)</label>
            <input
              id={`img-height-${item.id}`}
              type="number"
              min={1}
              max={8192}
              placeholder={origH ? String(origH) : "Auto"}
              value={s.height}
              onChange={(e) => handleHeightChange(e.target.value)}
            />
          </div>
        </div>

        <div className="settings-toggles">
          <label className="check-row">
            <input
              type="checkbox"
              checked={s.maintainAspect}
              onChange={(e) => update({ maintainAspect: e.target.checked })}
            />
            <span>Preserve aspect ratio</span>
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={s.stripMetadata}
              onChange={(e) => update({ stripMetadata: e.target.checked })}
            />
            <span>Strip EXIF metadata</span>
          </label>
        </div>
      </div>
    );
  }

  if (item.category === "pdf" && ["png", "jpg", "txt"].includes(target)) {
    const isImgOut = target === "png" || target === "jpg";
    return (
      <div className="settings-panel">
        <div className="settings-grid">
          <div className="field-block">
            <label htmlFor={`pdf-range-${item.id}`}>
              Page range {item.details.pageCount ? `(1–${item.details.pageCount})` : ""}
            </label>
            <input
              id={`pdf-range-${item.id}`}
              type="text"
              placeholder="all (e.g. 1-3, 5)"
              value={s.pageRange}
              onChange={(e) => update({ pageRange: e.target.value })}
            />
          </div>

          {isImgOut && (
            <div className="field-block">
              <label htmlFor={`pdf-dpi-${item.id}`}>Render DPI ({s.dpi})</label>
              <input
                id={`pdf-dpi-${item.id}`}
                type="range"
                min={72}
                max={200}
                step={12}
                value={s.dpi}
                onChange={(e) => update({ dpi: Number(e.target.value) })}
              />
            </div>
          )}

          {target === "jpg" && (
            <div className="field-block">
              <label htmlFor={`pdf-jpg-q-${item.id}`}>JPG quality ({s.quality}%)</label>
              <input
                id={`pdf-jpg-q-${item.id}`}
                type="range"
                min={40}
                max={100}
                value={s.quality}
                onChange={(e) => update({ quality: Number(e.target.value) })}
              />
            </div>
          )}
        </div>
      </div>
    );
  }

  if (item.category === "document" && target === "pdf") {
    return (
      <div className="settings-panel">
        <div className="settings-grid">
          <div className="field-block">
            <label htmlFor={`doc-size-${item.id}`}>Page size</label>
            <select
              id={`doc-size-${item.id}`}
              value={s.pageSize}
              onChange={(e) => update({ pageSize: e.target.value as "a4" | "letter" })}
            >
              <option value="a4">A4</option>
              <option value="letter">US Letter</option>
            </select>
          </div>

          <div className="field-block">
            <label htmlFor={`doc-orient-${item.id}`}>Orientation</label>
            <select
              id={`doc-orient-${item.id}`}
              value={s.orientation}
              onChange={(e) => update({ orientation: e.target.value as "portrait" | "landscape" })}
            >
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </div>

          <div className="field-block">
            <label htmlFor={`doc-margin-${item.id}`}>Margins</label>
            <select
              id={`doc-margin-${item.id}`}
              value={s.margin}
              onChange={(e) => update({ margin: e.target.value as "compact" | "normal" | "wide" })}
            >
              <option value="compact">Compact</option>
              <option value="normal">Normal</option>
              <option value="wide">Wide</option>
            </select>
          </div>
        </div>
      </div>
    );
  }

  if (item.category === "video" && capabilities?.mediaEngine.available) {
    return (
      <div className="settings-panel">
        <div className="settings-grid">
          <div className="field-block">
            <label htmlFor={`vid-res-${item.id}`}>Resolution</label>
            <select
              id={`vid-res-${item.id}`}
              value={s.videoResolution}
              onChange={(e) => update({ videoResolution: e.target.value })}
            >
              <option value="original">Original</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="480p">480p</option>
            </select>
          </div>
          <div className="field-block">
            <label htmlFor={`vid-fps-${item.id}`}>Frame rate</label>
            <select
              id={`vid-fps-${item.id}`}
              value={s.videoFps}
              onChange={(e) => update({ videoFps: e.target.value })}
            >
              <option value="original">Original</option>
              <option value="60">60 fps</option>
              <option value="30">30 fps</option>
              <option value="24">24 fps</option>
            </select>
          </div>
          <div className="field-block">
            <label htmlFor={`vid-q-${item.id}`}>Quality ({s.quality}%)</label>
            <input
              id={`vid-q-${item.id}`}
              type="range"
              min={20}
              max={95}
              value={s.quality}
              onChange={(e) => update({ quality: Number(e.target.value) })}
            />
          </div>
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={s.keepAudio}
            onChange={(e) => update({ keepAudio: e.target.checked })}
          />
          <span>Keep audio track</span>
        </label>
      </div>
    );
  }

  if (item.category === "audio" && capabilities?.mediaEngine.available) {
    return (
      <div className="settings-panel">
        <div className="settings-grid">
          <div className="field-block">
            <label htmlFor={`aud-bitrate-${item.id}`}>Bitrate</label>
            <select
              id={`aud-bitrate-${item.id}`}
              value={s.audioBitrate}
              onChange={(e) => update({ audioBitrate: e.target.value })}
            >
              <option value="320k">320 kbps</option>
              <option value="192k">192 kbps</option>
              <option value="128k">128 kbps</option>
              <option value="96k">96 kbps</option>
            </select>
          </div>
          <div className="field-block">
            <label htmlFor={`aud-sr-${item.id}`}>Sample rate</label>
            <select
              id={`aud-sr-${item.id}`}
              value={s.audioSampleRate}
              onChange={(e) => update({ audioSampleRate: e.target.value })}
            >
              <option value="48000">48,000 Hz</option>
              <option value="44100">44,100 Hz</option>
              <option value="22050">22,050 Hz</option>
            </select>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-panel">
      <p className="settings-note">Standard conversion options apply for {target.toUpperCase()} output.</p>
    </div>
  );
}
