import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { buildSignedBackendUrls, deleteTempBlobs } from "@/lib/blob-store";
import {
  checkRateLimit,
  getRequestClientKey,
  isPathnameOwnedBySession,
  readSessionFromCookies,
  sanitizeLeafName,
  signFileToken,
} from "@/lib/security";
import { getBackendBaseUrl, getInternalSecret, getTempTtlMs } from "@/lib/storage-config";

export const runtime = "nodejs";
export const maxDuration = 60;

type ProcessRequestBody = {
  sourcePathname?: string;
  filename?: string;
  operation?: "convert" | "compress";
  targetFormat?: string;
  preset?: string;
  settings?: Record<string, unknown>;
  keepSource?: boolean;
};

export async function POST(request: Request) {
  const rate = checkRateLimit(`process:${getRequestClientKey(request)}`, 40, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { detail: "Too many conversion requests. Please wait a moment." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
    );
  }

  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ detail: "Missing or expired session. Please refresh and try again." }, { status: 401 });
  }

  let body: ProcessRequestBody;
  try {
    body = (await request.json()) as ProcessRequestBody;
  } catch {
    return NextResponse.json({ detail: "Invalid JSON payload." }, { status: 400 });
  }

  const sourcePathname = body.sourcePathname?.trim() ?? "";
  const filename = sanitizeLeafName(body.filename || "file");
  const operation = body.operation === "compress" ? "compress" : "convert";
  const targetFormat = (body.targetFormat || "auto").trim().toLowerCase();
  const preset = (body.preset || "balanced").trim().toLowerCase();
  const deleteSource = body.keepSource !== true;

  if (!sourcePathname || !isPathnameOwnedBySession(sourcePathname, session.sessionHash)) {
    return NextResponse.json({ detail: "Unauthorized or invalid source file reference." }, { status: 403 });
  }

  const internalSecret = getInternalSecret();
  if (!internalSecret) {
    if (deleteSource) await deleteTempBlobs(sourcePathname).catch(() => {});
    return NextResponse.json(
      { detail: "Server secret configuration is missing (set SESSION_SECRET or BLOB_READ_WRITE_TOKEN)." },
      { status: 503 },
    );
  }

  const ttlMs = getTempTtlMs();
  const expiresAt = Date.now() + ttlMs;
  const jobId = crypto.randomUUID();
  const stem = filename.replace(/\.[^.]+$/, "") || "converted-file";
  const outputPathPrefix = `fc-temp/${session.sessionHash}/out/exp-${expiresAt}/${jobId}`;
  const suffixTag = operation === "compress" ? "-compressed" : "";

  const candidateExt = targetFormat === "auto" ? filename.split(".").pop()?.toLowerCase() || "bin" : targetFormat === "jpeg" ? "jpg" : targetFormat;
  const candidateOutputPathnames: Record<string, string> = {
    default: `${outputPathPrefix}/${stem}${suffixTag}.${candidateExt}`,
    [candidateExt]: `${outputPathPrefix}/${stem}${suffixTag}.${candidateExt}`,
  };
  if (candidateExt === "png" || candidateExt === "jpg") {
    candidateOutputPathnames.zip = `${outputPathPrefix}/${stem}${suffixTag}.zip`;
  }
  if (operation === "compress") {
    for (const ext of ["png", "jpg", "webp", "pdf"]) {
      candidateOutputPathnames[ext] = `${outputPathPrefix}/${stem}${suffixTag}.${ext}`;
    }
  }

  try {
    const oidcToken = request.headers.get("x-vercel-oidc-token");
    const signedUrls = await buildSignedBackendUrls({
      requestUrl: request.url,
      sourcePathname,
      candidateOutputPathnames,
      oidcToken,
    });

    const backendBase = getBackendBaseUrl(request.url);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Internal-Auth": internalSecret,
    };
    if (oidcToken) headers["x-vercel-oidc-token"] = oidcToken;
    const cookie = request.headers.get("cookie");
    if (cookie) headers.cookie = cookie;

    const resp = await fetch(`${backendBase}/api/process-blob`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        filename,
        operation,
        targetFormat,
        preset,
        settings: body.settings ?? {},
        sourcePathname,
        sourceUrl: signedUrls.sourceUrl,
        outputPathPrefix,
        outputPutUrls: signedUrls.outputPutUrls,
        storageMode: signedUrls.storageMode,
        blobAccess: signedUrls.blobAccess,
        deleteSource,
        deleteUrl: signedUrls.deleteUrl,
      }),
      signal: AbortSignal.timeout(55_000),
    });

    if (!resp.ok) {
      const errData = (await resp.json().catch(() => null)) as { detail?: string } | null;
      return NextResponse.json(
        { detail: errData?.detail || "Conversion failed. Please try another file or setting." },
        { status: resp.status },
      );
    }

    const result = (await resp.json()) as {
      originalFilename: string;
      downloadFilename: string;
      sourceFormat: string;
      outputFormat: string;
      contentType: string;
      originalSize: number;
      outputSize: number;
      savedBytes: number;
      savedPercent: number;
      outputPathname: string;
      details: Record<string, unknown>;
    };

    const fileToken = signFileToken({
      sid: session.sid,
      pathname: result.outputPathname,
      filename: result.downloadFilename,
      contentType: result.contentType,
      size: result.outputSize,
      exp: expiresAt,
      kind: "output",
    });

    return NextResponse.json({
      ...result,
      fileToken,
      expiresAt,
    });
  } catch (error) {
    return NextResponse.json(
      {
        detail:
          error instanceof Error && error.name === "TimeoutError"
            ? "Processing timed out. Try reducing page count or image size."
            : error instanceof Error
              ? error.message
              : "Could not process the file.",
      },
      { status: 500 },
    );
  } finally {
    if (deleteSource) {
      await deleteTempBlobs(sourcePathname).catch(() => {});
    }
  }
}
