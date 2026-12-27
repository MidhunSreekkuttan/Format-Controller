import { NextResponse } from "next/server";
import { purgeSessionBlobs } from "@/lib/blob-store";
import { readSessionFromCookies } from "@/lib/security";

export const runtime = "nodejs";

export async function POST() {
  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ deleted: 0 });
  }
  const deleted = await purgeSessionBlobs(session.sessionHash).catch(() => 0);
  return NextResponse.json({ deleted });
}
