"use client";

import {
  ChangeEvent,
  DragEvent,
  FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  buildFileUrl,
  deleteTempFiles,
  extractClientMediaMeta,
  fetchSessionInfo,
  formatDuration,
  inspectTempFile,
  processTempFile,
  purgeSessionFiles,
  readableSize,
} from "@/lib/blob-client";
import { uploadTempFile } from "@/lib/blob-client";
import {
  DEFAULT_SETTINGS,
  type ConversionSettings,
  type HistoryEntry,
  type QueueItem,
  type SessionInfo,
  type WorkspaceMode,
} from "@/lib/converter-types";
import { FilePreviewModal } from "./FilePreviewModal";
import { HistoryPanel } from "./HistoryPanel";
import { SettingsPanel } from "./SettingsPanel";

const ACCEPTED_EXTENSIONS =
  ".png,.jpg,.jpeg,.webp,.bmp,.tif,.tiff,.pdf,.txt,.html,.htm,.md,.markdown,.mp4,.webm,.mov,.mkv,.avi,.mp3,.wav,.m4a,.ogg,.flac";
const SESSION_HISTORY_KEY = "fc_session_history_v1";

function extensionOf(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "file";
}

function makeClientId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isMediaExtension(ext: string): boolean {
  return ["mp4", "webm", "mov", "mkv", "avi", "mp3", "wav", "m4a", "ogg", "flac"].includes(ext);
}

function loadSessionHistory(): HistoryEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(SESSION_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export function ConverterWorkspace() {
  const inputRef = useRef<HTMLInputElement>(null);
  const addMoreInputRef = useRef<HTMLInputElement>(null);
  const sessionPromiseRef = useRef<Promise<SessionInfo> | null>(null);
  const itemsRef = useRef<QueueItem[]>([]);

  const [mode, setMode] = useState<WorkspaceMode>("convert");
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [dragging, setDragging] = useState(false);
  const [globalError, setGlobalError] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [zipBusy, setZipBusy] = useState(false);
  const [openSettingsId, setOpenSettingsId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<{
    itemId: string;
    view: "source" | "result" | "compare";
  } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  itemsRef.current = items;

  const ensureSession = useCallback(async (): Promise<SessionInfo> => {
    if (session) return session;
    if (!sessionPromiseRef.current) {
      sessionPromiseRef.current = fetchSessionInfo()
        .then((info) => {
          setSession(info);
          return info;
        })
        .catch((err) => {
          sessionPromiseRef.current = null;
          throw err;
        });
    }
    return sessionPromiseRef.current;
  }, [session]);

  useEffect(() => {
    void ensureSession().catch(() => {});
    setHistory(loadSessionHistory());
  }, [ensureSession]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(SESSION_HISTORY_KEY, JSON.stringify(history.slice(0, 40)));
    } catch {
      // ignore sessionStorage quota errors
    }
  }, [history]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onPageHide = () => {
      const activeBlobs = itemsRef.current.some((x) => x.sourcePathname || x.result?.fileToken);
      if (activeBlobs && typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon("/api/storage/cleanup-session");
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  const updateItem = useCallback((id: string, patch: Partial<QueueItem> | ((prev: QueueItem) => QueueItem)) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        return typeof patch === "function" ? patch(item) : { ...item, ...patch };
      }),
    );
  }, []);

  const stageAndInspectFile = useCallback(
    async (itemId: string, file: File, activeMode: "convert" | "compress") => {
      let currentSession: SessionInfo;
      try {
        currentSession = await ensureSession();
      } catch (err) {
        updateItem(itemId, {
          status: "error",
          stageLabel: "Session error",
          error: err instanceof Error ? err.message : "Could not connect to converter service.",
        });
        return;
      }

      if (file.size === 0) {
        updateItem(itemId, { status: "error", stageLabel: "Empty file", error: "This file is empty." });
        return;
      }
      if (file.size > currentSession.maxUploadBytes) {
        const limitMb = Math.round(currentSession.maxUploadBytes / (1024 * 1024));
        updateItem(itemId, {
          status: "error",
          stageLabel: "Too large",
          error: `This file exceeds the ${limitMb} MB temporary upload limit.`,
        });
        return;
      }

      const ext = extensionOf(file.name);
      const clientMeta = await extractClientMediaMeta(file);
      const isMedia = isMediaExtension(ext);
      const mediaEnabled = Boolean(currentSession.capabilities?.mediaEngine.available);

      if (isMedia && !mediaEnabled) {
        const cat = ["mp3", "wav", "m4a", "ogg", "flac"].includes(ext) ? "audio" : "video";
        updateItem(itemId, (prev) => ({
          ...prev,
          status: "preview-only",
          stageLabel: "Local preview only",
          uploadProgress: 100,
          detectedFormat: ext,
          sourceLabel: ext.toUpperCase(),
          category: cat,
          mimeType: file.type || `${cat}/${ext}`,
          details: { ...prev.details, ...clientMeta },
          error:
            "Local preview is ready. Audio/video conversion and compression require an external FFmpeg worker (EXTERNAL_MEDIA_WORKER_URL).",
        }));
        return;
      }

      try {
        const uploaded = await uploadTempFile(file, currentSession, (pct) => {
          updateItem(itemId, { uploadProgress: pct, stageLabel: `Uploading (${pct}%)` });
        });

        updateItem(itemId, {
          status: "validating",
          stageLabel: "Verifying signature…",
          uploadProgress: 100,
          sourcePathname: uploaded.pathname,
        });

        const info = await inspectTempFile(uploaded.pathname, file.name);
        const preferredList = activeMode === "compress" ? info.compressionOutputs : info.outputs;
        const firstTarget = preferredList[0]?.value ?? info.outputs[0]?.value ?? "";

        const nextStatus =
          activeMode === "compress" && info.compressionOutputs.length === 0 ? "error" : "ready";
        const nextError =
          activeMode === "compress" && info.compressionOutputs.length === 0
            ? `${info.source} files cannot be compressed here; switch to Convert mode instead.`
            : undefined;

        updateItem(itemId, (prev) => ({
          ...prev,
          status: nextStatus,
          stageLabel: nextStatus === "ready" ? "Ready" : "Unsupported in Compress",
          sourceToken: info.sourceToken,
          detectedFormat: info.detectedFormat,
          sourceLabel: info.source,
          category: info.category,
          mimeType: info.mimeType,
          details: { ...clientMeta, ...info.details },
          convertOutputs: info.outputs,
          compressOutputs: info.compressionOutputs,
          targetFormat: firstTarget,
          error: nextError,
        }));
      } catch (err) {
        updateItem(itemId, {
          status: "error",
          stageLabel: "Validation failed",
          error: err instanceof Error ? err.message : "Could not upload or validate this file.",
        });
      }
    },
    [ensureSession, updateItem],
  );

  const addFiles = useCallback(
    async (incoming: FileList | File[]) => {
      setGlobalError("");
      const list = Array.from(incoming);
      if (list.length === 0) return;

      let activeMode: "convert" | "compress" = mode === "compress" ? "compress" : "convert";
      if (mode === "history") {
        setMode("convert");
        activeMode = "convert";
      }

      const maxFiles = session?.maxBatchFiles ?? 12;
      const availableSlots = maxFiles - itemsRef.current.length;
      if (availableSlots <= 0) {
        setGlobalError(`Queue limit reached (${maxFiles} files). Clear or finish existing files first.`);
        return;
      }

      const accepted = list.slice(0, availableSlots);
      if (list.length > availableSlots) {
        setGlobalError(`Only the first ${availableSlots} file(s) were added (batch limit is ${maxFiles}).`);
      }

      const newItems: QueueItem[] = accepted.map((file) => ({
        id: makeClientId(),
        file,
        localPreviewUrl: URL.createObjectURL(file),
        filename: file.name,
        sizeBytes: file.size,
        status: "uploading",
        stageLabel: "Preparing upload…",
        uploadProgress: 0,
        details: {},
        convertOutputs: [],
        compressOutputs: [],
        targetFormat: "",
        settings: { ...DEFAULT_SETTINGS },
      }));

      setItems((prev) => [...prev, ...newItems]);
      if (newItems.length === 1 && itemsRef.current.length === 0) {
        setOpenSettingsId(null);
      }

      await Promise.all(newItems.map((item) => stageAndInspectFile(item.id, item.file, activeMode)));
    },
    [mode, session?.maxBatchFiles, stageAndInspectFile],
  );

  // Clipboard paste support (images & files)
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
        return;
      }
      const files: File[] = [];
      if (event.clipboardData?.files && event.clipboardData.files.length > 0) {
        for (const f of Array.from(event.clipboardData.files)) files.push(f);
      } else if (event.clipboardData?.items) {
        for (const item of Array.from(event.clipboardData.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length > 0) {
        event.preventDefault();
        void addFiles(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [addFiles]);

  const switchMode = useCallback((nextMode: WorkspaceMode) => {
    setMode(nextMode);
    setGlobalError("");
    if (nextMode === "convert" || nextMode === "compress") {
      setItems((prev) =>
        prev.map((item) => {
          if (item.status === "completed" || item.status === "uploading" || item.status === "validating" || item.status === "preview-only") {
            return item;
          }
          const options = nextMode === "compress" ? item.compressOutputs : item.convertOutputs;
          if (options.length === 0 && item.sourcePathname) {
            return {
              ...item,
              status: "error",
              stageLabel: "Unsupported in Compress",
              targetFormat: "",
              error: `${item.sourceLabel || "This"} file cannot be compressed here; switch to Convert mode.`,
            };
          }
          const validTarget = options.some((o) => o.value === item.targetFormat)
            ? item.targetFormat
            : options[0]?.value ?? "";
          return {
            ...item,
            status: item.sourcePathname ? "ready" : item.status,
            stageLabel: item.sourcePathname ? "Ready" : item.stageLabel,
            targetFormat: validTarget,
            error: undefined,
          };
        }),
      );
    }
  }, []);

  const removeItem = useCallback((id: string) => {
    const target = itemsRef.current.find((x) => x.id === id);
    if (target) {
      URL.revokeObjectURL(target.localPreviewUrl);
      const pathnames = target.sourcePathname ? [target.sourcePathname] : [];
      const tokens = target.result?.fileToken ? [target.result.fileToken] : [];
      if (pathnames.length > 0 || tokens.length > 0) {
        void deleteTempFiles({ pathnames, tokens });
      }
    }
    setItems((prev) => prev.filter((x) => x.id !== id));
    setOpenSettingsId((prev) => (prev === id ? null : prev));
    setPreviewState((prev) => (prev?.itemId === id ? null : prev));
  }, []);

  const clearQueue = useCallback(() => {
    for (const item of itemsRef.current) {
      URL.revokeObjectURL(item.localPreviewUrl);
    }
    const pathnames = itemsRef.current.map((x) => x.sourcePathname).filter((x): x is string => Boolean(x));
    const tokens = itemsRef.current.map((x) => x.result?.fileToken).filter((x): x is string => Boolean(x));
    if (pathnames.length > 0 || tokens.length > 0) {
      void deleteTempFiles({ pathnames, tokens });
    }
    setItems([]);
    setOpenSettingsId(null);
    setPreviewState(null);
    setGlobalError("");
    if (inputRef.current) inputRef.current.value = "";
    if (addMoreInputRef.current) addMoreInputRef.current.value = "";
  }, []);

  const runSingleItem = useCallback(
    async (item: QueueItem, operation: "convert" | "compress", isBatchItem: boolean) => {
      if (!item.sourcePathname || !item.targetFormat) return;
      updateItem(item.id, {
        status: "processing",
        stageLabel: operation === "compress" ? "Compressing…" : "Converting…",
        error: undefined,
      });

      const settingsPayload: Record<string, unknown> = {
        quality: item.settings.quality,
        width: item.settings.width || undefined,
        height: item.settings.height || undefined,
        maintainAspect: item.settings.maintainAspect,
        resizeMode: item.settings.resizeMode,
        stripMetadata: item.settings.stripMetadata,
        pageRange: item.settings.pageRange,
        dpi: item.settings.dpi,
        pageSize: item.settings.pageSize,
        orientation: item.settings.orientation,
        margin: item.settings.margin,
        maxDimension: item.settings.maxDimension || undefined,
        dpiThreshold: item.settings.dpiThreshold,
        dpiTarget: item.settings.dpiTarget,
        imageQuality: item.settings.imageQuality,
        downsampleImages: item.settings.downsampleImages,
        videoResolution: item.settings.videoResolution,
        videoFps: item.settings.videoFps,
        keepAudio: item.settings.keepAudio,
        audioBitrate: item.settings.audioBitrate,
        audioSampleRate: item.settings.audioSampleRate,
      };

      try {
        const result = await processTempFile({
          sourcePathname: item.sourcePathname,
          filename: item.filename,
          operation,
          targetFormat: item.targetFormat,
          preset: item.settings.preset,
          settings: settingsPayload,
          keepSource: false,
        });

        updateItem(item.id, {
          status: "completed",
          stageLabel:
            result.savedPercent > 0
              ? `Done · ${result.savedPercent}% smaller`
              : "Done · Ready",
          sourcePathname: undefined,
          sourceToken: undefined,
          result,
        });

        setHistory((prev) => [
          {
            id: makeClientId(),
            originalFilename: item.filename,
            downloadFilename: result.downloadFilename,
            sourceFormat: result.sourceFormat,
            outputFormat: result.outputFormat,
            mode: operation,
            status: "ready",
            createdAt: Date.now(),
            expiresAt: result.expiresAt,
            originalSize: result.originalSize,
            outputSize: result.outputSize,
            savedPercent: result.savedPercent,
            fileToken: result.fileToken,
          },
          ...prev,
        ]);

        // Auto-trigger download only for single-file Convert flow when not in Compress compare flow?
        // Actually in the upgraded workflow (Upload -> Configure -> Convert -> Preview Results -> Download),
        // keeping the result clearly ready to Preview or Download (without surprise popup) is super clean,
        // and users click Download in one click! Wait: if single file and user expects quick action, prominent Download button is right there!
        void isBatchItem;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Processing failed.";
        updateItem(item.id, {
          status: "error",
          stageLabel: "Failed",
          sourcePathname: undefined,
          sourceToken: undefined,
          error: message,
        });
        setHistory((prev) => [
          {
            id: makeClientId(),
            originalFilename: item.filename,
            downloadFilename: item.filename,
            sourceFormat: item.detectedFormat || extensionOf(item.filename),
            outputFormat: item.targetFormat,
            mode: operation,
            status: "failed",
            createdAt: Date.now(),
            originalSize: item.sizeBytes,
            errorMessage: message,
          },
          ...prev,
        ]);
      }
    },
    [updateItem],
  );

  const retryItem = useCallback(
    async (item: QueueItem) => {
      const op: "convert" | "compress" = mode === "compress" ? "compress" : "convert";
      updateItem(item.id, {
        status: "uploading",
        stageLabel: "Re-uploading…",
        uploadProgress: 0,
        error: undefined,
        result: undefined,
      });
      await stageAndInspectFile(item.id, item.file, op);
    },
    [mode, stageAndInspectFile, updateItem],
  );

  const processReadyItems = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      setGlobalError("");
      const op: "convert" | "compress" = mode === "compress" ? "compress" : "convert";
      const ready = itemsRef.current.filter((x) => x.status === "ready" && x.targetFormat);
      if (ready.length === 0) return;

      setBatchBusy(true);
      try {
        for (const item of ready) {
          await runSingleItem(item, op, ready.length > 1);
        }
      } finally {
        setBatchBusy(false);
      }
    },
    [mode, runSingleItem],
  );

  const downloadSingleResult = useCallback(
    (item: QueueItem, keepForBatchZip = false) => {
      if (!item.result?.fileToken) return;
      if (item.result.expiresAt <= Date.now()) {
        updateItem(item.id, {
          status: "error",
          stageLabel: "Expired",
          error: "This temporary file expired before download.",
        });
        return;
      }

      const deleteAfter = !keepForBatchZip;
      const url = buildFileUrl(item.result.fileToken, "attachment", deleteAfter);
      const link = document.createElement("a");
      link.href = url;
      link.download = item.result.downloadFilename;
      document.body.appendChild(link);
      link.click();
      link.remove();

      if (deleteAfter) {
        const token = item.result.fileToken;
        updateItem(item.id, (prev) => ({
          ...prev,
          stageLabel: "Downloaded · Purged",
          result: prev.result ? { ...prev.result, downloaded: true } : undefined,
        }));
        setHistory((prev) =>
          prev.map((h) => (h.fileToken === token ? { ...h, status: "downloaded", fileToken: undefined } : h)),
        );
      }
    },
    [updateItem],
  );

  const downloadHistoryEntry = useCallback((entry: HistoryEntry) => {
    if (!entry.fileToken || (entry.expiresAt && entry.expiresAt <= Date.now())) {
      setHistory((prev) => prev.map((h) => (h.id === entry.id ? { ...h, status: "expired" } : h)));
      return;
    }
    const url = buildFileUrl(entry.fileToken, "attachment", true);
    const link = document.createElement("a");
    link.href = url;
    link.download = entry.downloadFilename;
    document.body.appendChild(link);
    link.click();
    link.remove();

    setHistory((prev) =>
      prev.map((h) => (h.id === entry.id ? { ...h, status: "downloaded", fileToken: undefined } : h)),
    );
    setItems((prev) =>
      prev.map((item) =>
        item.result && item.result.fileToken === entry.fileToken
          ? { ...item, stageLabel: "Downloaded · Purged", result: { ...item.result, downloaded: true } }
          : item,
      ),
    );
  }, []);

  const downloadBatchZip = useCallback(async () => {
    const completed = itemsRef.current.filter(
      (x) => x.status === "completed" && x.result?.fileToken && !x.result.downloaded && x.result.expiresAt > Date.now(),
    );
    if (completed.length === 0) return;

    setZipBusy(true);
    setGlobalError("");
    try {
      const tokens = completed.map((x) => x.result!.fileToken);
      const res = await fetch("/api/storage/batch-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tokens,
          deleteAfter: true,
          archiveName: mode === "compress" ? "format-controller-compressed.zip" : "format-controller-converted.zip",
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { detail?: string } | null;
        throw new Error(err?.detail || "Could not create ZIP archive.");
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = mode === "compress" ? "format-controller-compressed.zip" : "format-controller-converted.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      const tokenSet = new Set(tokens);
      setItems((prev) =>
        prev.map((item) =>
          item.result?.fileToken && tokenSet.has(item.result.fileToken)
            ? { ...item, stageLabel: "Downloaded in ZIP · Purged", result: { ...item.result, downloaded: true } }
            : item,
        ),
      );
      setHistory((prev) =>
        prev.map((h) => (h.fileToken && tokenSet.has(h.fileToken) ? { ...h, status: "downloaded", fileToken: undefined } : h)),
      );
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : "Failed to download batch ZIP.");
    } finally {
      setZipBusy(false);
    }
  }, [mode]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    try {
      window.sessionStorage.removeItem(SESSION_HISTORY_KEY);
    } catch {
      // ignore
    }
    void purgeSessionFiles();
  }, []);

  const applyFormatToAll = useCallback(
    (target: string) => {
      if (!target) return;
      setItems((prev) =>
        prev.map((item) => {
          const opts = mode === "compress" ? item.compressOutputs : item.convertOutputs;
          if (item.status === "ready" && opts.some((o) => o.value === target)) {
            return { ...item, targetFormat: target };
          }
          return item;
        }),
      );
    },
    [mode],
  );

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files?.length) {
      void addFiles(event.dataTransfer.files);
    }
  };

  const onInput = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      void addFiles(event.target.files);
      event.target.value = "";
    }
  };

  const activeOp: "convert" | "compress" = mode === "compress" ? "compress" : "convert";
  const singleItem = items.length === 1 ? items[0] : null;
  const isBatch = items.length > 1;
  const readyCount = items.filter((x) => x.status === "ready" && x.targetFormat).length;
  const completedCount = items.filter((x) => x.status === "completed").length;
  const downloadableCompletedCount = items.filter(
    (x) => x.status === "completed" && x.result?.fileToken && !x.result.downloaded && x.result.expiresAt > now,
  ).length;
  const finishedOrFailedCount = items.filter((x) => x.status === "completed" || x.status === "error").length;

  const commonBatchFormats = useMemo(() => {
    if (!isBatch) return [];
    const map = new Map<string, string>();
    for (const item of items) {
      const opts = activeOp === "compress" ? item.compressOutputs : item.convertOutputs;
      for (const o of opts) map.set(o.value, o.label);
    }
    return Array.from(map.entries()).map(([value, label]) => ({ value, label }));
  }, [activeOp, isBatch, items]);

  const previewItem = useMemo(
    () => (previewState ? items.find((x) => x.id === previewState.itemId) ?? null : null),
    [items, previewState],
  );

  const maxMbLabel = session ? Math.round(session.maxUploadBytes / (1024 * 1024)) : 25;

  return (
    <>
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Format Controller home">
          <span className="brand-mark">
            f<span>.</span>
          </span>
          <span>
            format<span className="brand-light">controller</span>
          </span>
        </a>
        <nav className="topbar-right" aria-label="Primary workspace navigation">
          <div className="nav-links">
            <button
              type="button"
              className={`nav-link ${mode === "convert" ? "is-active" : ""}`}
              onClick={() => switchMode("convert")}
            >
              Convert
            </button>
            <button
              type="button"
              className={`nav-link ${mode === "compress" ? "is-active" : ""}`}
              onClick={() => switchMode("compress")}
            >
              Compress
            </button>
            <button
              type="button"
              className={`nav-link ${mode === "history" ? "is-active" : ""}`}
              onClick={() => switchMode("history")}
            >
              History{history.length > 0 ? ` (${history.length})` : ""}
            </button>
          </div>
          <span className="privacy-pill" title="Temporary Vercel Blob storage auto-deletes files after download or expiration">
            <span className="status-dot" /> Files aren’t kept
          </span>
        </nav>
      </header>

      <section className="hero" id="top">
        <div className="eyebrow">
          <span className="eyebrow-line" /> THE LITTLE TOOL THAT GETS IT DONE
        </div>
        <h1>
          Files, meet
          <br />
          <span>their new format.</span>
        </h1>
        <p className="intro">
          Convert or compress images, PDFs, and everyday documents in batches.
          <br className="desktop-break" /> No account, no fuss, temporary files auto-deleted.
        </p>

        <form
          className={`converter-card ${isBatch || mode === "history" || openSettingsId ? "is-expanded" : ""}`}
          onSubmit={processReadyItems}
        >
          <div className="mode-tabs" role="tablist" aria-label="Workspace mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "convert"}
              className={`mode-tab ${mode === "convert" ? "is-active" : ""}`}
              onClick={() => switchMode("convert")}
            >
              Convert
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "compress"}
              className={`mode-tab ${mode === "compress" ? "is-active" : ""}`}
              onClick={() => switchMode("compress")}
            >
              Compress
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "history"}
              className={`mode-tab ${mode === "history" ? "is-active" : ""}`}
              onClick={() => switchMode("history")}
            >
              Session history {history.length > 0 ? `(${history.length})` : ""}
            </button>
          </div>

          {mode === "history" ? (
            <HistoryPanel
              entries={history}
              now={now}
              onDownload={downloadHistoryEntry}
              onClearAll={clearHistory}
            />
          ) : items.length === 0 ? (
            <div
              className={`dropzone ${dragging ? "is-dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <input
                ref={inputRef}
                type="file"
                multiple
                accept={ACCEPTED_EXTENSIONS}
                className="visually-hidden"
                onChange={onInput}
                aria-label="Choose one or more files"
              />
              <div className="upload-icon">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4.5 15.5v3A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5v-3" />
                </svg>
              </div>
              <strong>
                {mode === "compress"
                  ? "Drop images or PDFs to compress"
                  : "Drop one or multiple files right here"}
              </strong>
              <span className="drop-sub">
                or{" "}
                <button
                  className="text-button"
                  type="button"
                  onClick={() => inputRef.current?.click()}
                >
                  browse files
                </button>{" "}
                or paste from clipboard
              </span>
              <span className="file-hint">
                Images · PDF · Markdown · Text · HTML <i /> Up to {maxMbLabel} MB each
              </span>
            </div>
          ) : singleItem ? (
            /* Single-file streamlined view preserving the original clean card feel */
            (() => {
              const opts = activeOp === "compress" ? singleItem.compressOutputs : singleItem.convertOutputs;
              const isSettingsOpen = openSettingsId === singleItem.id;
              const isCompleted = singleItem.status === "completed" && singleItem.result;
              const hasLiveResult = Boolean(isCompleted && !singleItem.result!.downloaded && singleItem.result!.expiresAt > now);

              const infoParts: string[] = [readableSize(singleItem.sizeBytes)];
              if (singleItem.details.width && singleItem.details.height) {
                infoParts.push(`${singleItem.details.width}×${singleItem.details.height}`);
              }
              if (singleItem.details.pageCount) {
                infoParts.push(`${singleItem.details.pageCount}p`);
              }
              if (singleItem.details.durationSeconds !== undefined) {
                infoParts.push(formatDuration(singleItem.details.durationSeconds));
              }
              infoParts.push(singleItem.stageLabel);

              return (
                <div className="single-workspace">
                  <div className="selected-file">
                    {singleItem.category === "image" ? (
                      <img
                        src={singleItem.localPreviewUrl}
                        alt={singleItem.filename}
                        className="file-thumb"
                      />
                    ) : (
                      <div className="file-icon">
                        {extensionOf(singleItem.filename).slice(0, 4).toUpperCase()}
                      </div>
                    )}
                    <div className="file-info">
                      <strong title={singleItem.filename}>{singleItem.filename}</strong>
                      <span>{infoParts.join(" · ")}</span>
                      {singleItem.status === "uploading" && (
                        <div className="progress-track" aria-label="Upload progress">
                          <div
                            className="progress-fill"
                            style={{ width: `${singleItem.uploadProgress}%` }}
                          />
                        </div>
                      )}
                    </div>
                    <div className="item-quick-actions">
                      <button
                        type="button"
                        className="mini-btn"
                        onClick={() =>
                          setPreviewState({
                            itemId: singleItem.id,
                            view: hasLiveResult
                              ? singleItem.category === "image" &&
                                ["png", "jpg", "jpeg", "webp"].includes(singleItem.result!.outputFormat)
                                ? "compare"
                                : "result"
                              : "source",
                          })
                        }
                      >
                        {hasLiveResult && singleItem.category === "image" ? "Compare" : "Preview"}
                      </button>
                      <button
                        type="button"
                        className="remove-button"
                        onClick={() => removeItem(singleItem.id)}
                        aria-label="Remove selected file"
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  {singleItem.error && (
                    <div className="item-error-row" role="alert">
                      <p className="error-message">{singleItem.error}</p>
                      {singleItem.status === "error" && (
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => void retryItem(singleItem)}
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {isCompleted && singleItem.result ? (
                    <div className="result-banner">
                      <div className="result-metrics">
                        <strong>{singleItem.result.downloadFilename}</strong>
                        <span>
                          {readableSize(singleItem.result.originalSize)} →{" "}
                          {readableSize(singleItem.result.outputSize)}
                          {singleItem.result.savedBytes > 0
                            ? ` · ${singleItem.result.savedPercent}% smaller`
                            : ""}
                          {singleItem.result.details.note ? ` · ${singleItem.result.details.note}` : ""}
                        </span>
                      </div>
                      <div className="result-actions">
                        {hasLiveResult ? (
                          <>
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() =>
                                setPreviewState({
                                  itemId: singleItem.id,
                                  view:
                                    singleItem.category === "image" &&
                                    ["png", "jpg", "jpeg", "webp"].includes(singleItem.result!.outputFormat)
                                      ? "compare"
                                      : "result",
                                })
                              }
                            >
                              {singleItem.category === "image" ? "Before / After" : "Preview"}
                            </button>
                            <button
                              type="button"
                              className="convert-button result-download-btn"
                              onClick={() => downloadSingleResult(singleItem, false)}
                            >
                              Download {singleItem.result.outputFormat.toUpperCase()} ↗
                            </button>
                          </>
                        ) : (
                          <button type="button" className="mini-btn" onClick={clearQueue}>
                            Convert another file
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    opts.length > 0 &&
                    singleItem.status !== "uploading" &&
                    singleItem.status !== "validating" &&
                    singleItem.status !== "preview-only" && (
                      <>
                        <div className="convert-row">
                          <div className="format-control">
                            <label htmlFor="target-format">
                              {activeOp === "compress" ? "OUTPUT" : "CONVERT TO"}
                            </label>
                            <div className="select-wrap">
                              <select
                                id="target-format"
                                value={singleItem.targetFormat}
                                onChange={(e) => updateItem(singleItem.id, { targetFormat: e.target.value })}
                                disabled={singleItem.status === "processing"}
                              >
                                {opts.map((f) => (
                                  <option key={f.value} value={f.value}>
                                    {f.label}
                                  </option>
                                ))}
                              </select>
                              <span aria-hidden="true">⌄</span>
                            </div>
                          </div>

                          <button
                            type="button"
                            className={`mini-btn settings-toggle ${isSettingsOpen ? "is-open" : ""}`}
                            onClick={() => setOpenSettingsId(isSettingsOpen ? null : singleItem.id)}
                          >
                            Settings
                          </button>

                          <button
                            className="convert-button"
                            type="submit"
                            disabled={singleItem.status !== "ready" || !singleItem.targetFormat || batchBusy}
                          >
                            {singleItem.status === "processing" ? (
                              <>
                                <span className="spinner" /> {activeOp === "compress" ? "Compressing" : "Converting"}
                              </>
                            ) : (
                              <>
                                {activeOp === "compress" ? "Compress file" : "Convert file"}{" "}
                                <span aria-hidden="true">↗</span>
                              </>
                            )}
                          </button>
                        </div>

                        {isSettingsOpen && (
                          <SettingsPanel
                            mode={activeOp}
                            item={singleItem}
                            capabilities={session?.capabilities ?? null}
                            onChange={(next) => updateItem(singleItem.id, { settings: next })}
                          />
                        )}
                      </>
                    )
                  )}

                  <div className="queue-subbar">
                    <input
                      ref={addMoreInputRef}
                      type="file"
                      multiple
                      accept={ACCEPTED_EXTENSIONS}
                      className="visually-hidden"
                      onChange={onInput}
                    />
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => addMoreInputRef.current?.click()}
                    >
                      + Add more files for batch
                    </button>
                    <button type="button" className="text-button subtle-link" onClick={clearQueue}>
                      Clear
                    </button>
                  </div>
                </div>
              );
            })()
          ) : (
            /* Batch Queue View (2+ files) */
            <div
              className={`batch-workspace ${dragging ? "is-dragging" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <div className="batch-header">
                <div className="batch-summary">
                  <strong>
                    {items.length} files in queue · {completedCount}/{items.length} {activeOp === "compress" ? "compressed" : "converted"}
                  </strong>
                  <div className="progress-track is-batch" aria-label="Overall batch progress">
                    <div
                      className="progress-fill"
                      style={{
                        width: `${items.length > 0 ? Math.round((finishedOrFailedCount / items.length) * 100) : 0}%`,
                      }}
                    />
                  </div>
                </div>
                <div className="batch-header-actions">
                  {commonBatchFormats.length > 0 && readyCount > 1 && (
                    <select
                      aria-label="Apply output format to compatible queued files"
                      className="mini-select"
                      defaultValue=""
                      onChange={(e) => {
                        applyFormatToAll(e.target.value);
                        e.target.value = "";
                      }}
                    >
                      <option value="" disabled>
                        Apply to all…
                      </option>
                      {commonBatchFormats.map((f) => (
                        <option key={f.value} value={f.value}>
                          All → {f.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    ref={addMoreInputRef}
                    type="file"
                    multiple
                    accept={ACCEPTED_EXTENSIONS}
                    className="visually-hidden"
                    onChange={onInput}
                  />
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => addMoreInputRef.current?.click()}
                  >
                    + Add files
                  </button>
                  <button type="button" className="mini-btn" onClick={clearQueue}>
                    Clear
                  </button>
                </div>
              </div>

              <ul className="batch-list">
                {items.map((item) => {
                  const opts = activeOp === "compress" ? item.compressOutputs : item.convertOutputs;
                  const isSettingsOpen = openSettingsId === item.id;
                  const hasLiveResult = Boolean(
                    item.status === "completed" &&
                      item.result?.fileToken &&
                      !item.result.downloaded &&
                      item.result.expiresAt > now,
                  );

                  return (
                    <li key={item.id} className="batch-item">
                      <div className="batch-row">
                        {item.category === "image" ? (
                          <img src={item.localPreviewUrl} alt={item.filename} className="file-thumb is-sm" />
                        ) : (
                          <div className="file-icon is-sm">
                            {extensionOf(item.filename).slice(0, 4).toUpperCase()}
                          </div>
                        )}

                        <div className="batch-info">
                          <strong title={item.filename}>{item.filename}</strong>
                          <span>
                            {readableSize(item.sizeBytes)}
                            {item.result
                              ? ` → ${readableSize(item.result.outputSize)}${
                                  item.result.savedPercent > 0 ? ` (−${item.result.savedPercent}%)` : ""
                                }`
                              : item.details.width && item.details.height
                                ? ` · ${item.details.width}×${item.details.height}`
                                : item.details.pageCount
                                  ? ` · ${item.details.pageCount}p`
                                  : ""}
                            {" · "}
                            {item.stageLabel}
                          </span>
                          {item.status === "uploading" && (
                            <div className="progress-track">
                              <div className="progress-fill" style={{ width: `${item.uploadProgress}%` }} />
                            </div>
                          )}
                          {item.error && <p className="batch-error">{item.error}</p>}
                        </div>

                        <div className="batch-controls">
                          {opts.length > 0 && item.status === "ready" && (
                            <>
                              <select
                                aria-label={`Target format for ${item.filename}`}
                                className="mini-select"
                                value={item.targetFormat}
                                onChange={(e) => updateItem(item.id, { targetFormat: e.target.value })}
                              >
                                {opts.map((f) => (
                                  <option key={f.value} value={f.value}>
                                    {f.label}
                                  </option>
                                ))}
                              </select>
                              <button
                                type="button"
                                className={`mini-btn ${isSettingsOpen ? "is-open" : ""}`}
                                onClick={() => setOpenSettingsId(isSettingsOpen ? null : item.id)}
                                aria-label={`Settings for ${item.filename}`}
                              >
                                ⚙
                              </button>
                            </>
                          )}

                          <button
                            type="button"
                            className="mini-btn"
                            onClick={() =>
                              setPreviewState({
                                itemId: item.id,
                                view: hasLiveResult ? "result" : "source",
                              })
                            }
                          >
                            Preview
                          </button>

                          {hasLiveResult && (
                            <button
                              type="button"
                              className="mini-btn is-primary"
                              onClick={() => downloadSingleResult(item, true)}
                            >
                              Download
                            </button>
                          )}

                          {item.status === "error" && (
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() => void retryItem(item)}
                            >
                              Retry
                            </button>
                          )}

                          <button
                            type="button"
                            className="remove-button is-sm"
                            onClick={() => removeItem(item.id)}
                            aria-label={`Remove ${item.filename}`}
                          >
                            ×
                          </button>
                        </div>
                      </div>

                      {isSettingsOpen && item.status === "ready" && (
                        <SettingsPanel
                          mode={activeOp}
                          item={item}
                          capabilities={session?.capabilities ?? null}
                          onChange={(next) => updateItem(item.id, { settings: next })}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>

              <div className="batch-actions-footer">
                {readyCount > 0 && (
                  <button
                    className="convert-button"
                    type="submit"
                    disabled={batchBusy}
                  >
                    {batchBusy ? (
                      <>
                        <span className="spinner" />{" "}
                        {activeOp === "compress" ? "Compressing batch…" : "Converting batch…"}
                      </>
                    ) : (
                      <>
                        {activeOp === "compress"
                          ? `Compress ${readyCount} ${readyCount === 1 ? "file" : "files"}`
                          : `Convert ${readyCount} ${readyCount === 1 ? "file" : "files"}`}{" "}
                        <span aria-hidden="true">↗</span>
                      </>
                    )}
                  </button>
                )}

                {downloadableCompletedCount > 0 && (
                  <button
                    type="button"
                    className="convert-button is-secondary"
                    disabled={zipBusy}
                    onClick={() => void downloadBatchZip()}
                  >
                    {zipBusy ? (
                      <>
                        <span className="spinner" /> Building ZIP…
                      </>
                    ) : (
                      `Download all as ZIP (${downloadableCompletedCount})`
                    )}
                  </button>
                )}
              </div>
            </div>
          )}

          {globalError && (
            <p className="error-message" role="alert">
              {globalError}
            </p>
          )}

          <div className="card-footer">
            <span>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 1.5 13 3v4.2c0 3.1-2 5.6-5 7.3-3-1.7-5-4.2-5-7.3V3l5-1.5Z" />
                <path d="m5.8 7.8 1.5 1.5 3-3.1" />
              </svg>{" "}
              Processed temporarily, auto-deleted after download or 15 min
            </span>
            <span>IMAGES · DOCUMENTS · PDF · BATCH ZIP</span>
          </div>
        </form>

        <div className="steps">
          <div className="step">
            <span className="step-number">01</span>
            <div>
              <strong>Drop them in</strong>
              <span>Single or batch files</span>
            </div>
          </div>
          <span className="step-connector" />
          <div className="step">
            <span className="step-number">02</span>
            <div>
              <strong>Pick format &amp; tune</strong>
              <span>Preview &amp; adjust settings</span>
            </div>
          </div>
          <span className="step-connector" />
          <div className="step">
            <span className="step-number">03</span>
            <div>
              <strong>Take them with you</strong>
              <span>Individual or ZIP download</span>
            </div>
          </div>
        </div>
      </section>

      <FilePreviewModal
        item={previewItem}
        initialView={previewState?.view ?? "source"}
        onClose={() => setPreviewState(null)}
        onDownloadResult={(item) => downloadSingleResult(item, isBatch)}
      />

      <footer>
        <span>© 2026 Format Controller</span>
        <span>Simple tools. Temporary Blob storage, zero permanent retention.</span>
      </footer>
    </>
  );
}
