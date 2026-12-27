import { del, get, head, issueSignedToken, list, presignUrl, put } from "@vercel/blob";
import { getBlobAccess, getInternalSecret, getStorageMode, getTempTtlMs } from "./storage-config";
import { localDelete, localGetStream, localHead, localList, localPut } from "./local-temp-store";
import { sanitizeLeafName } from "./security";

export interface StoredBlobStream {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
  size: number;
  pathname: string;
}

export function buildTempPathname(
  sessionHash: string,
  kind: "in" | "out",
  filename: string,
  ttlMs = getTempTtlMs(),
): string {
  const exp = Date.now() + ttlMs;
  const id = crypto.randomUUID();
  const safe = sanitizeLeafName(filename);
  return `fc-temp/${sessionHash}/${kind}/exp-${exp}/${id}-${safe}`;
}

export function parseExpiryFromPathname(pathname: string): number | null {
  const match = pathname.match(/\/exp-(\d{10,16})\//);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function getBlobStream(pathname: string): Promise<StoredBlobStream | null> {
  const mode = getStorageMode();
  if (mode === "local-dev") {
    const found = await localGetStream(pathname);
    if (!found) return null;
    return {
      stream: found.stream,
      contentType: found.meta.contentType,
      size: found.meta.size,
      pathname: found.meta.pathname,
    };
  }
  if (mode === "unconfigured") {
    throw new Error("Vercel Blob is not configured.");
  }

  try {
    const result = await get(pathname, { access: getBlobAccess(), useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) {
      return null;
    }
    return {
      stream: result.stream,
      contentType: result.blob.contentType || "application/octet-stream",
      size: result.blob.size,
      pathname: result.blob.pathname,
    };
  } catch {
    return null;
  }
}

export async function headTempBlob(pathname: string): Promise<{ pathname: string; size: number; contentType: string; uploadedAt: Date } | null> {
  const mode = getStorageMode();
  if (mode === "local-dev") {
    const meta = await localHead(pathname);
    if (!meta) return null;
    return { ...meta, uploadedAt: new Date(meta.uploadedAt) };
  }
  if (mode === "unconfigured") {
    throw new Error("Vercel Blob is not configured.");
  }
  try {
    const info = await head(pathname);
    return {
      pathname: info.pathname,
      size: info.size,
      contentType: info.contentType,
      uploadedAt: info.uploadedAt,
    };
  } catch {
    return null;
  }
}

export async function deleteTempBlobs(pathnamesOrUrls: string | string[]): Promise<void> {
  const items = (Array.isArray(pathnamesOrUrls) ? pathnamesOrUrls : [pathnamesOrUrls]).filter(Boolean);
  if (items.length === 0) return;

  const mode = getStorageMode();
  if (mode === "local-dev") {
    await localDelete(items);
    return;
  }
  if (mode === "unconfigured") return;

  for (let i = 0; i < items.length; i += 500) {
    const chunk = items.slice(i, i + 500);
    await del(chunk);
  }
}

export async function putTempBlob(pathname: string, body: Buffer | Uint8Array, contentType: string) {
  const mode = getStorageMode();
  if (mode === "local-dev") {
    const meta = await localPut(pathname, body, contentType);
    return { pathname: meta.pathname, url: "", contentType: meta.contentType };
  }
  if (mode === "unconfigured") {
    throw new Error("Vercel Blob is not configured.");
  }
  const uploaded = await put(pathname, Buffer.from(body), {
    access: getBlobAccess(),
    contentType,
    addRandomSuffix: true,
    cacheControlMaxAge: 900,
  });
  return { pathname: uploaded.pathname, url: uploaded.url, contentType: uploaded.contentType };
}

export async function buildSignedBackendUrls(params: {
  requestUrl: string;
  sourcePathname: string;
  candidateOutputPathnames?: Record<string, string>;
  oidcToken?: string | null;
}) {
  const mode = getStorageMode();
  const access = getBlobAccess();
  const origin = new URL(params.requestUrl).origin;

  if (mode === "local-dev") {
    const secret = getInternalSecret();
    const q = new URLSearchParams({ pathname: params.sourcePathname, auth: secret });
    const sourceUrl = `${origin}/api/storage/local-object?${q.toString()}`;
    const deleteUrl = sourceUrl;
    const outputPutUrls: Record<string, string> = {};
    for (const [ext, outPath] of Object.entries(params.candidateOutputPathnames ?? {})) {
      const oq = new URLSearchParams({ pathname: outPath, auth: secret });
      outputPutUrls[ext] = `${origin}/api/storage/local-object?${oq.toString()}`;
    }
    return {
      storageMode: "local-dev" as const,
      blobAccess: access,
      sourceUrl,
      deleteUrl,
      outputPutUrls,
    };
  }

  if (mode === "unconfigured") {
    throw new Error("Vercel Blob is not configured (missing BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID).");
  }

  const validUntil = Date.now() + 180_000;
  const oidcOption = params.oidcToken ? { oidcToken: params.oidcToken } : {};

  const getToken = await issueSignedToken({
    pathname: params.sourcePathname,
    operations: ["get"],
    validUntil,
    ...oidcOption,
  });
  const { presignedUrl: sourceUrl } = await presignUrl(getToken, {
    operation: "get",
    pathname: params.sourcePathname,
    access,
    validUntil,
    useCache: false,
  });

  const outputPutUrls: Record<string, string> = {};
  const candidates = params.candidateOutputPathnames ?? {};
  if (Object.keys(candidates).length > 0) {
    const putToken = await issueSignedToken({
      pathname: "*",
      operations: ["put"],
      validUntil,
      ...oidcOption,
    });
    for (const [ext, outPath] of Object.entries(candidates)) {
      const { presignedUrl } = await presignUrl(putToken, {
        operation: "put",
        pathname: outPath,
        access,
        validUntil,
        addRandomSuffix: true,
        cacheControlMaxAge: 900,
      });
      outputPutUrls[ext] = presignedUrl;
    }
  }

  return {
    storageMode: "vercel-blob" as const,
    blobAccess: access,
    sourceUrl,
    deleteUrl: undefined,
    outputPutUrls,
  };
}

export async function sweepExpiredTempBlobs(prefix = "fc-temp/", maxScan = 500): Promise<{ scanned: number; deleted: number }> {
  const mode = getStorageMode();
  const now = Date.now();
  const ttlMs = getTempTtlMs();

  if (mode === "local-dev") {
    const items = await localList(prefix);
    const expired = items.filter((item) => {
      const exp = parseExpiryFromPathname(item.pathname);
      if (exp !== null) return exp <= now;
      return now - new Date(item.uploadedAt).getTime() > ttlMs;
    });
    if (expired.length > 0) {
      await localDelete(expired.map((x) => x.pathname));
    }
    return { scanned: items.length, deleted: expired.length };
  }

  if (mode === "unconfigured") {
    return { scanned: 0, deleted: 0 };
  }

  let cursor: string | undefined;
  let scanned = 0;
  const toDelete: string[] = [];

  do {
    const page = await list({ prefix, limit: Math.min(250, maxScan - scanned), cursor });
    scanned += page.blobs.length;
    for (const item of page.blobs) {
      const exp = parseExpiryFromPathname(item.pathname);
      const isExpired = exp !== null ? exp <= now : now - item.uploadedAt.getTime() > ttlMs;
      if (isExpired) {
        toDelete.push(item.pathname);
      }
    }
    cursor = page.hasMore && scanned < maxScan ? page.cursor : undefined;
  } while (cursor);

  if (toDelete.length > 0) {
    await deleteTempBlobs(toDelete);
  }
  return { scanned, deleted: toDelete.length };
}

export async function purgeSessionBlobs(sessionHash: string): Promise<number> {
  const prefix = `fc-temp/${sessionHash}/`;
  const mode = getStorageMode();
  if (mode === "local-dev") {
    const items = await localList(prefix);
    if (items.length > 0) await localDelete(items.map((x) => x.pathname));
    return items.length;
  }
  if (mode === "unconfigured") return 0;

  let cursor: string | undefined;
  const targets: string[] = [];
  do {
    const page = await list({ prefix, limit: 500, cursor });
    for (const item of page.blobs) targets.push(item.pathname);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  if (targets.length > 0) {
    await deleteTempBlobs(targets);
  }
  return targets.length;
}
