import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { NextResponse } from "next/server";
import { deleteTempBlobs, getBlobStream } from "@/lib/blob-store";
import {
  isPathnameOwnedBySession,
  readSessionFromCookies,
  sanitizeLeafName,
  verifyFileToken,
} from "@/lib/security";

export const runtime = "nodejs";
export const maxDuration = 60;

const ALREADY_COMPRESSED_EXTS = new Set(["png", "jpg", "jpeg", "webp", "zip", "mp4", "webm", "mp3", "m4a", "ogg"]);

function uniqueArchiveName(desired: string, seen: Set<string>): string {
  const safe = sanitizeLeafName(desired);
  if (!seen.has(safe.toLowerCase())) {
    seen.add(safe.toLowerCase());
    return safe;
  }
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  let idx = 2;
  while (seen.has(`${stem} (${idx})${ext}`.toLowerCase())) {
    idx += 1;
  }
  const next = `${stem} (${idx})${ext}`;
  seen.add(next.toLowerCase());
  return next;
}

export async function POST(request: Request) {
  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ detail: "Session missing or expired." }, { status: 401 });
  }

  let body: { tokens?: string[]; deleteAfter?: boolean; archiveName?: string };
  try {
    body = (await request.json()) as { tokens?: string[]; deleteAfter?: boolean; archiveName?: string };
  } catch {
    return NextResponse.json({ detail: "Invalid JSON body." }, { status: 400 });
  }

  const tokens = Array.isArray(body.tokens) ? body.tokens.filter((t) => typeof t === "string" && t.length > 0) : [];
  if (tokens.length === 0) {
    return NextResponse.json({ detail: "No converted files were selected for ZIP download." }, { status: 400 });
  }
  if (tokens.length > 30) {
    return NextResponse.json({ detail: "Batch ZIP is limited to 30 files per archive." }, { status: 400 });
  }

  const verified = tokens.map((token) => verifyFileToken(token, session.sid));
  if (verified.some((v) => !v || !isPathnameOwnedBySession(v.pathname, session.sessionHash))) {
    return NextResponse.json({ detail: "One or more files have expired or cannot be accessed." }, { status: 410 });
  }

  const resolvedStreams: Array<{ filename: string; pathname: string; stream: ReadableStream<Uint8Array> }> = [];
  const seenNames = new Set<string>();
  for (const item of verified) {
    if (!item) continue;
    const stored = await getBlobStream(item.pathname);
    if (!stored) {
      return NextResponse.json(
        { detail: `Temporary file "${item.filename}" has expired or was already removed.` },
        { status: 410 },
      );
    }
    resolvedStreams.push({
      filename: uniqueArchiveName(item.filename, seenNames),
      pathname: item.pathname,
      stream: stored.stream,
    });
  }

  const shouldDelete = body.deleteAfter !== false;
  const archiveName = sanitizeLeafName(body.archiveName || "format-controller-batch.zip");

  const zipStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let failed = false;
      const zip = new Zip((err, chunk, final) => {
        if (err) {
          failed = true;
          controller.error(err);
          return;
        }
        if (chunk.byteLength > 0) {
          controller.enqueue(chunk);
        }
        if (final && !failed) {
          controller.close();
        }
      });

      try {
        for (const entry of resolvedStreams) {
          const ext = entry.filename.split(".").pop()?.toLowerCase() ?? "";
          const zipEntry = ALREADY_COMPRESSED_EXTS.has(ext)
            ? new ZipPassThrough(entry.filename)
            : new ZipDeflate(entry.filename, { level: 6 });
          zip.add(zipEntry);

          const reader = entry.stream.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              zipEntry.push(new Uint8Array(0), true);
              break;
            }
            if (value && value.byteLength > 0) {
              zipEntry.push(value, false);
            }
          }
        }
        zip.end();
        if (shouldDelete) {
          await deleteTempBlobs(resolvedStreams.map((x) => x.pathname)).catch(() => {});
        }
      } catch (err) {
        if (!failed) controller.error(err);
      }
    },
  });

  return new Response(zipStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${archiveName}"`,
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
