import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

const ROOT = path.resolve(/*turbopackIgnore: true*/ process.cwd(), ".tmp", "fc-blobs");

export interface LocalBlobMeta {
  pathname: string;
  contentType: string;
  size: number;
  uploadedAt: string;
}

function resolveSafePath(pathname: string): { filePath: string; metaPath: string } {
  const clean = pathname.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("..")) {
    throw new Error("Invalid local blob pathname.");
  }
  const filePath = path.resolve(/*turbopackIgnore: true*/ ROOT, clean);
  if (!filePath.startsWith(ROOT + path.sep)) {
    throw new Error("Path traversal rejected.");
  }
  return { filePath, metaPath: `${filePath}.meta.json` };
}

export async function localPut(pathname: string, data: Buffer | Uint8Array, contentType: string): Promise<LocalBlobMeta> {
  const { filePath, metaPath } = resolveSafePath(pathname);
  await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(filePath), { recursive: true });
  await fs.writeFile(/*turbopackIgnore: true*/ filePath, data);
  const meta: LocalBlobMeta = {
    pathname,
    contentType: contentType || "application/octet-stream",
    size: data.byteLength,
    uploadedAt: new Date().toISOString(),
  };
  await fs.writeFile(/*turbopackIgnore: true*/ metaPath, JSON.stringify(meta), "utf8");
  return meta;
}

export async function localHead(pathname: string): Promise<LocalBlobMeta | null> {
  const { filePath, metaPath } = resolveSafePath(pathname);
  try {
    const stat = await fs.stat(/*turbopackIgnore: true*/ filePath);
    let contentType = "application/octet-stream";
    let uploadedAt = stat.mtime.toISOString();
    try {
      const parsed = JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ metaPath, "utf8")) as LocalBlobMeta;
      contentType = parsed.contentType || contentType;
      uploadedAt = parsed.uploadedAt || uploadedAt;
    } catch {
      // ignore missing meta sidecar
    }
    return { pathname, contentType, size: stat.size, uploadedAt };
  } catch {
    return null;
  }
}

export async function localGetStream(pathname: string): Promise<{ stream: ReadableStream<Uint8Array>; meta: LocalBlobMeta } | null> {
  const meta = await localHead(pathname);
  if (!meta) return null;
  const { filePath } = resolveSafePath(pathname);
  const nodeStream = createReadStream(/*turbopackIgnore: true*/ filePath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
  return { stream: webStream, meta };
}

export async function localDelete(pathnames: string | string[]): Promise<void> {
  const list = Array.isArray(pathnames) ? pathnames : [pathnames];
  for (const p of list) {
    try {
      const { filePath, metaPath } = resolveSafePath(p);
      await fs.rm(/*turbopackIgnore: true*/ filePath, { force: true });
      await fs.rm(/*turbopackIgnore: true*/ metaPath, { force: true });
    } catch {
      // ignore
    }
  }
}

async function walkDir(dir: string, results: LocalBlobMeta[]): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(full, results);
    } else if (!entry.name.endsWith(".meta.json")) {
      const rel = path.relative(ROOT, full).replace(/\\/g, "/");
      const meta = await localHead(rel);
      if (meta) results.push(meta);
    }
  }
}

export async function localList(prefix: string): Promise<LocalBlobMeta[]> {
  const results: LocalBlobMeta[] = [];
  await walkDir(ROOT, results);
  const cleanPrefix = prefix.replace(/^\/+/, "");
  return results.filter((m) => m.pathname.startsWith(cleanPrefix));
}
