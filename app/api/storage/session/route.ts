import { NextResponse } from "next/server";
import { sweepExpiredTempBlobs } from "@/lib/blob-store";
import {
  SESSION_COOKIE_NAME,
  createSessionCookieValue,
  readSessionFromCookies,
} from "@/lib/security";
import {
  getBackendBaseUrl,
  getBlobAccess,
  getMaxBatchFiles,
  getMaxUploadBytes,
  getStorageMode,
  getTempTtlMs,
  isVercelRuntime,
} from "@/lib/storage-config";

export const runtime = "nodejs";

export async function GET(request: Request) {
  let session = await readSessionFromCookies();
  let newCookieValue: string | null = null;

  if (!session) {
    try {
      const created = createSessionCookieValue();
      session = created.data;
      newCookieValue = created.value;
    } catch (error) {
      return NextResponse.json(
        { detail: error instanceof Error ? error.message : "Session configuration error." },
        { status: 503 },
      );
    }
  }

  // Opportunistic non-blocking sweep of expired temporary files
  void sweepExpiredTempBlobs("fc-temp/", 100).catch(() => {});

  const backendBase = getBackendBaseUrl(request.url);
  let capabilities: Record<string, unknown> | null = null;
  try {
    const headers: Record<string, string> = {};
    const cookie = request.headers.get("cookie");
    if (cookie) headers.cookie = cookie;
    const resp = await fetch(`${backendBase}/api/capabilities`, {
      headers,
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    if (resp.ok) {
      capabilities = (await resp.json()) as Record<string, unknown>;
    }
  } catch {
    capabilities = null;
  }

  const storageMode = getStorageMode();
  const payload = {
    storageMode,
    blobAccess: getBlobAccess(),
    sessionPrefix: session.sessionHash,
    maxUploadBytes: getMaxUploadBytes(),
    maxBatchFiles: getMaxBatchFiles(),
    tempTtlSeconds: Math.round(getTempTtlMs() / 1000),
    capabilities,
  };

  const response = NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  if (newCookieValue) {
    response.cookies.set(SESSION_COOKIE_NAME, newCookieValue, {
      httpOnly: true,
      sameSite: "lax",
      secure: isVercelRuntime() || process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 12 * 60 * 60,
    });
  }
  return response;
}
