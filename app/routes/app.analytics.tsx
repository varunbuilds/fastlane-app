import { useMemo } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Link, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { api } from "../../convex/_generated/api";
import {
  getConvexServerClient,
  getConvexServerSecret,
} from "../lib/convex.server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const convex = getConvexServerClient();
  const serverSecret = getConvexServerSecret();
  const shopDomain = session.shop;

  await convex.mutation(api.shops.upsertShop, {
    serverSecret,
    shopDomain,
  });

  const dashboardData = await convex.query(api.shops.getShopDashboardData, {
    serverSecret,
    shopDomain,
  });

  return {
    shop: dashboardData.shop,
    jobs: dashboardData.jobs,
    attributions: dashboardData.attributions,
    totalAttributedRevenue: dashboardData.totalAttributedRevenue,
  };
};

function formatCurrency(amount: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

function formatDate(ms: number): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(ms));
}

export default function SalesRoiPage() {
  const { shop, jobs, attributions, totalAttributedRevenue } =
    useLoaderData<typeof loader>();

  const jobTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const job of jobs) {
      const cleanTitle =
        job.productTitle.split(" — Offer:")[0] ?? job.productTitle;
      map.set(job._id, cleanTitle);
    }
    return map;
  }, [jobs]);

  const creditsRemaining = shop?.creditsRemaining ?? 0;

  return (
    <div className="fl-page">
      {/* Header */}
      <header className="fl-header">
        <div className="fl-header-title-group">
          <span className="fl-brand-eyebrow">
            <span className="fl-brand-mark" />
            Fastlane Studio
          </span>
          <h1 className="fl-h1">Sales &amp; ROI</h1>
          <p className="fl-subtitle">
            See every Shopify order and dollar of revenue driven directly by
            your Fastlane video ads.
          </p>
        </div>

        <div className="fl-header-actions">
          <Link to="/app/queue" className="fl-secondary-btn">
            Open Ad Library
          </Link>
          <Link
            to="/app"
            className="fl-primary-btn"
            style={{ width: "auto", height: "36px", fontSize: "13px" }}
          >
            + Create Ad
          </Link>
        </div>
      </header>

      {/* 3 Bold E-Commerce KPI Cards */}
      <section className="fl-kpi-strip" aria-label="Sales and ROI Metrics">
        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Attributed Video Revenue</span>
            <span className="fl-badge fl-badge--emerald">Verified Sales</span>
          </div>
          <span className="fl-kpi-value">
            {formatCurrency(totalAttributedRevenue)}
          </span>
          <span className="fl-kpi-meta">
            Total revenue from shoppers who clicked your video links
          </span>
        </div>

        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Orders Driven</span>
            <span className="fl-badge fl-badge--emerald">Paid Orders</span>
          </div>
          <span className="fl-kpi-value">{attributions.length}</span>
          <span className="fl-kpi-meta">
            Completed checkouts attributed to Fastlane ads
          </span>
        </div>

        <div className="fl-kpi-card">
          <div className="fl-kpi-top">
            <span className="fl-kpi-label">Remaining Ad Credits</span>
            <span className="fl-badge fl-badge--neutral">1 credit / ad</span>
          </div>
          <span className="fl-kpi-value">{creditsRemaining}</span>
          <span className="fl-kpi-meta">
            Available to generate new product video ads
          </span>
        </div>
      </section>

      {/* Attributed Sales Table + 3-Step Merchant Guide */}
      <div className="fl-roi-grid">
        {/* Left: Attributed Sales Table */}
        <section className="fl-card" aria-label="Attributed Sales">
          <div className="fl-card-header">
            <h2 className="fl-card-title">Attributed Sales</h2>
            <span className="fl-badge fl-badge--emerald">
              {attributions.length} Order{attributions.length === 1 ? "" : "s"}
            </span>
          </div>

          {attributions.length === 0 ? (
            <div className="fl-empty">
              <h3 className="fl-empty-title">No attributed sales yet</h3>
              <p className="fl-empty-desc">
                Once you share your video ads with their trackable links on
                TikTok, Instagram Reels, or YouTube Shorts, every completed
                order appears right here automatically.
              </p>
              <Link to="/app/queue" className="fl-secondary-btn">
                Get Trackable Links in Ad Library →
              </Link>
            </div>
          ) : (
            <div className="fl-table-wrap">
              <table className="fl-table">
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Video Campaign</th>
                    <th>Revenue</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {attributions.map((row) => (
                    <tr key={row._id}>
                      <td className="fl-tabular" style={{ fontWeight: 600 }}>
                        #{row.shopifyOrderId}
                      </td>
                      <td>{jobTitleById.get(row.ugcJobId) ?? "Video Ad"}</td>
                      <td
                        className="fl-tabular"
                        style={{ fontWeight: 700, color: "#047857" }}
                      >
                        {formatCurrency(row.revenueAmount, row.currency)}
                      </td>
                      <td className="fl-product-sub">
                        {formatDate(row.recordedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Right: 3-Step Merchant Attribution Guide */}
        <aside
          className="fl-card"
          aria-label="How to Attribute TikTok and Reels Sales"
        >
          <div className="fl-card-header">
            <h2 className="fl-card-title">
              How to Attribute TikTok &amp; Reels Sales
            </h2>
          </div>

          <div className="fl-guide-list">
            <div className="fl-guide-step">
              <span className="fl-guide-num">1</span>
              <div>
                <div className="fl-guide-title">Create your video ad</div>
                <div className="fl-guide-desc">
                  Pick a product in Create Ad, choose your format and creator
                  style, and generate a 9:16 vertical video in seconds.
                </div>
              </div>
            </div>

            <div className="fl-guide-step">
              <span className="fl-guide-num">2</span>
              <div>
                <div className="fl-guide-title">
                  Share with your Trackable Link
                </div>
                <div className="fl-guide-desc">
                  In Ad Library, click &ldquo;Copy Trackable Link&rdquo; and use
                  it in your TikTok bio, Reels sticker, or paid ad destination
                  URL.
                </div>
              </div>
            </div>

            <div className="fl-guide-step">
              <span className="fl-guide-num">3</span>
              <div>
                <div className="fl-guide-title">Watch verified ROI roll in</div>
                <div className="fl-guide-desc">
                  Every time a shopper clicks your link and completes checkout
                  on your store, the order and revenue show up here
                  automatically.
                </div>
              </div>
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
