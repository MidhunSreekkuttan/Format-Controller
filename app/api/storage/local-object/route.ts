import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { localDelete, localGetStream, localPut } from "@/lib/local-temp-store";
import { getInternalSecret, getStorageMode } from "@/lib/storage-config";

export const runtime = "nodejs";

function verifyInternalRequest(request: Request): boolean {
  if (getStorageMode() !== "local-dev") return false;
  const expected = getInternalSecret();
  if (!expected) return false;
  const url = new URL(request.url);
  const provided = request.headers.get("x-internal-auth") ?? url.searchParams.get("auth") ?? "";
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  if (!verifyInternalRequest(request)) {
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
  const pathname = new URL(request.url).searchParams.get("pathname") ?? "";
  const found = await localGetStream(pathname);
  if (!found) {
    return NextResponse.json({ detail: "Not found" }, { status: 404 });
  }
  return new Response(found.stream, {
    headers: {
      "Content-Type": found.meta.contentType,
      "Content-Length": String(found.meta.size),
      "Cache-Control": "no-store",
    },
  });
}

export async function PUT(request: Request) {
  if (!verifyInternalRequest(request)) {
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
  const pathname = new URL(request.url).searchParams.get("pathname") ?? "";
  if (!pathname.startsWith("fc-temp/")) {
    return NextResponse.json({ detail: "Invalid pathname" }, { status: 400 });
  }
  const contentType = request.headers.get("content-type") || "application/octet-stream";
  const buffer = Buffer.from(await request.arrayBuffer());
  const meta = await localPut(pathname, buffer, contentType);
  return NextResponse.json({ pathname: meta.pathname, url: "", contentType: meta.contentType });
}

export async function DELETE(request: Request) {
  if (!verifyInternalRequest(request)) {
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }
  const pathname = new URL(request.url).searchParams.get("pathname") ?? "";
  if (pathname.startsWith("fc-temp/")) {
    await localDelete(pathname);
  }
  return NextResponse.json({ deleted: true });
}
