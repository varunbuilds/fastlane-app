import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { api } from "../../convex/_generated/api";
import {
  formatConvexError,
  getConvexServerClient,
  getConvexServerSecret,
} from "../lib/convex.server";
import { authenticate } from "../shopify.server";

type JobFormat = "influencer_video" | "hook_demo" | "slideshow";

const VALID_FORMATS = new Set<JobFormat>([
  "influencer_video",
  "hook_demo",
  "slideshow",
]);

interface ExtensionGeneratePayload {
  productId?: unknown;
  productTitle?: unknown;
  sourceImageUrl?: unknown;
  format?: unknown;
}

/**
 * Handles CORS preflight requests from Shopify Admin UI extensions.
 */
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { cors } = await authenticate.admin(request);
  return cors(Response.json({ ok: true }));
};

/**
 * Authenticated backend endpoint called by the native Shopify Product Admin
 * Action extension (`extensions/generate-fastlane-ugc`).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, cors } = await authenticate.admin(request);

  if (request.method !== "POST") {
    return cors(
      Response.json(
        { ok: false, error: "Method not allowed" },
        { status: 405 },
      ),
    );
  }

  let body: ExtensionGeneratePayload;
  try {
    body = (await request.json()) as ExtensionGeneratePayload;
  } catch {
    return cors(
      Response.json(
        { ok: false, error: "Invalid JSON payload" },
        { status: 400 },
      ),
    );
  }

  const productId =
    typeof body.productId === "string" ? body.productId.trim() : "";
  const productTitle =
    typeof body.productTitle === "string" ? body.productTitle.trim() : "";
  const sourceImageUrl =
    typeof body.sourceImageUrl === "string" ? body.sourceImageUrl.trim() : "";
  const rawFormat =
    typeof body.format === "string" ? body.format.trim() : "influencer_video";

  if (!productId || !productTitle || !sourceImageUrl) {
    return cors(
      Response.json(
        {
          ok: false,
          error:
            "Missing required product fields (productId, productTitle, sourceImageUrl).",
        },
        { status: 400 },
      ),
    );
  }

  if (!VALID_FORMATS.has(rawFormat as JobFormat)) {
    return cors(
      Response.json(
        { ok: false, error: "Unsupported video format selected." },
        { status: 400 },
      ),
    );
  }

  try {
    const convex = getConvexServerClient();
    const serverSecret = getConvexServerSecret();
    const shopDomain = session.shop;

    await convex.mutation(api.shops.upsertShop, {
      serverSecret,
      shopDomain,
    });

    const { jobId } = await convex.mutation(api.jobs.createGenerationJob, {
      serverSecret,
      shopDomain,
      shopifyProductId: productId,
      productTitle,
      sourceImageUrl,
      format: rawFormat as JobFormat,
    });

    return cors(Response.json({ ok: true, jobId }));
  } catch (error) {
    return cors(
      Response.json(
        { ok: false, error: formatConvexError(error) },
        { status: 422 },
      ),
    );
  }
};
