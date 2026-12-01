import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { logEvent, timingSafeEqual, truncate } from "./lib/security";

const http = httpRouter();

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// FAL.AI queue webhook
// ---------------------------------------------------------------------------

function extractFalError(body: Record<string, unknown>): string {
  if (typeof body.error === "string" && body.error) return body.error;
  if (typeof body.payload_error === "string" && body.payload_error) return body.payload_error;
  if (isRecord(body.payload) && body.payload.detail !== undefined) {
    return truncate(JSON.stringify(body.payload.detail), 500);
  }
  return "Unknown FAL error";
}

http.route({
  path: "/webhooks/fal",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const expected = process.env.FAL_WEBHOOK_SECRET;
    if (!expected) {
      logEvent("ERROR", "FAL_WEBHOOK_SECRET not configured", {});
      return json(500, { error: "misconfigured" });
    }
    const url = new URL(req.url);
    const token = url.searchParams.get("token") ?? "";
    if (!timingSafeEqual(token, expected)) {
      logEvent("WARN", "FAL webhook rejected: bad token", {});
      return json(401, { error: "unauthorized" });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: "invalid json" });
    }
    if (!isRecord(body) || typeof body.request_id !== "string" || !body.request_id) {
      return json(400, { error: "missing request_id" });
    }
    const requestId = body.request_id;
    const status = body.status;

    let outcome:
      | { kind: "success"; videoUrl: string }
      | { kind: "error"; errorMessage: string };
    if (status === "OK") {
      const payload = body.payload;
      const video = isRecord(payload) ? payload.video : undefined;
      const videoUrl = isRecord(video) ? video.url : undefined;
      outcome =
        typeof videoUrl === "string" && videoUrl.startsWith("https://")
          ? { kind: "success", videoUrl }
          : { kind: "error", errorMessage: "FAL returned no video URL" };
    } else if (status === "ERROR") {
      outcome = { kind: "error", errorMessage: extractFalError(body) };
    } else {
      return json(400, { error: "unknown status" });
    }

    const jobIdHint = url.searchParams.get("jobId") ?? undefined;
    const result = await ctx.runMutation(internal.webhooks.processFalWebhook, {
      requestId,
      jobIdHint,
      outcome,
    });
    logEvent("INFO", "FAL webhook handled", { falRequestId: requestId, result, falStatus: status });

    if (result === "job_not_found") return json(404, { error: "unknown request" });
    return json(200, { ok: true, result });
  }),
});

// ---------------------------------------------------------------------------
// Shopify webhooks
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: ArrayBuffer): string {
  let binary = "";
  for (const b of new Uint8Array(bytes)) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function computeShopifyHmac(secret: string, rawBody: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return bytesToBase64(await crypto.subtle.sign("HMAC", key, rawBody));
}

function parseUtmCampaign(landingSite: unknown): string | undefined {
  if (typeof landingSite !== "string" || !landingSite) return undefined;
  try {
    // landing_site is usually a path + query, so resolve against a dummy origin.
    const campaign = new URL(landingSite, "https://shop.invalid").searchParams.get("utm_campaign");
    return campaign ? truncate(campaign, 200) : undefined;
  } catch {
    return undefined;
  }
}

function parseOrder(payload: Record<string, unknown>) {
  const rawId = payload.id;
  if (typeof rawId !== "number" && typeof rawId !== "string") return undefined;

  // Prefer shop-currency amounts so per-shop revenue totals are summable.
  let amount: number | undefined;
  let currency: string | undefined;
  const priceSet = payload.current_total_price_set ?? payload.total_price_set;
  if (isRecord(priceSet) && isRecord(priceSet.shop_money)) {
    const m = priceSet.shop_money;
    amount = typeof m.amount === "string" || typeof m.amount === "number" ? Number(m.amount) : undefined;
    currency = typeof m.currency_code === "string" ? m.currency_code : undefined;
  }
  if (amount === undefined || !Number.isFinite(amount)) {
    const total = payload.total_price;
    amount = typeof total === "string" || typeof total === "number" ? Number(total) : NaN;
    currency = typeof payload.currency === "string" ? payload.currency : currency;
  }
  if (!Number.isFinite(amount) || amount < 0 || !currency) return undefined;

  return {
    orderId: String(rawId),
    utmCampaign: parseUtmCampaign(payload.landing_site),
    amount,
    currency,
  };
}

http.route({
  path: "/webhooks/shopify",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const secret = process.env.SHOPIFY_API_SECRET;
    if (!secret) {
      logEvent("ERROR", "SHOPIFY_API_SECRET not configured", {});
      return json(500, { error: "misconfigured" });
    }

    const hmacHeader = req.headers.get("X-Shopify-Hmac-Sha256");
    const webhookId = req.headers.get("X-Shopify-Webhook-Id");
    const topic = req.headers.get("X-Shopify-Topic");
    const shopDomain = req.headers.get("X-Shopify-Shop-Domain");

    // HMAC must be computed over the exact raw bytes Shopify sent.
    const rawBody = await req.arrayBuffer();
    if (!hmacHeader || !timingSafeEqual(await computeShopifyHmac(secret, rawBody), hmacHeader)) {
      logEvent("WARN", "Shopify webhook rejected: bad HMAC", { topic, shopDomain });
      return json(401, { error: "unauthorized" });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return json(400, { error: "invalid json" });
    }
    if (!isRecord(payload)) return json(400, { error: "invalid payload" });

    const resolvedShopDomain =
      shopDomain ??
      (typeof payload.shop_domain === "string" ? payload.shop_domain : null);
    if (!webhookId || !topic || !resolvedShopDomain) {
      return json(400, { error: "missing shopify headers" });
    }

    const order = topic === "orders/paid" ? parseOrder(payload) : undefined;
    if (topic === "orders/paid" && !order) {
      logEvent("WARN", "orders/paid payload could not be parsed", {
        shopDomain: resolvedShopDomain,
        webhookId,
      });
    }

    const result = await ctx.runMutation(internal.webhooks.processShopifyWebhook, {
      webhookId,
      topic,
      shopDomain: resolvedShopDomain,
      order,
    });
    logEvent("INFO", "Shopify webhook handled", {
      webhookId,
      topic,
      shopDomain: resolvedShopDomain,
      result,
    });
    return json(200, { ok: true, result });
  }),
});

export default http;
