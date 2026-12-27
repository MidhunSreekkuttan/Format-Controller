import { upload, uploadPresigned } from "@vercel/blob/client";
import type { FileDetails, FormatOption, ProcessedResult, SessionInfo } from "./converter-types";

export interface UploadedAndInspected {
  pathname: string;
  sourceToken?: string;
  filename: string;
  source: string;
  detectedFormat: string;
  category: "image" | "pdf" | "document" | "video" | "audio";
  sizeBytes: number;
  mimeType: string;
  details: FileDetails;
  outputs: FormatOption[];
  compressionOutputs: FormatOption[];
}

export function readableSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(2).replace(/\.00$/, "")} MB`;
}

export function sanitizeClientLeaf(name: string): string {
  const leaf = name.replace(/\\/g, "/").split("/").pop() ?? "file";
  return leaf.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "") || "file";
}

export async function fetchSessionInfo(): Promise<SessionInfo> {
  const res = await fetch("/api/storage/session", { cache: "no-store" });
  const payload = (await res.json().catch(() => null)) as SessionInfo & { detail?: string } | null;
  if (!res.ok || !payload) {
    throw new Error(payload?.detail || "Could not initialize converter session.");
  }
  return payload;
}

function uploadLocalWithProgress(
  file: File,
  onProgress: (pct: number) => void,
): Promise<{ pathname: string; url: string; contentType: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/storage/upload-local");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText || "{}");
        if (xhr.status >= 200 && xhr.status < 300 && data.pathname) {
          onProgress(100);
          resolve(data);
        } else {
          reject(new Error(data.detail || "Upload failed."));
        }
      } catch {
        reject(new Error("Upload failed."));
      }
    };
    xhr.onerror = () => reject(new Error("Network error while uploading file."));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
}

export async function uploadTempFile(
  file: File,
  session: SessionInfo,
  onProgress: (pct: number) => void,
): Promise<{ pathname: string; url: string }> {
  if (session.storageMode === "unconfigured") {
    throw new Error("Vercel Blob is not configured on this deployment.");
  }

  if (session.storageMode === "local-dev") {
    return uploadLocalWithProgress(file, onProgress);
  }

  const exp = Date.now() + session.tempTtlSeconds * 1000;
  const uid = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const pathname = `fc-temp/${session.sessionPrefix}/in/exp-${exp}/${uid}-${sanitizeClientLeaf(file.name)}`;

  const uploader = session.storageMode === "vercel-presigned" ? uploadPresigned : upload;
  const blob = await uploader(pathname, file, {
    access: session.blobAccess,
    handleUploadUrl: "/api/storage/upload",
    multipart: file.size > 16 * 1024 * 1024,
    onUploadProgress: (evt) => {
      onProgress(Math.min(100, Math.round(evt.percentage)));
    },
  });
  onProgress(100);
  return { pathname: blob.pathname, url: blob.url };
}

export async function inspectTempFile(pathname: string, filename: string): Promise<UploadedAndInspected> {
  const res = await fetch("/api/storage/inspect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pathname, filename, deleteOnInvalid: true }),
  });
  const data = (await res.json().catch(() => null)) as (UploadedAndInspected & { detail?: string }) | null;
  if (!res.ok || !data) {
    throw new Error(data?.detail || "File validation failed.");
  }
  return { ...data, pathname };
}

export async function processTempFile(params: {
  sourcePathname: string;
  filename: string;
  operation: "convert" | "compress";
  targetFormat: string;
  preset: string;
  settings: Record<string, unknown>;
  keepSource?: boolean;
}): Promise<ProcessedResult> {
  const res = await fetch("/api/storage/process", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => null)) as (ProcessedResult & { detail?: string }) | null;
  if (!res.ok || !data) {
    throw new Error(data?.detail || "Processing failed. Please try again.");
  }
  return data;
}

export async function deleteTempFiles(input: { tokens?: string[]; pathnames?: string[] }): Promise<void> {
  await fetch("/api/storage/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }).catch(() => {});
}

export async function purgeSessionFiles(): Promise<void> {
  await fetch("/api/storage/cleanup-session", { method: "POST" }).catch(() => {});
}

export function buildFileUrl(token: string, disposition: "inline" | "attachment", deleteAfter = false): string {
  const q = new URLSearchParams({
    token,
    disposition,
    ...(disposition === "attachment" && deleteAfter ? { deleteAfter: "1" } : {}),
  });
  return `/api/storage/file?${q.toString()}`;
}

export async function extractClientMediaMeta(file: File): Promise<{ width?: number; height?: number; durationSeconds?: number }> {
  const url = URL.createObjectURL(file);
  try {
    if (file.type.startsWith("image/")) {
      return await new Promise((resolve) => {
        const img = new window.Image();
        img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
        img.onerror = () => resolve({});
        img.src = url;
      });
    }
    if (file.type.startsWith("video/")) {
      return await new Promise((resolve) => {
        const video = document.createElement("video");
        video.preload = "metadata";
        video.onloadedmetadata = () =>
          resolve({
            width: video.videoWidth || undefined,
            height: video.videoHeight || undefined,
            durationSeconds: Number.isFinite(video.duration) ? Math.round(video.duration * 10) / 10 : undefined,
          });
        video.onerror = () => resolve({});
        video.src = url;
      });
    }
    if (file.type.startsWith("audio/")) {
      return await new Promise((resolve) => {
        const audio = document.createElement("audio");
        audio.preload = "metadata";
        audio.onloadedmetadata = () =>
          resolve({
            durationSeconds: Number.isFinite(audio.duration) ? Math.round(audio.duration * 10) / 10 : undefined,
          });
        audio.onerror = () => resolve({});
        audio.src = url;
      });
    }
    return {};
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return "";
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}
