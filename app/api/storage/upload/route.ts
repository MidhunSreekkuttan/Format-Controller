import { issueSignedToken } from "@vercel/blob";
import {
  handleUpload,
  handleUploadPresigned,
  type HandleUploadBody,
  type HandleUploadPresignedBody,
} from "@vercel/blob/client";
import { NextResponse } from "next/server";
import {
  checkRateLimit,
  getRequestClientKey,
  isPathnameOwnedBySession,
  readSessionFromCookies,
} from "@/lib/security";
import { getMaxUploadBytes, getStorageMode } from "@/lib/storage-config";

export const runtime = "nodejs";

const ALLOWED_UPLOAD_CONTENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/x-ms-bmp",
  "image/tiff",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
  "text/html",
  "application/octet-stream",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "video/x-msvideo",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/ogg",
  "audio/flac",
];

export async function POST(request: Request): Promise<NextResponse> {
  const mode = getStorageMode();
  if (mode === "unconfigured") {
    return NextResponse.json(
      { error: "Vercel Blob is not configured. Link a Blob store in Vercel before uploading." },
      { status: 503 },
    );
  }
  if (mode === "local-dev") {
    return NextResponse.json(
      { error: "Local development fallback is active; use /api/storage/upload-local." },
      { status: 400 },
    );
  }

  const rate = checkRateLimit(`upload:${getRequestClientKey(request)}`, 40, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: "Too many upload requests. Please wait a moment." },
      { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
    );
  }

  const rawBody = (await request.json()) as HandleUploadBody | HandleUploadPresignedBody;

  try {
    if (rawBody.type === "blob.generate-presigned-url" || (rawBody.type === "blob.upload-completed" && mode === "vercel-presigned")) {
      const session = rawBody.type === "blob.generate-presigned-url" ? await readSessionFromCookies() : null;
      if (rawBody.type === "blob.generate-presigned-url" && !session) {
        return NextResponse.json({ error: "Missing or expired upload session." }, { status: 401 });
      }

      const oidcToken = request.headers.get("x-vercel-oidc-token") ?? undefined;
      const jsonResponse = await handleUploadPresigned({
        body: rawBody as HandleUploadPresignedBody,
        request,
        getSignedToken: async (pathname) => {
          if (!session || !isPathnameOwnedBySession(pathname, session.sessionHash)) {
            throw new Error("Unauthorized upload pathname.");
          }
          const validUntil = Date.now() + 10 * 60 * 1000;
          const maxBytes = getMaxUploadBytes();
          const token = await issueSignedToken({
            pathname,
            operations: ["put"],
            validUntil,
            allowedContentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
            maximumSizeInBytes: maxBytes,
            ...(oidcToken ? { oidcToken } : {}),
          });
          return {
            token,
            urlOptions: {
              validUntil,
              allowedContentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
              maximumSizeInBytes: maxBytes,
              addRandomSuffix: true,
              cacheControlMaxAge: 900,
            },
          };
        },
      });
      return NextResponse.json(jsonResponse);
    }

    const session = rawBody.type === "blob.generate-client-token" ? await readSessionFromCookies() : null;
    if (rawBody.type === "blob.generate-client-token" && !session) {
      return NextResponse.json({ error: "Missing or expired upload session." }, { status: 401 });
    }

    const jsonResponse = await handleUpload({
      body: rawBody as HandleUploadBody,
      request,
      onBeforeGenerateToken: async (pathname) => {
        if (!session || !isPathnameOwnedBySession(pathname, session.sessionHash)) {
          throw new Error("Unauthorized upload pathname.");
        }
        return {
          allowedContentTypes: ALLOWED_UPLOAD_CONTENT_TYPES,
          maximumSizeInBytes: getMaxUploadBytes(),
          addRandomSuffix: true,
          cacheControlMaxAge: 900,
          validUntil: Date.now() + 10 * 60 * 1000,
        };
      },
    });

    return NextResponse.json(jsonResponse);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not authorize temporary upload." },
      { status: 400 },
    );
  }
}
