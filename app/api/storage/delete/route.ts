import { NextResponse } from "next/server";
import { deleteTempBlobs } from "@/lib/blob-store";
import { isPathnameOwnedBySession, readSessionFromCookies, verifyFileToken } from "@/lib/security";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const session = await readSessionFromCookies();
  if (!session) {
    return NextResponse.json({ deleted: 0 }, { status: 200 });
  }

  let body: { tokens?: string[]; pathnames?: string[] };
  try {
    body = (await request.json()) as { tokens?: string[]; pathnames?: string[] };
  } catch {
    return NextResponse.json({ detail: "Invalid JSON body." }, { status: 400 });
  }

  const targets = new Set<string>();
  for (const token of body.tokens ?? []) {
    const parsed = verifyFileToken(token, session.sid);
    if (parsed && isPathnameOwnedBySession(parsed.pathname, session.sessionHash)) {
      targets.add(parsed.pathname);
    }
  }
  for (const pathname of body.pathnames ?? []) {
    if (typeof pathname === "string" && isPathnameOwnedBySession(pathname, session.sessionHash)) {
      targets.add(pathname);
    }
  }

  const list = Array.from(targets);
  if (list.length > 0) {
    await deleteTempBlobs(list).catch(() => {});
  }
  return NextResponse.json({ deleted: list.length });
}
