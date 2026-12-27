export type StorageMode = "vercel-token" | "vercel-presigned" | "local-dev" | "unconfigured";

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isVercelRuntime(): boolean {
  return process.env.VERCEL === "1";
}

export function getStorageMode(): StorageMode {
  if (process.env.BLOB_READ_WRITE_TOKEN?.trim()) {
    return "vercel-token";
  }
  if (process.env.BLOB_STORE_ID?.trim()) {
    return "vercel-presigned";
  }
  if (!isVercelRuntime() && (process.env.NODE_ENV !== "production" || process.env.ALLOW_LOCAL_TEMP_STORAGE === "1")) {
    return "local-dev";
  }
  return "unconfigured";
}

export function getBlobAccess(): "public" | "private" {
  const raw = process.env.VERCEL_BLOB_ACCESS?.trim().toLowerCase();
  return raw === "public" ? "public" : "private";
}

export function getTempTtlMs(): number {
  return positiveIntEnv("TEMP_FILE_TTL_SECONDS", 900) * 1000;
}

export function getMaxUploadBytes(): number {
  return positiveIntEnv("MAX_UPLOAD_MB", 25) * 1024 * 1024;
}

export function getMaxBatchFiles(): number {
  return positiveIntEnv("MAX_BATCH_FILES", 12);
}

export function getSessionSecret(): string {
  const candidates = [
    process.env.SESSION_SECRET,
    process.env.INTERNAL_API_SECRET,
    process.env.BLOB_READ_WRITE_TOKEN,
    process.env.CRON_SECRET,
  ];
  for (const val of candidates) {
    if (val?.trim()) return val.trim();
  }
  if (!isVercelRuntime() && process.env.NODE_ENV !== "production") {
    return "fc-local-dev-session-secret";
  }
  return "";
}

export function getInternalSecret(): string {
  const candidates = [
    process.env.INTERNAL_API_SECRET,
    process.env.SESSION_SECRET,
    process.env.BLOB_READ_WRITE_TOKEN,
    process.env.CRON_SECRET,
  ];
  for (const val of candidates) {
    if (val?.trim()) return val.trim();
  }
  if (!isVercelRuntime() && process.env.NODE_ENV !== "production") {
    return "fc-local-dev-internal-secret";
  }
  return "";
}

export function getBackendBaseUrl(requestUrl: string): string {
  const explicit = process.env.FASTAPI_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  if (isVercelRuntime()) {
    return new URL(requestUrl).origin;
  }
  return "http://127.0.0.1:8001";
}
