import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { sweepExpiredTempBlobs } from "@/lib/blob-store";
import { isVercelRuntime } from "@/lib/storage-config";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (cronSecret) {
    const authHeader = request.headers.get("authorization") ?? "";
    const expected = `Bearer ${cronSecret}`;
    const a = Buffer.from(authHeader);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
    }
  } else if (isVercelRuntime() && process.env.NODE_ENV === "production") {
    return NextResponse.json(
      { detail: "CRON_SECRET is not configured on this deployment." },
      { status: 503 },
    );
  }

  const summary = await sweepExpiredTempBlobs("fc-temp/", 1000);
  return NextResponse.json({
    ok: true,
    scanned: summary.scanned,
    deleted: summary.deleted,
    timestamp: new Date().toISOString(),
  });
}
