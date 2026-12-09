import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { api } from "../../convex/_generated/api";
import { FastlaneTopBar } from "../components/FastlaneTopBar";
import {
  formatConvexError,
  getConvexServerClient,
  getConvexServerSecret,
} from "../lib/convex.server";
import { fetchStoreProducts } from "../lib/shopifyGraphql.server";
import { authenticate } from "../shopify.server";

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

const PRESETS: ReadonlyArray<{
  value: JobFormat;
  name: string;
  description: string;
}> = [
  {
    value: "influencer_video",
    name: "Talking Head UGC",
    description: "AI creator speaks a product-tailored hook directly to camera",
  },
  {
    value: "hook_demo",
    name: "UGC + Hook Demo",
    description: "Scroll-stopping opening hook followed by a product showcase",
  },
  {
    value: "slideshow",
    name: "Viral Slideshow",
    description: "Fast-paced aesthetic product reel with punchy captions",
  },
];

const CREATOR_VIBES: ReadonlyArray<{ value: CreatorPersona; label: string }> = [
  { value: "gen_z_creator", label: "Everyday Buyer" },
  { value: "tech_reviewer", label: "Tech Reviewer" },
  { value: "lifestyle_host", label: "Aesthetic Lifestyle" },
];

const ACTIVE_STATUSES = new Set<JobStatus>([
  "queued",
  "scripting",
  "rendering",
]);

type ActionResult =
  | {
      ok: true;
      intent: "generate";
      jobId: string;
      productTitle: string;
      message: string;
    }
  | { ok: true; intent: "refresh"; message: string }
  | { ok: false; intent: string; error: string };

function formatShopName(shopDomain: string): string {
  const slug = shopDomain.replace(/\.myshopify\.com$/i, "");
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function PresetIcon({ format }: { format: JobFormat }) {
  if (format === "influencer_video") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="10" cy="6.5" r="3" stroke="currentColor" strokeWidth="1.5" />
        <path
          d="M4.5 16.25c.75-2.6 2.85-4 5.5-4s4.75 1.4 5.5 4"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (format === "hook_demo") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        aria-hidden="true"
      >
        <rect
          x="3"
          y="4"
          width="14"
          height="12"
          rx="2.5"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M8.5 7.5 13 10l-4.5 2.5v-5Z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
    >
      <rect
        x="3.5"
        y="4.5"
        width="9"
        height="11"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M15 6.5h1a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 16 15.5h-1"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();
  const shopDomain = session.shop;
  const requestedProductId =
    new URL(request.url).searchParams.get("productId") ?? "";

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

  const initialProductId =
    products.find((p) => p.id === requestedProductId)?.id ??
    products[0]?.id ??
    "";

  return {
    shopName: formatShopName(shopDomain),
    initialProductId,
    shop: dashboardData.shop,
    jobs: dashboardData.jobs,
    products,
  };
};

export const action = async ({
  request,
}: ActionFunctionArgs): Promise<ActionResult> => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");
  const shopDomain = session.shop;

  if (intent === "refresh") {
    return { ok: true, intent: "refresh", message: "Store catalog refreshed" };
  }

  if (intent === "generate") {
    const shopifyProductId = String(formData.get("shopifyProductId") ?? "");
    const rawProductTitle = String(formData.get("productTitle") ?? "").trim();
    const promptAngle = String(formData.get("promptAngle") ?? "").trim();
    const sourceImageUrl = String(formData.get("sourceImageUrl") ?? "");
    const rawFormat = String(formData.get("format") ?? "influencer_video");
    const rawPersona = String(formData.get("persona") ?? "gen_z_creator");

    if (!shopifyProductId || !rawProductTitle || !sourceImageUrl) {
      return {
        ok: false,
        intent,
        error: "Add a product photo in Shopify before generating a video.",
      };
    }

    if (!VALID_FORMATS.has(rawFormat as JobFormat)) {
      return {
        ok: false,
        intent,
        error: "Please pick a valid video preset.",
      };
    }

    const persona: CreatorPersona = VALID_PERSONAS.has(
      rawPersona as CreatorPersona,
    )
      ? (rawPersona as CreatorPersona)
      : "gen_z_creator";

    const productContext = promptAngle
      ? `${rawProductTitle} — Offer: ${promptAngle}`.slice(0, 255)
      : rawProductTitle.slice(0, 255);

    try {
      const convex = getConvexServerClient();
      const { jobId } = await convex.mutation(api.jobs.createGenerationJob, {
        serverSecret: getConvexServerSecret(),
        shopDomain,
        shopifyProductId,
        productTitle: productContext,
        sourceImageUrl,
        format: rawFormat as JobFormat,
        persona,
      });

      return {
        ok: true,
        intent: "generate",
        jobId,
        productTitle: rawProductTitle,
        message: `Creating your video for "${rawProductTitle}"`,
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

export default function CreateStudioPage() {
  const { shopName, initialProductId, shop, jobs, products } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const shopify = useAppBridge();
  const pickerRef = useRef<HTMLElement | null>(null);

  const [selectedProductId, setSelectedProductId] =
    useState<string>(initialProductId);
  const [promptAngle, setPromptAngle] = useState("");
  const [format, setFormat] = useState<JobFormat>("influencer_video");
  const [persona, setPersona] = useState<CreatorPersona>("gen_z_creator");
  const [autoHook, setAutoHook] = useState(true);
  const [verticalFormat, setVerticalFormat] = useState(true);

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ProductStatusFilter>("ALL");

  // Sync if user navigates to /app/create?productId=... with a new productId.
  useEffect(() => {
    if (initialProductId) {
      setSelectedProductId(initialProductId);
    }
  }, [initialProductId]);

  const generatingCount = useMemo(
    () => jobs.filter((job) => ACTIVE_STATUSES.has(job.status)).length,
    [jobs],
  );

  const productsWithVideo = useMemo(() => {
    const set = new Set<string>();
    for (const job of jobs) {
      if (job.status === "completed") {
        set.add(job.shopifyProductId);
      }
    }
    return set;
  }, [jobs]);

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

  useEffect(() => {
    if (!fetcher.data) return;
    if (fetcher.data.ok) {
      shopify.toast.show(fetcher.data.message);
      if (fetcher.data.intent === "generate") {
        setPromptAngle("");
      }
    } else {
      shopify.toast.show(fetcher.data.error, { isError: true });
    }
  }, [fetcher.data, shopify]);

  const isSubmitting = fetcher.state !== "idle";
  const submittingIntent = fetcher.formData?.get("intent");
  const isGenerating = isSubmitting && submittingIntent === "generate";
  const isRefreshing = isSubmitting && submittingIntent === "refresh";

  const creditsRemaining = shop?.creditsRemaining ?? 0;
  const canGenerate =
    Boolean(selectedProduct?.featuredImageUrl) &&
    creditsRemaining > 0 &&
    !isGenerating;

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
        promptAngle,
      },
      { method: "POST" },
    );
  };

  const handleRefresh = () => {
    fetcher.submit({ intent: "refresh" }, { method: "POST" });
  };

  return (
    <div className="fl-page">
      <FastlaneTopBar creditsRemaining={creditsRemaining} />

      {/* Subtle Monochrome Status Notices */}
      {generatingCount > 0 && (
        <div className="fl-notice" role="status">
          <div className="fl-notice-left">
            <span className="fl-dot fl-dot--orange" />
            <span>
              {generatingCount} video{generatingCount === 1 ? "" : "s"}{" "}
              generating in Library.
            </span>
          </div>
          <Link to="/app/queue" className="fl-notice-link">
            Open Library
          </Link>
        </div>
      )}

      {fetcher.data?.ok && fetcher.data.intent === "generate" && (
        <div className="fl-notice" role="status">
          <div className="fl-notice-left">
            <span className="fl-dot fl-dot--orange" />
            <span>
              Started creating a video for{" "}
              <strong>{fetcher.data.productTitle}</strong>.
            </span>
          </div>
          <Link to="/app/queue" className="fl-notice-link">
            View in Library
          </Link>
        </div>
      )}

      {fetcher.data && !fetcher.data.ok && (
        <div className="fl-notice" role="alert">
          <div className="fl-notice-left">
            <span className="fl-dot fl-dot--charcoal" />
            <span>{fetcher.data.error}</span>
          </div>
        </div>
      )}

      {/* Editorial Hero & Senna Prompt Composer */}
      <section className="fl-hero" aria-label="Prompt Composer">
        <div className="fl-hero-copy">
          <h1 className="fl-h1">What should Fastlane make for {shopName}?</h1>
          <p className="fl-subtitle">
            Pick a Shopify product below, describe your offer or hook, or select
            a proven UGC preset.
          </p>
        </div>

        <div className="fl-composer-card">
          {/* Attached Shopify Product Bar */}
          <div className="fl-composer-product-bar">
            {selectedProduct ? (
              <div className="fl-product-chip">
                {selectedProduct.featuredImageUrl ? (
                  <img
                    className="fl-thumb-sm"
                    src={selectedProduct.featuredImageUrl}
                    alt={selectedProduct.title}
                  />
                ) : (
                  <div className="fl-thumb-sm fl-thumb-placeholder">—</div>
                )}
                <div className="fl-chip-meta">
                  <span className="fl-chip-title">{selectedProduct.title}</span>
                  <span className="fl-chip-sep">·</span>
                  <span className="fl-caption fl-tabular">
                    {selectedProduct.price
                      ? `$${selectedProduct.price}`
                      : "No price"}
                  </span>
                  <span className="fl-tag">{selectedProduct.status}</span>
                </div>
              </div>
            ) : (
              <span className="fl-caption">No products found in store.</span>
            )}

            <button
              type="button"
              className="fl-btn"
              onClick={() =>
                pickerRef.current?.scrollIntoView({
                  behavior: "smooth",
                  block: "start",
                })
              }
            >
              Change Product
            </button>
          </div>

          {/* Borderless Prompt Textarea */}
          <textarea
            className="fl-composer-textarea"
            aria-label="Ad angle or promo offer"
            maxLength={140}
            placeholder="Describe your ad angle, promo offer, or let Fastlane write the hook automatically..."
            value={promptAngle}
            onChange={(e) => setPromptAngle(e.target.value)}
          />

          {/* Clean Bottom Action Bar */}
          <div className="fl-composer-footer">
            <div className="fl-ghost-group">
              <button
                type="button"
                className={`fl-ghost-pill ${
                  verticalFormat ? "fl-ghost-pill--active" : ""
                }`}
                onClick={() => setVerticalFormat((v) => !v)}
              >
                9:16 Vertical
              </button>
              <button
                type="button"
                className={`fl-ghost-pill ${
                  autoHook ? "fl-ghost-pill--active" : ""
                }`}
                onClick={() => setAutoHook((v) => !v)}
              >
                Auto-Hook
              </button>
              <span className="fl-ghost-pill fl-ghost-pill--static fl-tabular">
                1 credit
              </span>
            </div>

            <div className="fl-composer-cta-group">
              <button
                type="button"
                className="fl-generate-btn"
                disabled={!canGenerate}
                onClick={handleGenerate}
              >
                {isGenerating ? "Generating…" : "Generate"}
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Symmetrical 3-Column Presets Grid */}
      <section className="fl-section" aria-label="Video Presets">
        <div className="fl-section-header">
          <h2 className="fl-card-title">Presets</h2>
          <div
            className="fl-segmented"
            role="radiogroup"
            aria-label="Creator Vibe"
          >
            {CREATOR_VIBES.map((vibe) => (
              <button
                key={vibe.value}
                type="button"
                role="radio"
                aria-checked={persona === vibe.value}
                className={`fl-seg-btn ${
                  persona === vibe.value ? "fl-seg-btn--active" : ""
                }`}
                onClick={() => setPersona(vibe.value)}
              >
                {vibe.label}
              </button>
            ))}
          </div>
        </div>

        <div className="fl-preset-grid">
          {PRESETS.map((preset) => {
            const isSelected = format === preset.value;
            return (
              <button
                key={preset.value}
                type="button"
                className={`fl-preset-card ${
                  isSelected ? "fl-preset-card--selected" : ""
                }`}
                onClick={() => setFormat(preset.value)}
              >
                <span className="fl-preset-icon">
                  <PresetIcon format={preset.value} />
                </span>
                <div>
                  <div className="fl-preset-name">{preset.name}</div>
                  <div className="fl-preset-desc">{preset.description}</div>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Shopify Inventory Picker */}
      <section
        id="product-picker"
        ref={pickerRef}
        className="fl-section"
        aria-label="Shopify Products"
      >
        <div className="fl-section-header">
          <h2 className="fl-card-title">Products</h2>

          <div className="fl-picker-controls">
            <input
              type="search"
              className="fl-search-input"
              aria-label="Search Shopify products"
              placeholder="Search products…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <div className="fl-segmented" role="tablist">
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
            <button
              type="button"
              className="fl-btn"
              onClick={handleRefresh}
              disabled={isRefreshing}
            >
              {isRefreshing ? "Syncing…" : "Sync"}
            </button>
          </div>
        </div>

        {filteredProducts.length === 0 ? (
          <div className="fl-card">
            <div className="fl-empty">
              <h3 className="fl-card-title">
                {products.length === 0
                  ? "No products in your store yet"
                  : "No matching products"}
              </h3>
              <p className="fl-caption">
                {products.length === 0
                  ? "Add a product with a photo in Shopify Admin, then click Sync."
                  : "Try clearing your search or switching the filter."}
              </p>
            </div>
          </div>
        ) : (
          <div className="fl-product-grid">
            {filteredProducts.map((product) => {
              const isSelected = selectedProduct?.id === product.id;
              const needsVideo = !productsWithVideo.has(product.id);
              return (
                <button
                  key={product.id}
                  type="button"
                  className={`fl-sku-card ${
                    isSelected ? "fl-sku-card--selected" : ""
                  }`}
                  onClick={() => setSelectedProductId(product.id)}
                >
                  {product.featuredImageUrl ? (
                    <img
                      className="fl-sku-thumb"
                      src={product.featuredImageUrl}
                      alt={product.title}
                    />
                  ) : (
                    <div className="fl-sku-thumb fl-thumb-placeholder">—</div>
                  )}
                  <div className="fl-sku-meta">
                    <div className="fl-sku-title-row">
                      <span className="fl-sku-title">{product.title}</span>
                      {needsVideo && (
                        <span
                          className="fl-dot fl-dot--orange"
                          title="No video generated yet"
                        />
                      )}
                    </div>
                    <span className="fl-sku-sub">
                      {product.price ? `$${product.price}` : "No price"} ·{" "}
                      {product.status}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
