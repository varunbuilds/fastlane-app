import { useMemo } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { api } from "../../convex/_generated/api";
import { FastlaneTopBar } from "../components/FastlaneTopBar";
import {
  getConvexServerClient,
  getConvexServerSecret,
} from "../lib/convex.server";
import { fetchStoreProducts } from "../lib/shopifyGraphql.server";
import { authenticate } from "../shopify.server";

type JobFormat = "influencer_video" | "hook_demo" | "slideshow";
type JobStatus = "queued" | "scripting" | "rendering" | "completed" | "failed";

const FORMAT_LABELS: Record<JobFormat, string> = {
  influencer_video: "Talking Head UGC",
  hook_demo: "UGC + Hook Demo",
  slideshow: "Viral Slideshow",
};

const ACTIVE_STATUSES = new Set<JobStatus>([
  "queued",
  "scripting",
  "rendering",
]);

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(amount);
}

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
    shop: dashboardData.shop,
    jobs: dashboardData.jobs,
    totalAttributedRevenue: dashboardData.totalAttributedRevenue,
    products,
  };
};

export default function DashboardHomePage() {
  const { shop, jobs, totalAttributedRevenue, products } =
    useLoaderData<typeof loader>();

  const creditsRemaining = shop?.creditsRemaining ?? 0;

  const videosReady = useMemo(
    () => jobs.filter((job) => job.status === "completed").length,
    [jobs],
  );

  const productsMissingVideo = useMemo(() => {
    const completedProductIds = new Set<string>();
    for (const job of jobs) {
      if (job.status === "completed") {
        completedProductIds.add(job.shopifyProductId);
      }
    }
    return products
      .filter((product) => !completedProductIds.has(product.id))
      .slice(0, 4);
  }, [products, jobs]);

  const recentRenders = useMemo(() => jobs.slice(0, 4), [jobs]);

  return (
    <div className="fl-page fl-page--wide">
      <FastlaneTopBar
        creditsRemaining={creditsRemaining}
        rightSlot={
          <Link to="/app/create" className="fl-generate-btn">
            Create AI Ad
          </Link>
        }
      />

      <div className="fl-section-header">
        <div>
          <h1 className="fl-h1">Dashboard</h1>
          <p className="fl-subtitle">
            Track your store&apos;s video coverage, recent renders, and
            attributed sales.
          </p>
        </div>
      </div>

      {/* 3 Tabular KPI Cards */}
      <section className="fl-kpi-strip" aria-label="Dashboard Summary">
        <div className="fl-kpi-card">
          <span className="fl-caption">Ad Credits Remaining</span>
          <span className="fl-kpi-value">{creditsRemaining}</span>
          <span className="fl-caption">1 credit per generated video ad</span>
        </div>

        <div className="fl-kpi-card">
          <span className="fl-caption">Videos Ready</span>
          <span className="fl-kpi-value">{videosReady}</span>
          <span className="fl-caption">
            Ready to post or add to product pages
          </span>
        </div>

        <div className="fl-kpi-card">
          <span className="fl-caption">Attributed Sales</span>
          <span className="fl-kpi-value">
            {formatCurrency(totalAttributedRevenue)}
          </span>
          <span className="fl-caption">
            Verified revenue from trackable links
          </span>
        </div>
      </section>

      {/* Products Missing Video (up to 4) */}
      <section className="fl-section" aria-label="Products Missing Video">
        <div className="fl-section-header">
          <div>
            <h2 className="fl-card-title">Products Missing Video</h2>
            <p className="fl-caption">
              Quick-start an AI UGC ad for products that don&apos;t have a
              Fastlane video yet.
            </p>
          </div>
          <Link to="/app/create" className="fl-btn">
            Browse all products
          </Link>
        </div>

        {productsMissingVideo.length === 0 ? (
          <div className="fl-card">
            <div className="fl-empty">
              <h3 className="fl-card-title">
                {products.length === 0
                  ? "No products in your store yet"
                  : "Every product has a video"}
              </h3>
              <p className="fl-caption">
                {products.length === 0
                  ? "Add a product with a photo in Shopify Admin to start creating video ads."
                  : "All of your active and draft products already have a completed Fastlane video."}
              </p>
              <Link to="/app/create" className="fl-generate-btn">
                Create AI Ad
              </Link>
            </div>
          </div>
        ) : (
          <div className="fl-missing-grid">
            {productsMissingVideo.map((product) => (
              <div key={product.id} className="fl-missing-card">
                <div className="fl-product-chip">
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
                      <span
                        className="fl-dot fl-dot--orange"
                        title="Missing video"
                      />
                    </div>
                    <span className="fl-sku-sub">
                      {product.price ? `$${product.price}` : "No price"} ·{" "}
                      {product.status}
                    </span>
                  </div>
                </div>

                <Link
                  to={`/app/create?productId=${encodeURIComponent(product.id)}`}
                  className="fl-btn"
                  style={{ width: "100%" }}
                >
                  Make Ad →
                </Link>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Recent Renders Compact Preview Row */}
      <section className="fl-section" aria-label="Recent Renders">
        <div className="fl-section-header">
          <h2 className="fl-card-title">Recent Renders</h2>
          <Link to="/app/queue" className="fl-btn">
            View All in Library →
          </Link>
        </div>

        {recentRenders.length === 0 ? (
          <div className="fl-card">
            <div className="fl-empty">
              <h3 className="fl-card-title">Nothing made yet</h3>
              <p className="fl-caption">
                Generate your first vertical video ad and it will appear right
                here.
              </p>
              <Link to="/app/create" className="fl-generate-btn">
                Create AI Ad
              </Link>
            </div>
          </div>
        ) : (
          <div className="fl-recent-grid">
            {recentRenders.map((job) => {
              const isGenerating = ACTIVE_STATUSES.has(job.status);
              const displayTitle =
                job.productTitle.split(" — Offer:")[0] ?? job.productTitle;
              return (
                <Link
                  key={job._id}
                  to="/app/queue"
                  className="fl-recent-card"
                >
                  <div className="fl-recent-thumb-wrap">
                    {job.status === "completed" && job.outputVideoUrl ? (
                      <video
                        className="fl-recent-video"
                        muted
                        playsInline
                        preload="metadata"
                        src={job.outputVideoUrl}
                      >
                        <track kind="captions" />
                      </video>
                    ) : (
                      <div className="fl-recent-placeholder">
                        <span
                          className={`fl-dot ${
                            isGenerating
                              ? "fl-dot--orange"
                              : "fl-dot--charcoal"
                          }`}
                        />
                        <span className="fl-caption">
                          {job.status === "failed" ? "Failed" : "Generating…"}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="fl-recent-meta">
                    <span className="fl-sku-title">{displayTitle}</span>
                    <div className="fl-tag-row">
                      <span className="fl-tag">
                        <span
                          className={`fl-dot ${
                            isGenerating
                              ? "fl-dot--orange"
                              : job.status === "completed"
                                ? "fl-dot--charcoal"
                                : "fl-dot--muted"
                          }`}
                        />
                        {job.publishedToShopify
                          ? "Live"
                          : job.status === "completed"
                            ? "Ready"
                            : job.status === "failed"
                              ? "Failed"
                              : "Generating"}
                      </span>
                      <span className="fl-caption">
                        {FORMAT_LABELS[job.format]}
                      </span>
                    </div>
                  </div>
                </Link>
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
