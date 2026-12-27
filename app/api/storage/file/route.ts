import { NextResponse } from "next/server";
import { deleteTempBlobs, getBlobStream } from "@/lib/blob-store";
import {
  isPathnameOwnedBySession,
  readSessionFromCookies,
  sanitizeLeafName,
  verifyFileToken,
} from "@/lib/security";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ detail: "Session missing or expired." }, { status: 401 });
  }

  const url = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";
  const dispositionParam = url.searchParams.get("disposition") === "inline" ? "inline" : "attachment";
  const deleteAfter = dispositionParam === "attachment" && url.searchParams.get("deleteAfter") === "1";

  const payload = verifyFileToken(token, session.sid);
  if (!payload || !isPathnameOwnedBySession(payload.pathname, session.sessionHash)) {
    return NextResponse.json({ detail: "Download link has expired or belongs to another session." }, { status: 410 });
  }

  const stored = await getBlobStream(payload.pathname);
  if (!stored) {
    return NextResponse.json({ detail: "Temporary file has expired or was already deleted." }, { status: 410 });
  }

  const safeFilename = sanitizeLeafName(payload.filename);
  const reader = stored.stream.getReader();

  const responseStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          if (deleteAfter) {
            await deleteTempBlobs(payload.pathname).catch(() => {});
          }
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      void reader.cancel();
    },
  });

  return new Response(responseStream, {
    headers: {
      "Content-Type": payload.contentType || stored.contentType || "application/octet-stream",
      "Content-Length": String(stored.size || payload.size),
      "Content-Disposition": `${dispositionParam}; filename="${safeFilename}"`,
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
