import { ConvexError } from "convex/values";

export type LogLevel = "INFO" | "WARN" | "ERROR";

/**
 * Constant-time string comparison (avoids leaking secret contents via timing).
 * Works in the default Convex runtime (no Node built-ins required).
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const length = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < length; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Verifies the shared secret used by our Shopify app server when calling
 * public Convex functions. Fails closed if the secret is not configured.
 * Throws a ConvexError on failure; returns normally on success.
 */
export function verifyServerSecret(providedSecret: string): void {
  const expected = process.env.CONVEX_SERVER_SECRET;
  if (!expected) {
    logEvent("ERROR", "CONVEX_SERVER_SECRET is not configured on the deployment", {});
    throw new ConvexError({ code: "SERVER_MISCONFIGURED", message: "Server is misconfigured" });
  }
  if (typeof providedSecret !== "string" || !timingSafeEqual(providedSecret, expected)) {
    logEvent("WARN", "Rejected request with invalid server secret", {});
    throw new ConvexError({ code: "UNAUTHORIZED", message: "Unauthorized" });
  }
}

function serializeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    out[key] =
      value instanceof Error ? { name: value.name, message: value.message } : value;
  }
  return out;
}

/** Emits a single-line structured JSON log entry. */
export function logEvent(
  level: LogLevel,
  message: string,
  meta: Record<string, unknown>,
): void {
  let line: string;
  try {
    line = JSON.stringify({
      ...serializeMeta(meta),
      level,
      message,
      timestamp: new Date().toISOString(),
    });
  } catch {
    line = JSON.stringify({ level, message, timestamp: new Date().toISOString(), meta: "[unserializable]" });
  }
  if (level === "ERROR") console.error(line);
  else if (level === "WARN") console.warn(line);
  else console.log(line);
}

const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function assertValidShopDomain(shopDomain: string): void {
  if (!SHOP_DOMAIN_RE.test(shopDomain)) {
    throw new ConvexError({ code: "INVALID_SHOP_DOMAIN", message: "Invalid shop domain" });
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (data && typeof data === "object" && "message" in data && typeof data.message === "string") {
      return data.message;
    }
    return String(data);
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
