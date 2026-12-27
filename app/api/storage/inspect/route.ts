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

export async function POST(request: Request) {
  const rate = checkRateLimit(`inspect:${getRequestClientKey(request)}`, 60, 60_000);
  if (!rate.allowed) {
    return NextResponse.json({ detail: "Too many requests. Please wait a moment." }, { status: 429 });
  }

  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ detail: "Missing or expired session. Please refresh and try again." }, { status: 401 });
  }

  let body: { pathname?: string; filename?: string; deleteOnInvalid?: boolean };
  try {
    body = (await request.json()) as { pathname?: string; filename?: string; deleteOnInvalid?: boolean };
  } catch {
    return NextResponse.json({ detail: "Invalid JSON request body." }, { status: 400 });
  }

  const pathname = body.pathname?.trim() ?? "";
  const filename = sanitizeLeafName(body.filename || "file");
  if (!pathname || !isPathnameOwnedBySession(pathname, session.sessionHash)) {
    return NextResponse.json({ detail: "Unauthorized or invalid temporary file path." }, { status: 403 });
  }

  const internalSecret = getInternalSecret();
  if (!internalSecret) {
    await deleteTempBlobs(pathname).catch(() => {});
    return NextResponse.json({ detail: "Server secret configuration is missing." }, { status: 503 });
  }

  try {
    const oidcToken = request.headers.get("x-vercel-oidc-token");
    const signedUrls = await buildSignedBackendUrls({
      requestUrl: request.url,
      sourcePathname: pathname,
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

    const resp = await fetch(`${backendBase}/api/inspect-blob`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        filename,
        sourcePathname: pathname,
        sourceUrl: signedUrls.sourceUrl,
        storageMode: signedUrls.storageMode,
        blobAccess: signedUrls.blobAccess,
        deleteOnInvalid: body.deleteOnInvalid !== false,
        deleteUrl: signedUrls.deleteUrl,
      }),
      signal: AbortSignal.timeout(45_000),
    });

    if (!resp.ok) {
      if (body.deleteOnInvalid !== false) {
        await deleteTempBlobs(pathname).catch(() => {});
      }
      const errData = (await resp.json().catch(() => null)) as { detail?: string } | null;
      return NextResponse.json(
        { detail: errData?.detail || "File signature or format validation failed." },
        { status: resp.status },
      );
    }

    const info = (await resp.json()) as {
      filename: string;
      source: string;
      detectedFormat: string;
      category: string;
      sizeBytes: number;
      mimeType: string;
      details: Record<string, unknown>;
      outputs: Array<{ value: string; label: string }>;
      compressionOutputs: Array<{ value: string; label: string }>;
    };

    const ttlMs = getTempTtlMs();
    const expiresAt = Date.now() + ttlMs;
    const sourceToken = signFileToken({
      sid: session.sid,
      pathname,
      filename: info.filename,
      contentType: info.mimeType,
      size: info.sizeBytes,
      exp: expiresAt,
      kind: "source",
    });

    return NextResponse.json({
      ...info,
      sourceToken,
      expiresAt,
    });
  } catch (error) {
    if (body.deleteOnInvalid !== false) {
      await deleteTempBlobs(pathname).catch(() => {});
    }
    return NextResponse.json(
      { detail: error instanceof Error ? error.message : "Could not inspect uploaded file." },
      { status: 500 },
    );
  }
}
