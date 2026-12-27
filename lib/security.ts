import crypto from "node:crypto";
import { cookies } from "next/headers";
import { getSessionSecret } from "./storage-config";

export const SESSION_COOKIE_NAME = "fc_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface SessionData {
  sid: string;
  sessionHash: string;
  exp: number;
}

export interface FileTokenPayload {
  sid: string;
  pathname: string;
  filename: string;
  contentType: string;
  size: number;
  exp: number;
  kind: "source" | "output";
}

function deriveKey(purpose: string): Buffer | null {
  const secret = getSessionSecret();
  if (!secret) return null;
  return crypto.createHash("sha256").update(`format-controller:${purpose}:${secret}`).digest();
}

function signB64(payload: unknown, purpose: string): string {
  const key = deriveKey(purpose);
  if (!key) throw new Error("Missing SESSION_SECRET or BLOB_READ_WRITE_TOKEN on server.");
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", key).update(data).digest("base64url");
  return `${data}.${sig}`;
}

function verifyB64<T>(token: string, purpose: string): T | null {
  const key = deriveKey(purpose);
  if (!key || !token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", key).update(data).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function hashSessionId(sid: string): string {
  return crypto.createHash("sha256").update(sid).digest("hex").slice(0, 20);
}

export function createSessionCookieValue(): { value: string; data: SessionData } {
  const sid = crypto.randomBytes(24).toString("hex");
  const exp = Date.now() + SESSION_TTL_MS;
  const value = signB64({ sid, exp }, "session");
  return { value, data: { sid, sessionHash: hashSessionId(sid), exp } };
}

export function verifySessionCookieValue(raw?: string | null): SessionData | null {
  if (!raw) return null;
  const parsed = verifyB64<{ sid?: string; exp?: number }>(raw, "session");
  if (!parsed?.sid || !parsed.exp || parsed.exp < Date.now()) return null;
  return {
    sid: parsed.sid,
    sessionHash: hashSessionId(parsed.sid),
    exp: parsed.exp,
  };
}

export async function readSessionFromCookies(): Promise<SessionData | null> {
  const store = await cookies();
  return verifySessionCookieValue(store.get(SESSION_COOKIE_NAME)?.value);
}

export function signFileToken(payload: FileTokenPayload): string {
  return signB64(payload, "file-token");
}

export function verifyFileToken(token: string, expectedSid: string): FileTokenPayload | null {
  const parsed = verifyB64<FileTokenPayload>(token, "file-token");
  if (!parsed || parsed.sid !== expectedSid) return null;
  if (!parsed.exp || parsed.exp < Date.now()) return null;
  if (!parsed.pathname.startsWith("fc-temp/")) return null;
  return parsed;
}

export function isPathnameOwnedBySession(pathname: string, sessionHash: string): boolean {
  return pathname.startsWith(`fc-temp/${sessionHash}/`) && !pathname.includes("..");
}

export function sanitizeLeafName(name: string): string {
  const leaf = name.replace(/\\/g, "/").split("/").pop() ?? "file";
  const cleaned = leaf.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+|[._]+$/g, "");
  return cleaned || "file";
}

type RateBucket = { timestamps: number[] };
const rateBuckets = new Map<string, RateBucket>();

export function checkRateLimit(key: string, maxRequests = 60, windowMs = 60_000): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - windowMs;
  const entry = rateBuckets.get(key) ?? { timestamps: [] };
  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);
  if (entry.timestamps.length >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.timestamps[0] + windowMs - now) / 1000));
    rateBuckets.set(key, entry);
    return { allowed: false, retryAfterSec };
  }
  entry.timestamps.push(now);
  rateBuckets.set(key, entry);
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.timestamps.length === 0 || v.timestamps[v.timestamps.length - 1] < cutoff) {
        rateBuckets.delete(k);
      }
    }
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function getRequestClientKey(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim() || "unknown";
  return request.headers.get("x-real-ip") ?? "local";
}
