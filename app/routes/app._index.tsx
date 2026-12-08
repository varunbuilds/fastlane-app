import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LinksFunction,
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
import studioStylesHref from "../styles/studio.css?url";

type JobFormat = "influencer_video" | "hook_demo" | "slideshow";
type CreatorPersona = "gen_z_creator" | "tech_reviewer" | "lifestyle_host";
type JobStatus = "queued" | "scripting" | "rendering" | "completed" | "failed";
type ProductStatusFilter = "ALL" | "ACTIVE" | "DRAFT";

const VALID_FORMATS = new Set<JobFormat>([
  "influencer_video",
  "hook_demo",
  "slideshow",
]);

const VALID_PERSONAS = new Set<CreatorPersona>([
  "gen_z_creator",
  "tech_reviewer",
  "lifestyle_host",
]);

const FORMAT_OPTIONS: ReadonlyArray<{ value: JobFormat; label: string }> = [
  { value: "influencer_video", label: "AI Influencer" },
  { value: "hook_demo", label: "Hook + Demo" },
  { value: "slideshow", label: "Viral Slideshow" },
];

const PERSONA_OPTIONS: ReadonlyArray<{ value: CreatorPersona; label: string }> =
  [
    { value: "gen_z_creator", label: "Gen-Z Creator" },
    { value: "tech_reviewer", label: "Tech Reviewer" },
    { value: "lifestyle_host", label: "Lifestyle Host" },
  ];

const FORMAT_LABELS: Record<JobFormat, string> = {
  influencer_video: "AI Influencer",
  hook_demo: "Hook + Demo",
  slideshow: "Viral Slideshow",
};

const PERSONA_LABELS: Record<CreatorPersona, string> = {
  gen_z_creator: "Gen-Z Creator",
  tech_reviewer: "Tech Reviewer",
  lifestyle_host: "Lifestyle Host",
};

const ACTIVE_STATUSES = new Set<JobStatus>([
  "queued",
  "scripting",
  "rendering",
]);

const PIPELINE_STEPS: ReadonlyArray<{ key: JobStatus; label: string }> = [
  { key: "queued", label: "Queued" },
  { key: "scripting", label: "Scripting" },
  { key: "rendering", label: "Rendering" },
];

type ActionResult =
  | { ok: true; intent: "generate"; jobId: string; message: string }
  | { ok: true; intent: "publish"; jobId: string; message: string }
  | { ok: true; intent: "refresh"; message: string }
  | { ok: false; intent: string; error: string };

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: studioStylesHref },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();
  const shopDomain = session.shop;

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
    isMockEngine: process.env.MOCK_AI === "true",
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
    return { ok: true, intent: "refresh", message: "Studio refreshed" };
  }

  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();

  if (intent === "generate") {
    const shopifyProductId = String(formData.get("shopifyProductId") ?? "");
    const productTitle = String(formData.get("productTitle") ?? "");
    const sourceImageUrl = String(formData.get("sourceImageUrl") ?? "");
    const rawFormat = String(formData.get("format") ?? "influencer_video");
    const rawPersona = String(formData.get("persona") ?? "gen_z_creator");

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

    const persona: CreatorPersona = VALID_PERSONAS.has(
      rawPersona as CreatorPersona,
    )
      ? (rawPersona as CreatorPersona)
      : "gen_z_creator";

    try {
      const { jobId } = await convex.mutation(api.jobs.createGenerationJob, {
        serverSecret,
        shopDomain,
        shopifyProductId,
        productTitle,
        sourceImageUrl,
        format: rawFormat as JobFormat,
        persona,
      });

      return {
        ok: true,
        intent: "generate",
        jobId,
        message: `Queued ${FORMAT_LABELS[rawFormat as JobFormat]} (${PERSONA_LABELS[persona]})`,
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
        message: `Published video to "${productTitle}" gallery`,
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

function getStepIndex(status: JobStatus): number {
  if (status === "queued") return 0;
  if (status === "scripting") return 1;
  if (status === "rendering") return 2;
  return 3;
}

export default function FastlaneStudioWorkbench() {
  const {
    shopDomain,
    isMockEngine,
    shop,
    jobs,
    totalAttributedRevenue,
    products,
  } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ProductStatusFilter>("ALL");
  const [selectedProductId, setSelectedProductId] = useState<string>(
    () => products[0]?.id ?? "",
  );
  const [format, setFormat] = useState<JobFormat>("influencer_video");
  const [persona, setPersona] = useState<CreatorPersona>("gen_z_creator");
  const [selectedJobId, setSelectedJobId] = useState<string>(
    () => jobs[0]?._id ?? "",
  );
  const [copiedJobId, setCopiedJobId] = useState<string | null>(null);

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

  const productCounts = useMemo(() => {
    let active = 0;
    let draft = 0;
    for (const p of products) {
      if (p.status === "ACTIVE") active++;
      else if (p.status === "DRAFT") draft++;
    }
    return { all: products.length, active, draft };
  }, [products]);

  const filteredProducts = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return products.filter((p) => {
      if (statusFilter !== "ALL" && p.status !== statusFilter) return false;
      if (!needle) return true;
      return (
        p.title.toLowerCase().includes(needle) ||
        p.handle.toLowerCase().includes(needle)
      );
    });
  }, [products, searchQuery, statusFilter]);

  const selectedProduct = useMemo(
    () =>
      products.find((p) => p.id === selectedProductId) ?? products[0] ?? null,
    [products, selectedProductId],
  );

  const activeJob = useMemo(
    () => jobs.find((j) => j._id === selectedJobId) ?? jobs[0] ?? null,
    [jobs, selectedJobId],
  );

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

  // Show App Bridge toast and focus newly created job on action completion.
  useEffect(() => {
    if (!fetcher.data) return;
    if (fetcher.data.ok) {
      shopify.toast.show(fetcher.data.message);
      if (fetcher.data.intent === "generate") {
        setSelectedJobId(fetcher.data.jobId);
      }
    } else {
      shopify.toast.show(fetcher.data.error, { isError: true });
    }
  }, [fetcher.data, shopify]);

  const isSubmitting = fetcher.state !== "idle";
  const submittingIntent = fetcher.formData?.get("intent");
  const isGenerating = isSubmitting && submittingIntent === "generate";
  const isPublishing = isSubmitting && submittingIntent === "publish";
  const isRefreshing = isSubmitting && submittingIntent === "refresh";

  const creditsRemaining = shop?.creditsRemaining ?? 0;

  const handleRefresh = () => {
    fetcher.submit({ intent: "refresh" }, { method: "POST" });
  };

  const handleGenerate = () => {
    if (!selectedProduct?.featuredImageUrl || isGenerating) return;
    fetcher.submit(
      {
        intent: "generate",
        shopifyProductId: selectedProduct.id,
        productTitle: selectedProduct.title,
        sourceImageUrl: selectedProduct.featuredImageUrl,
        format,
        persona,
      },
      { method: "POST" },
    );
  };

  const handlePublish = (job: NonNullable<typeof activeJob>) => {
    if (!job.outputVideoUrl || isPublishing) return;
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

  const handleCopyUtmLink = async (job: NonNullable<typeof activeJob>) => {
    const handle = productHandleById.get(job.shopifyProductId);
    const path = handle ? `/products/${handle}` : "/";
    const url = `https://${shopDomain}${path}?utm_source=fastlane&utm_campaign=${job._id}`;

    try {
      await navigator.clipboard.writeText(url);
      setCopiedJobId(job._id);
      shopify.toast.show("Copied! UTM tracking link ready to paste");
      setTimeout(() => {
        setCopiedJobId((prev) => (prev === job._id ? null : prev));
      }, 2000);
    } catch {
      shopify.toast.show("Failed to copy link", { isError: true });
    }
  };

  const canGenerate =
    Boolean(selectedProduct?.featuredImageUrl) &&
    creditsRemaining > 0 &&
    !isGenerating;

  return (
    <div className="fl-workbench">
      {/* 1. Compact Single-Row Top Bar */}
      <header className="fl-topbar">
        <div className="fl-brand">
          <h1 className="fl-wordmark">
            <span className="fl-wordmark-dot" />
            Fastlane Studio
          </h1>
          <span
            className={`fl-engine-pill ${
              isMockEngine ? "fl-engine-pill--mock" : "fl-engine-pill--live"
            }`}
          >
            <span className="fl-engine-dot" />
            {isMockEngine ? "Mock Engine" : "Live Engine"}
          </span>
        </div>

        <div className="fl-topbar-right">
          <div className="fl-kpi-pill">
            <span className="fl-kpi-label">Credits</span>
            <span className="fl-kpi-value">{creditsRemaining}</span>
          </div>
          <div className="fl-kpi-pill">
            <span className="fl-kpi-label">Videos</span>
            <span className="fl-kpi-value">{completedCount}</span>
          </div>
          <div className="fl-kpi-pill">
            <span className="fl-kpi-label">Revenue</span>
            <span className="fl-kpi-value">
              {formatCurrency(totalAttributedRevenue)}
            </span>
          </div>
          <button
            type="button"
            className="fl-icon-btn"
            onClick={handleRefresh}
            disabled={isRefreshing}
          >
            {isRefreshing ? "Syncing…" : "Refresh"}
          </button>
        </div>
      </header>

      {fetcher.data && !fetcher.data.ok && (
        <div className="fl-alert fl-alert--error" role="alert">
          <span>{fetcher.data.error}</span>
        </div>
      )}

      {creditsRemaining === 0 && (
        <div className="fl-alert fl-alert--warn" role="status">
          <span>
            0 credits remaining. Failed renders are automatically refunded.
          </span>
        </div>
      )}

      {/* 2. 2-Column Split-Pane Workspace (55% Left Catalog / 45% Sticky Right Studio) */}
      <div className="fl-split">
        {/* Left Pane: Inventory Selector */}
        <section className="fl-card" aria-label="Product Catalog">
          <div className="fl-catalog-header">
            <input
              type="search"
              className="fl-search-input"
              aria-label="Search products"
              placeholder="Search products…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <div
              className="fl-segmented"
              role="tablist"
              aria-label="Filter products by status"
            >
              {(
                [
                  ["ALL", `All (${productCounts.all})`],
                  ["ACTIVE", `Active (${productCounts.active})`],
                  ["DRAFT", `Draft (${productCounts.draft})`],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === value}
                  className={`fl-seg-btn fl-tabular ${
                    statusFilter === value ? "fl-seg-btn--active" : ""
                  }`}
                  onClick={() => setStatusFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="fl-product-list">
            {filteredProducts.length === 0 ? (
              <div className="fl-empty-stage">
                {products.length === 0
                  ? "No ACTIVE or DRAFT products found in this store."
                  : "No products match your search filter."}
              </div>
            ) : (
              filteredProducts.map((product) => {
                const isSelected = selectedProduct?.id === product.id;
                return (
                  <button
                    key={product.id}
                    type="button"
                    className={`fl-product-row ${
                      isSelected ? "fl-product-row--selected" : ""
                    }`}
                    onClick={() => setSelectedProductId(product.id)}
                  >
                    <div className="fl-product-row-left">
                      {product.featuredImageUrl ? (
                        <img
                          className="fl-thumb"
                          src={product.featuredImageUrl}
                          alt={product.title}
                        />
                      ) : (
                        <div className="fl-thumb-placeholder">No img</div>
                      )}
                      <div className="fl-product-meta">
                        <span className="fl-product-title">
                          {product.title}
                        </span>
                        <span className="fl-product-sub">
                          {product.price ? `$${product.price}` : "No price"}
                          {!product.featuredImageUrl ? " · Needs image" : ""}
                        </span>
                      </div>
                    </div>
                    <span
                      className={`fl-badge ${
                        product.status === "ACTIVE"
                          ? "fl-badge--active"
                          : "fl-badge--draft"
                      }`}
                    >
                      {product.status}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right Pane: Sticky Live Studio Stage */}
        <aside className="fl-right-pane" aria-label="Live Studio Stage">
          {/* Generator Card */}
          <div className="fl-card fl-generator-card">
            {selectedProduct ? (
              <div className="fl-selected-product">
                {selectedProduct.featuredImageUrl ? (
                  <img
                    className="fl-thumb"
                    src={selectedProduct.featuredImageUrl}
                    alt={selectedProduct.title}
                  />
                ) : (
                  <div className="fl-thumb-placeholder">No img</div>
                )}
                <div className="fl-product-meta">
                  <span className="fl-product-title">
                    {selectedProduct.title}
                  </span>
                  <span className="fl-product-sub">
                    {selectedProduct.price
                      ? `$${selectedProduct.price}`
                      : "No price"}{" "}
                    · {selectedProduct.status}
                  </span>
                </div>
              </div>
            ) : (
              <div className="fl-product-sub">Select a product to begin.</div>
            )}

            <div className="fl-control-group">
              <span className="fl-control-label">Format</span>
              <div className="fl-segmented fl-segmented--full">
                {FORMAT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`fl-seg-btn ${
                      format === opt.value ? "fl-seg-btn--active" : ""
                    }`}
                    onClick={() => setFormat(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="fl-control-group">
              <span className="fl-control-label">Creator Persona</span>
              <div className="fl-segmented fl-segmented--full">
                {PERSONA_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`fl-seg-btn ${
                      persona === opt.value ? "fl-seg-btn--active" : ""
                    }`}
                    onClick={() => setPersona(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="fl-primary-btn"
              disabled={!canGenerate}
              onClick={handleGenerate}
            >
              {isGenerating
                ? "Queuing Render…"
                : !selectedProduct?.featuredImageUrl
                  ? "Add a Product Image to Generate"
                  : "Generate AI UGC"}
            </button>
          </div>

          {/* Active / Latest Output Stage + Compact History Strip */}
          <div className="fl-card fl-stage-card">
            <div className="fl-stage-header">
              <span className="fl-stage-title">Studio Output</span>
              {hasActiveJobs && (
                <span className="fl-badge fl-badge--caution">
                  Live polling · 3s
                </span>
              )}
            </div>

            {!activeJob ? (
              <div className="fl-empty-stage">
                <span>
                  Pick a product, format, and persona above to render your first
                  9:16 UGC video.
                </span>
              </div>
            ) : (
              <>
                <div className="fl-output-grid">
                  {/* Left: 9:16 Video or Active Pulse Frame */}
                  {activeJob.status === "completed" &&
                  activeJob.outputVideoUrl ? (
                    <video
                      key={activeJob._id}
                      className="fl-video-frame"
                      controls
                      playsInline
                      preload="metadata"
                      src={activeJob.outputVideoUrl}
                    >
                      <track kind="captions" />
                    </video>
                  ) : (
                    <div className="fl-pulse-frame">
                      <span
                        className={`fl-status-dot ${
                          activeJob.status === "failed"
                            ? "fl-status-dot--failed"
                            : "fl-status-dot--active"
                        }`}
                      />
                      <span style={{ fontSize: "12px", fontWeight: 600 }}>
                        {activeJob.status === "failed"
                          ? "Render Failed"
                          : activeJob.status === "scripting"
                            ? "Writing Script"
                            : activeJob.status === "rendering"
                              ? "Rendering 9:16"
                              : "Queued"}
                      </span>
                    </div>
                  )}

                  {/* Right: Step Progress / Hook / Actions */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "10px",
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      <span className="fl-product-title">
                        {activeJob.productTitle}
                      </span>
                      <div
                        style={{
                          display: "flex",
                          gap: "6px",
                          flexWrap: "wrap",
                        }}
                      >
                        <span className="fl-badge fl-badge--neutral">
                          {FORMAT_LABELS[activeJob.format]}
                        </span>
                        <span className="fl-badge fl-badge--draft">
                          {
                            PERSONA_LABELS[
                              (activeJob.persona as
                                | CreatorPersona
                                | undefined) ?? "gen_z_creator"
                            ]
                          }
                        </span>
                        {activeJob.publishedToShopify && (
                          <span className="fl-badge fl-badge--active">
                            Published
                          </span>
                        )}
                      </div>
                    </div>

                    {ACTIVE_STATUSES.has(activeJob.status) && (
                      <div className="fl-steps">
                        {PIPELINE_STEPS.map((step, idx) => {
                          const currentIdx = getStepIndex(activeJob.status);
                          const cls =
                            idx < currentIdx
                              ? "fl-step fl-step--done"
                              : idx === currentIdx
                                ? "fl-step fl-step--current"
                                : "fl-step";
                          return (
                            <span
                              key={step.key}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                              }}
                            >
                              <span className={cls}>{step.label}</span>
                              {idx < PIPELINE_STEPS.length - 1 && (
                                <span className="fl-step-arrow">→</span>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {activeJob.generatedScript && (
                      <div className="fl-hook-box">
                        <span className="fl-hook-text">
                          &ldquo;{activeJob.generatedScript.hook}&rdquo;
                        </span>
                        <span className="fl-script-body">
                          {activeJob.generatedScript.body}
                        </span>
                      </div>
                    )}

                    {activeJob.status === "failed" &&
                      activeJob.errorMessage && (
                        <div className="fl-alert fl-alert--error">
                          <span>
                            {activeJob.errorMessage} (1 credit refunded)
                          </span>
                        </div>
                      )}

                    {activeJob.status === "completed" &&
                      activeJob.outputVideoUrl && (
                        <div className="fl-stage-actions">
                          <button
                            type="button"
                            className="fl-secondary-btn"
                            onClick={() => handleCopyUtmLink(activeJob)}
                          >
                            {copiedJobId === activeJob._id
                              ? "Copied!"
                              : "Copy UTM Link"}
                          </button>
                          <button
                            type="button"
                            className="fl-publish-btn"
                            disabled={
                              activeJob.publishedToShopify || isPublishing
                            }
                            onClick={() => handlePublish(activeJob)}
                          >
                            {activeJob.publishedToShopify
                              ? "Published to Gallery"
                              : isPublishing
                                ? "Publishing…"
                                : "Publish to Storefront Gallery"}
                          </button>
                        </div>
                      )}

                    <span className="fl-trace" title={activeJob.traceId}>
                      trace:{activeJob.traceId.slice(0, 8)}
                    </span>
                  </div>
                </div>

                {/* Compact History Strip */}
                {jobs.length > 1 && (
                  <div
                    className="fl-history-strip"
                    aria-label="Generated videos history"
                  >
                    {jobs.map((job) => {
                      const isCurrent = job._id === activeJob._id;
                      const dotClass =
                        job.status === "completed"
                          ? "fl-status-dot--completed"
                          : job.status === "failed"
                            ? "fl-status-dot--failed"
                            : "fl-status-dot--active";
                      return (
                        <button
                          key={job._id}
                          type="button"
                          className={`fl-history-pill ${
                            isCurrent ? "fl-history-pill--selected" : ""
                          }`}
                          onClick={() => setSelectedJobId(job._id)}
                        >
                          <span className={`fl-status-dot ${dotClass}`} />
                          <span>
                            {job.productTitle.length > 18
                              ? `${job.productTitle.slice(0, 17)}…`
                              : job.productTitle}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
