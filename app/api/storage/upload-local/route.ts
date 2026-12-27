import { NextResponse } from "next/server";
import { buildTempPathname, putTempBlob } from "@/lib/blob-store";
import {
  checkRateLimit,
  getRequestClientKey,
  readSessionFromCookies,
} from "@/lib/security";
import { getMaxUploadBytes, getStorageMode } from "@/lib/storage-config";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (getStorageMode() !== "local-dev") {
    return NextResponse.json({ detail: "Local upload endpoint is disabled in this environment." }, { status: 404 });
  }

  const rate = checkRateLimit(`local-upload:${getRequestClientKey(request)}`, 40, 60_000);
  if (!rate.allowed) {
    return NextResponse.json({ detail: "Too many uploads. Please wait a moment." }, { status: 429 });
  }

  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ detail: "Missing or expired session." }, { status: 401 });
  }

  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ detail: "Missing file field." }, { status: 400 });
  }

  const maxBytes = getMaxUploadBytes();
  if (file.size === 0) {
    return NextResponse.json({ detail: "The uploaded file is empty." }, { status: 400 });
  }
  if (file.size > maxBytes) {
    return NextResponse.json(
      { detail: `This file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.` },
      { status: 413 },
    );
  }

  const pathname = buildTempPathname(session.sessionHash, "in", file.name);
  const buffer = Buffer.from(await file.arrayBuffer());
  const stored = await putTempBlob(pathname, buffer, file.type || "application/octet-stream");
  return NextResponse.json(stored);
}
