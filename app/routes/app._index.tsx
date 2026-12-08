import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Link, useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { api } from "../../convex/_generated/api";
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

const FORMAT_OPTIONS: ReadonlyArray<{
  value: JobFormat;
  label: string;
  description: string;
}> = [
  {
    value: "influencer_video",
    label: "UGC Product-in-Hand",
    description: "Authentic creator showcase",
  },
  {
    value: "hook_demo",
    label: "3-Sec Scroll-Stopper",
    description: "High-retention problem/solution hook",
  },
  {
    value: "slideshow",
    label: "Viral Slideshow",
    description: "Fast-paced aesthetic product reel",
  },
];

const PERSONA_OPTIONS: ReadonlyArray<{ value: CreatorPersona; label: string }> =
  [
    { value: "gen_z_creator", label: "Everyday Buyer" },
    { value: "tech_reviewer", label: "Expert Reviewer" },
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
    shop: dashboardData.shop,
    jobs: dashboardData.jobs,
    totalAttributedRevenue: dashboardData.totalAttributedRevenue,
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
    const offerAngle = String(formData.get("offerAngle") ?? "").trim();
    const sourceImageUrl = String(formData.get("sourceImageUrl") ?? "");
    const rawFormat = String(formData.get("format") ?? "influencer_video");
    const rawPersona = String(formData.get("persona") ?? "gen_z_creator");

    if (!shopifyProductId || !rawProductTitle || !sourceImageUrl) {
      return {
        ok: false,
        intent,
        error: "Add a product photo in Shopify before creating a video ad.",
      };
    }

    if (!VALID_FORMATS.has(rawFormat as JobFormat)) {
      return {
        ok: false,
        intent,
        error: "Please select a valid ad format.",
      };
    }

    const persona: CreatorPersona = VALID_PERSONAS.has(
      rawPersona as CreatorPersona,
    )
      ? (rawPersona as CreatorPersona)
      : "gen_z_creator";

    // Append optional offer/angle to the product context sent to script generation.
    const productContext = offerAngle
      ? `${rawProductTitle} — Offer: ${offerAngle}`.slice(0, 255)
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
        message: `Creating your video ad for "${rawProductTitle}"`,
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

export default function CreateAdPage() {
  const { shop, jobs, totalAttributedRevenue, products } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const shopify = useAppBridge();

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ProductStatusFilter>("ALL");
  const [selectedProductId, setSelectedProductId] = useState<string>(
    () => products[0]?.id ?? "",
  );
  const [format, setFormat] = useState<JobFormat>("influencer_video");
  const [persona, setPersona] = useState<CreatorPersona>("gen_z_creator");
  const [offerAngle, setOfferAngle] = useState("");

  const generatingCount = useMemo(
    () => jobs.filter((job) => ACTIVE_STATUSES.has(job.status)).length,
    [jobs],
  );

  const adsReadyCount = useMemo(
    () => jobs.filter((job) => job.status === "completed").length,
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
        setOfferAngle("");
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
        offerAngle,
      },
      { method: "POST" },
    );
  };

  return (
    <div className="fl-page">
      {/* Brand Header */}
      <header className="fl-header">
        <div className="fl-header-title-group">
          <span className="fl-brand-eyebrow">
            <span className="fl-brand-mark" />
            Fastlane Studio
          </span>
          <h1 className="fl-h1">Create High-Converting Video Ads</h1>
          <p className="fl-subtitle">
            Turn any product in your store into a ready-to-post TikTok, Reels,
            or product page video ad in seconds.
          </p>
        </div>

        <div className="fl-header-actions">
          <button
            type="button"
            className="fl-secondary-btn"
            onClick={handleRefresh}
            disabled={isRefreshing}
          >
            {isRefreshing ? "Refreshing…" : "Refresh Products"}
          </button>
          <Link to="/app/queue" className="fl-secondary-btn">
            Ad Library ({adsReadyCount})
          </Link>
        </div>
      </header>

      {/* Merchant Summary Strip */}
      <section className="fl-kpi-strip" aria-label="Store Summary">
        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Ad Credits Available</span>
            <span className="fl-badge fl-badge--neutral">1 credit / ad</span>
          </div>
          <span className="fl-kpi-value">{creditsRemaining}</span>
          <span className="fl-kpi-meta">
            {creditsRemaining > 0
              ? "Ready to create new video ads"
              : "Add credits to generate more ads"}
          </span>
        </div>

        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Ads Ready</span>
            {generatingCount > 0 && (
              <span className="fl-badge fl-badge--generating">
                {generatingCount} generating
              </span>
            )}
          </div>
          <span className="fl-kpi-value">{adsReadyCount}</span>
          <span className="fl-kpi-meta">
            Ready to post on TikTok, Reels &amp; product pages
          </span>
        </div>

        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Attributed Sales</span>
            <span className="fl-badge fl-badge--emerald">Verified ROI</span>
          </div>
          <span className="fl-kpi-value">
            {formatCurrency(totalAttributedRevenue)}
          </span>
          <span className="fl-kpi-meta">
            Sales driven by Fastlane trackable links
          </span>
        </div>
      </section>

      {/* Generating Banner */}
      {generatingCount > 0 && (
        <div className="fl-banner fl-banner--info" role="status">
          <div className="fl-banner-left">
            <span className="fl-status-dot fl-status-dot--amber" />
            <span>
              <strong>
                {generatingCount} video ad{generatingCount === 1 ? "" : "s"}{" "}
                currently generating.
              </strong>{" "}
              Your finished creative will be ready to preview and post in Ad
              Library shortly.
            </span>
          </div>
          <Link to="/app/queue" className="fl-banner-link">
            Open Ad Library →
          </Link>
        </div>
      )}

      {/* Confirmation Banner */}
      {fetcher.data?.ok && fetcher.data.intent === "generate" && (
        <div className="fl-banner fl-banner--emerald" role="status">
          <div className="fl-banner-left">
            <span className="fl-status-dot fl-status-dot--emerald" />
            <span>
              Started creating your video ad for{" "}
              <strong>{fetcher.data.productTitle}</strong>.
            </span>
          </div>
          <Link to="/app/queue" className="fl-banner-link">
            View in Ad Library →
          </Link>
        </div>
      )}

      {/* Error / Out of Credits Banners */}
      {fetcher.data && !fetcher.data.ok && (
        <div className="fl-banner fl-banner--error" role="alert">
          <span>{fetcher.data.error}</span>
        </div>
      )}

      {creditsRemaining === 0 && (
        <div className="fl-banner fl-banner--warn" role="status">
          <span>
            You have 0 ad credits remaining. If a video ever fails to generate,
            your credit is automatically returned.
          </span>
        </div>
      )}

      {/* Split Workspace: Left Store Catalog / Right Sticky Ad Studio */}
      <div className="fl-catalog-split">
        {/* Left Pane: Store Catalog */}
        <section className="fl-card" aria-label="Store Catalog">
          <div className="fl-card-header">
            <input
              type="search"
              className="fl-search-input"
              aria-label="Search store products"
              placeholder="Search your products…"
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
              <div className="fl-empty">
                <h2 className="fl-empty-title">
                  {products.length === 0
                    ? "No products in your store yet"
                    : "No matching products"}
                </h2>
                <p className="fl-empty-desc">
                  {products.length === 0
                    ? "Add a product with a photo in Shopify Admin, then click Refresh Products to start creating video ads."
                    : "Try clearing your search or switching the filter above."}
                </p>
              </div>
            ) : (
              filteredProducts.map((product) => {
                const isSelected = selectedProduct?.id === product.id;
                const needsVideo = !productsWithVideo.has(product.id);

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
                        <div className="fl-thumb-placeholder">No photo</div>
                      )}
                      <div className="fl-product-meta">
                        <span className="fl-product-title">
                          {product.title}
                        </span>
                        <span className="fl-product-sub">
                          {product.price ? `$${product.price}` : "No price"}
                          {!product.featuredImageUrl
                            ? " · Add a product photo first"
                            : ""}
                        </span>
                      </div>
                    </div>

                    <div className="fl-product-row-badges">
                      {needsVideo && (
                        <span className="fl-badge fl-badge--needs-video">
                          Needs Video
                        </span>
                      )}
                      <span
                        className={`fl-badge ${
                          product.status === "ACTIVE"
                            ? "fl-badge--emerald"
                            : "fl-badge--draft"
                        }`}
                      >
                        {product.status}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right Pane: Sticky Ad Studio */}
        <aside className="fl-sticky-panel" aria-label="Ad Studio">
          <div className="fl-card">
            <div className="fl-card-header">
              <h2 className="fl-card-title">Ad Studio</h2>
              <span className="fl-badge fl-badge--neutral">
                9:16 TikTok &amp; Reels
              </span>
            </div>

            <div className="fl-studio-body">
              {/* Selected Product Hero */}
              {selectedProduct ? (
                <div className="fl-hero-product">
                  {selectedProduct.featuredImageUrl ? (
                    <img
                      className="fl-thumb fl-thumb--hero"
                      src={selectedProduct.featuredImageUrl}
                      alt={selectedProduct.title}
                    />
                  ) : (
                    <div className="fl-thumb-placeholder fl-thumb-placeholder--hero">
                      No photo
                    </div>
                  )}
                  <div className="fl-product-meta">
                    <span className="fl-product-title">
                      {selectedProduct.title}
                    </span>
                    <span className="fl-product-sub">
                      {selectedProduct.price
                        ? `$${selectedProduct.price}`
                        : "Price not set"}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="fl-subtitle">
                  Choose a product on the left to build your ad.
                </p>
              )}

              {/* Step 1: Choose Ad Format */}
              <div className="fl-step-group">
                <span className="fl-step-label">Step 1 · Choose Ad Format</span>
                <div
                  className="fl-format-stack"
                  role="radiogroup"
                  aria-label="Choose Ad Format"
                >
                  {FORMAT_OPTIONS.map((opt) => {
                    const selected = format === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`fl-format-option ${
                          selected ? "fl-format-option--selected" : ""
                        }`}
                        onClick={() => setFormat(opt.value)}
                      >
                        <div>
                          <span className="fl-format-name">{opt.label}</span>
                          <span className="fl-format-desc">
                            {opt.description}
                          </span>
                        </div>
                        <span className="fl-radio-dot" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Step 2: Creator Style */}
              <div className="fl-step-group">
                <span className="fl-step-label">Step 2 · Creator Style</span>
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

              {/* Step 3: Optional Offer / Angle */}
              <div className="fl-step-group">
                <label className="fl-step-label" htmlFor="fl-offer-angle">
                  <span>Step 3 · Offer or Angle</span>
                  <span className="fl-step-optional">Optional</span>
                </label>
                <input
                  id="fl-offer-angle"
                  type="text"
                  className="fl-input"
                  maxLength={100}
                  placeholder="e.g. Free shipping this week or 15% off"
                  value={offerAngle}
                  onChange={(e) => setOfferAngle(e.target.value)}
                />
              </div>

              {/* Primary Obsidian CTA */}
              <button
                type="button"
                className="fl-primary-btn"
                disabled={!canGenerate}
                onClick={handleGenerate}
              >
                {isGenerating
                  ? "Starting Video Ad…"
                  : !selectedProduct?.featuredImageUrl
                    ? "Add a Product Photo to Generate"
                    : "Generate Video Ad (1 Credit)"}
              </button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
