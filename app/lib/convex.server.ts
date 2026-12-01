import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";

let cachedClient: ConvexHttpClient | null = null;
let cachedUrl: string | null = null;

function requireConvexUrl(): string {
  const url = (process.env.VITE_CONVEX_URL || process.env.CONVEX_URL || "").trim();
  if (!url) {
    throw new Error(
      "Missing VITE_CONVEX_URL environment variable required to connect to Convex.",
    );
  }
  return url;
}

/**
 * Returns the shared server secret used to authenticate Shopify server requests
 * to Convex mutations and queries.
 */
export function getConvexServerSecret(): string {
  const secret = (process.env.CONVEX_SERVER_SECRET || "").trim();
  if (!secret) {
    throw new Error(
      "Missing CONVEX_SERVER_SECRET environment variable required to authenticate with Convex.",
    );
  }
  return secret;
}

/**
 * Returns a server-side ConvexHttpClient singleton configured with VITE_CONVEX_URL.
 */
export function getConvexServerClient(): ConvexHttpClient {
  const url = requireConvexUrl();
  if (!cachedClient || cachedUrl !== url) {
    cachedClient = new ConvexHttpClient(url);
    cachedUrl = url;
  }
  return cachedClient;
}

/**
 * Extracts a clean, user-safe message from a ConvexError or generic Error.
 */
export function formatConvexError(error: unknown): string {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (
      data &&
      typeof data === "object" &&
      "message" in data &&
      typeof (data as { message?: unknown }).message === "string"
    ) {
      return (data as { message: string }).message;
    }
    return String(data);
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "An unexpected error occurred.";
}
