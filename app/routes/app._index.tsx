import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  formatConvexError,
  getConvexServerClient,
  getConvexServerSecret,
} from "../lib/convex.server";
import {
  fetchStoreProducts,
  publishVideoToProduct,
} from "../lib/shopifyGraphql.server";
import { authenticate } from "../shopify.server";

type JobFormat = "influencer_video" | "hook_demo" | "slideshow";
type JobStatus = "queued" | "scripting" | "rendering" | "completed" | "failed";

const VALID_FORMATS = new Set<JobFormat>([
  "influencer_video",
  "hook_demo",
  "slideshow",
]);

const FORMAT_LABELS: Record<JobFormat, string> = {
  influencer_video: "Influencer Video",
  hook_demo: "Hook + Demo",
  slideshow: "Slideshow",
};

const ACTIVE_STATUSES = new Set<JobStatus>([
  "queued",
  "scripting",
  "rendering",
]);

const STATUS_META: Record<
  JobStatus,
  {
    label: string;
    tone: "neutral" | "info" | "caution" | "success" | "critical";
  }
> = {
  queued: { label: "Queued", tone: "neutral" },
  scripting: { label: "Writing Script", tone: "info" },
  rendering: { label: "Rendering Video", tone: "caution" },
  completed: { label: "Ready", tone: "success" },
  failed: { label: "Failed", tone: "critical" },
};

type ActionResult =
  | { ok: true; intent: "generate"; jobId: string; message: string }
  | { ok: true; intent: "publish"; jobId: string; message: string }
  | { ok: true; intent: "refresh"; message: string }
  | { ok: false; intent: string; error: string };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();
  const shopDomain = session.shop;

  // Ensure the shop record exists before fetching dashboard data.
  await convex.mutation(api.shops.upsertShop, {
    serverSecret,
    shopDomain,
  });

  const [dashboardData, products] = await Promise.all([
    convex.query(api.shops.getShopDashboardData, {
      serverSecret,
      shopDomain,
    }),
    fetchStoreProducts(admin),
  ]);

  return {
    shopDomain,
    shop: dashboardData.shop,
    jobs: dashboardData.jobs,
    totalAttributedRevenue: dashboardData.totalAttributedRevenue,
    products,
  };
};

export const action = async ({
  request,
}: ActionFunctionArgs): Promise<ActionResult> => {
  const { admin, session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");
  const shopDomain = session.shop;

  if (intent === "refresh") {
    return { ok: true, intent: "refresh", message: "Dashboard refreshed" };
  }

  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();

  if (intent === "generate") {
    const shopifyProductId = String(formData.get("shopifyProductId") ?? "");
    const productTitle = String(formData.get("productTitle") ?? "");
    const sourceImageUrl = String(formData.get("sourceImageUrl") ?? "");
    const rawFormat = String(formData.get("format") ?? "influencer_video");

    if (!shopifyProductId || !productTitle || !sourceImageUrl) {
      return {
        ok: false,
        intent,
        error: "Product must have a featured image before generating AI UGC.",
      };
    }

    if (!VALID_FORMATS.has(rawFormat as JobFormat)) {
      return {
        ok: false,
        intent,
        error: "Unsupported video format selected.",
      };
    }

    try {
      const { jobId } = await convex.mutation(api.jobs.createGenerationJob, {
        serverSecret,
        shopDomain,
        shopifyProductId,
        productTitle,
        sourceImageUrl,
        format: rawFormat as JobFormat,
      });

      return {
        ok: true,
        intent: "generate",
        jobId,
        message: `Started ${FORMAT_LABELS[rawFormat as JobFormat]} generation for "${productTitle}"`,
      };
    } catch (error) {
      return {
        ok: false,
        intent,
        error: formatConvexError(error),
      };
    }
  }

  if (intent === "publish") {
    const jobId = String(formData.get("jobId") ?? "");
    const shopifyProductId = String(formData.get("shopifyProductId") ?? "");
    const outputVideoUrl = String(formData.get("outputVideoUrl") ?? "");
    const productTitle = String(formData.get("productTitle") ?? "Product");

    if (!jobId || !shopifyProductId || !outputVideoUrl) {
      return {
        ok: false,
        intent,
        error: "Missing job or video details required to publish.",
      };
    }

    try {
      await publishVideoToProduct(
        admin,
        shopifyProductId,
        outputVideoUrl,
        `${productTitle} - AI UGC Video`,
      );

      await convex.mutation(api.jobs.markPublished, {
        serverSecret,
        shopDomain,
        jobId: jobId as Id<"ugcJobs">,
      });

      return {
        ok: true,
        intent: "publish",
        jobId,
        message: `Published AI UGC video to "${productTitle}" gallery`,
      };
    } catch (error) {
      return {
        ok: false,
        intent,
        error: formatConvexError(error),
      };
    }
  }

  return {
    ok: false,
    intent,
    error: `Unknown action intent: ${intent}`,
  };
};

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

function formatTimestamp(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

export default function FastlaneDashboard() {
  const { shopDomain, shop, jobs, totalAttributedRevenue, products } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();

  const [selectedFormats, setSelectedFormats] = useState<
    Record<string, JobFormat>
  >({});

  const hasActiveJobs = useMemo(
    () => jobs.some((job) => ACTIVE_STATUSES.has(job.status)),
    [jobs],
  );

  const completedCount = useMemo(
    () => jobs.filter((job) => job.status === "completed").length,
    [jobs],
  );

  const productHandleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of products) {
      map.set(p.id, p.handle);
    }
    return map;
  }, [products]);

  // Auto-poll every 3 seconds whenever any job is queued, scripting, or rendering.
  useEffect(() => {
    if (!hasActiveJobs) return;
    const interval = setInterval(() => {
      if (revalidator.state === "idle") {
        revalidator.revalidate();
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [hasActiveJobs, revalidator]);

  // Show App Bridge toast on action completion.
  useEffect(() => {
    if (!fetcher.data) return;
    if (fetcher.data.ok) {
      shopify.toast.show(fetcher.data.message);
    } else {
      shopify.toast.show(fetcher.data.error, { isError: true });
    }
  }, [fetcher.data, shopify]);

  const isSubmitting = fetcher.state !== "idle";
  const submittingIntent = fetcher.formData?.get("intent");
  const submittingProductId = fetcher.formData?.get("shopifyProductId");
  const submittingJobId = fetcher.formData?.get("jobId");

  const creditsRemaining = shop?.creditsRemaining ?? 0;

  const handleRefresh = () => {
    fetcher.submit({ intent: "refresh" }, { method: "POST" });
  };

  const handleGenerate = (product: (typeof products)[number]) => {
    if (!product.featuredImageUrl) return;
    const format = selectedFormats[product.id] ?? "influencer_video";
    fetcher.submit(
      {
        intent: "generate",
        shopifyProductId: product.id,
        productTitle: product.title,
        sourceImageUrl: product.featuredImageUrl,
        format,
      },
      { method: "POST" },
    );
  };

  const handlePublish = (job: (typeof jobs)[number]) => {
    if (!job.outputVideoUrl) return;
    fetcher.submit(
      {
        intent: "publish",
        jobId: job._id,
        shopifyProductId: job.shopifyProductId,
        outputVideoUrl: job.outputVideoUrl,
        productTitle: job.productTitle,
      },
      { method: "POST" },
    );
  };

  const handleCopyUtmLink = async (job: (typeof jobs)[number]) => {
    const handle = productHandleById.get(job.shopifyProductId);
    const path = handle ? `/products/${handle}` : "/";
    const url = `https://${shopDomain}${path}?utm_source=fastlane&utm_campaign=${job._id}`;

    try {
      await navigator.clipboard.writeText(url);
      shopify.toast.show("UTM tracking link copied to clipboard");
    } catch {
      shopify.toast.show("Failed to copy link — please copy manually", {
        isError: true,
      });
    }
  };

  return (
    <s-page heading="Fastlane AI UGC Studio">
      <s-button
        slot="primary-action"
        onClick={handleRefresh}
        {...(isSubmitting && submittingIntent === "refresh"
          ? { loading: true }
          : {})}
      >
        Refresh Studio
      </s-button>

      {fetcher.data && !fetcher.data.ok && (
        <s-banner heading="Action failed" tone="critical">
          <s-paragraph>{fetcher.data.error}</s-paragraph>
        </s-banner>
      )}

      {creditsRemaining === 0 && (
        <s-banner heading="No generation credits remaining" tone="warning">
          <s-paragraph>
            You have used all available AI UGC credits for this store. Failed
            generations are automatically refunded.
          </s-paragraph>
        </s-banner>
      )}

      {/* Top KPI Metric Cards */}
      <s-section heading="Studio Overview">
        <s-grid
          gridTemplateColumns="repeat(auto-fit, minmax(220px, 1fr))"
          gap="base"
        >
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="neutral">Credits Remaining</s-text>
              <s-heading>{creditsRemaining}</s-heading>
              <s-text tone="neutral">
                {creditsRemaining > 0
                  ? "Ready to generate"
                  : "Top up required"}
              </s-text>
            </s-stack>
          </s-box>

          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="neutral">Total AI Videos Generated</s-text>
              <s-heading>{completedCount}</s-heading>
              <s-text tone="neutral">
                {jobs.length} total job{jobs.length === 1 ? "" : "s"} in studio
              </s-text>
            </s-stack>
          </s-box>

          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-stack direction="block" gap="small">
              <s-text tone="neutral">Verified Attributed Revenue</s-text>
              <s-heading>{formatCurrency(totalAttributedRevenue)}</s-heading>
              <s-text tone="neutral">Tracked via Fastlane UTM links</s-text>
            </s-stack>
          </s-box>
        </s-grid>
      </s-section>

      {/* Product Catalog Section */}
      <s-section heading="Product Catalog">
        <s-paragraph>
          Select an AI UGC format for any ACTIVE or DRAFT product with a
          featured image to queue a vertical 9:16 video.
        </s-paragraph>

        {products.length === 0 ? (
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-paragraph>
              No ACTIVE or DRAFT products found in your store yet. Add a product
              with an image in Shopify Admin, then click Refresh Studio.
            </s-paragraph>
          </s-box>
        ) : (
          <s-stack direction="block" gap="base">
            {products.map((product) => {
              const format = selectedFormats[product.id] ?? "influencer_video";
              const isGeneratingThis =
                isSubmitting &&
                submittingIntent === "generate" &&
                submittingProductId === product.id;
              const disabled =
                !product.featuredImageUrl ||
                creditsRemaining < 1 ||
                isGeneratingThis;

              return (
                <s-box
                  key={product.id}
                  padding="base"
                  borderWidth="base"
                  borderRadius="base"
                >
                  <s-stack
                    direction="inline"
                    gap="base"
                    alignItems="center"
                    justifyContent="space-between"
                  >
                    <s-stack direction="inline" gap="base" alignItems="center">
                      {product.featuredImageUrl ? (
                        <s-thumbnail
                          src={product.featuredImageUrl}
                          alt={product.title}
                          size="base"
                        />
                      ) : (
                        <s-box
                          padding="small"
                          borderWidth="base"
                          borderRadius="base"
                          background="subdued"
                        >
                          <s-text tone="neutral">No image</s-text>
                        </s-box>
                      )}

                      <s-stack direction="block" gap="small-100">
                        <s-stack
                          direction="inline"
                          gap="small"
                          alignItems="center"
                        >
                          <s-heading>{product.title}</s-heading>
                          <s-badge
                            tone={
                              product.status === "ACTIVE" ? "success" : "info"
                            }
                          >
                            {product.status}
                          </s-badge>
                        </s-stack>
                        <s-text tone="neutral">
                          {product.price
                            ? `$${product.price}`
                            : "No price set"}
                          {!product.featuredImageUrl
                            ? " · Add a featured image to generate"
                            : ""}
                        </s-text>
                      </s-stack>
                    </s-stack>

                    <s-stack direction="inline" gap="small" alignItems="end">
                      <s-select
                        label="Video format"
                        labelAccessibilityVisibility="exclusive"
                        value={format}
                        onChange={(event) => {
                          const next = event.currentTarget.value as JobFormat;
                          setSelectedFormats((prev) => ({
                            ...prev,
                            [product.id]: next,
                          }));
                        }}
                      >
                        <s-option value="influencer_video">
                          Influencer Video
                        </s-option>
                        <s-option value="hook_demo">Hook + Demo</s-option>
                        <s-option value="slideshow">Slideshow</s-option>
                      </s-select>

                      <s-button
                        variant="primary"
                        disabled={disabled}
                        onClick={() => handleGenerate(product)}
                        {...(isGeneratingThis ? { loading: true } : {})}
                      >
                        Generate AI UGC
                      </s-button>
                    </s-stack>
                  </s-stack>
                </s-box>
              );
            })}
          </s-stack>
        )}
      </s-section>

      {/* Generation Queue & Studio Feed */}
      <s-section heading="Generation Queue & Studio Feed">
        <s-stack
          direction="inline"
          gap="small"
          alignItems="center"
          justifyContent="space-between"
        >
          <s-paragraph>
            Track live scriptwriting and video renders, preview finished 9:16
            videos, copy UTM links, and publish directly to your storefront
            gallery.
          </s-paragraph>
          {hasActiveJobs && (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-spinner
                size="base"
                accessibilityLabel="Polling active jobs"
              />
              <s-text tone="info">Live updates active (3s)</s-text>
            </s-stack>
          )}
        </s-stack>

        {jobs.length === 0 ? (
          <s-box
            padding="base"
            borderWidth="base"
            borderRadius="base"
            background="subdued"
          >
            <s-paragraph>
              No AI UGC jobs yet. Pick a product above and click &ldquo;Generate
              AI UGC&rdquo; to create your first video.
            </s-paragraph>
          </s-box>
        ) : (
          <s-stack direction="block" gap="base">
            {jobs.map((job) => {
              const statusMeta = STATUS_META[job.status];
              const isPublishingThis =
                isSubmitting &&
                submittingIntent === "publish" &&
                submittingJobId === job._id;

              return (
                <s-box
                  key={job._id}
                  padding="base"
                  borderWidth="base"
                  borderRadius="base"
                >
                  <s-stack direction="block" gap="base">
                    <s-stack
                      direction="inline"
                      gap="base"
                      alignItems="center"
                      justifyContent="space-between"
                    >
                      <s-stack
                        direction="inline"
                        gap="small"
                        alignItems="center"
                      >
                        <s-heading>{job.productTitle}</s-heading>
                        <s-badge tone={statusMeta.tone}>
                          {statusMeta.label}
                        </s-badge>
                        <s-badge tone="neutral">
                          {FORMAT_LABELS[job.format]}
                        </s-badge>
                        {job.publishedToShopify && (
                          <s-badge tone="success">Published to Gallery</s-badge>
                        )}
                      </s-stack>
                      <s-text tone="neutral">
                        Updated {formatTimestamp(job.updatedAt)}
                      </s-text>
                    </s-stack>

                    {job.generatedScript && (
                      <s-box
                        padding="small"
                        borderRadius="base"
                        background="subdued"
                      >
                        <s-stack direction="block" gap="small-200">
                          <s-text type="strong">
                            Hook: &ldquo;{job.generatedScript.hook}&rdquo;
                          </s-text>
                          <s-text tone="neutral">
                            {job.generatedScript.body}
                          </s-text>
                        </s-stack>
                      </s-box>
                    )}

                    {job.status === "failed" && job.errorMessage && (
                      <s-banner heading="Generation failed" tone="critical">
                        <s-paragraph>
                          {job.errorMessage} (1 credit refunded)
                        </s-paragraph>
                      </s-banner>
                    )}

                    {job.status === "completed" && job.outputVideoUrl && (
                      <s-stack
                        direction="inline"
                        gap="base"
                        alignItems="start"
                      >
                        <video
                          controls
                          playsInline
                          preload="metadata"
                          src={job.outputVideoUrl}
                          style={{
                            width: "100%",
                            maxWidth: "220px",
                            aspectRatio: "9 / 16",
                            borderRadius: "8px",
                            backgroundColor: "#000",
                            objectFit: "cover",
                          }}
                        >
                          <track kind="captions" />
                        </video>

                        <s-stack direction="block" gap="small">
                          <s-button
                            variant="secondary"
                            onClick={() => handleCopyUtmLink(job)}
                          >
                            Copy UTM Tracking Link
                          </s-button>

                          <s-button
                            variant="primary"
                            disabled={
                              job.publishedToShopify || isPublishingThis
                            }
                            onClick={() => handlePublish(job)}
                            {...(isPublishingThis ? { loading: true } : {})}
                          >
                            {job.publishedToShopify
                              ? "Published to Storefront Gallery"
                              : "Publish to Storefront Gallery"}
                          </s-button>

                          <s-text tone="neutral">
                            UTM campaign: {job._id}
                          </s-text>
                        </s-stack>
                      </s-stack>
                    )}
                  </s-stack>
                </s-box>
              );
            })}
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
