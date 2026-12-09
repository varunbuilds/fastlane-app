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

export default function AnalyticsPage() {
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
    <div className="fl-page fl-page--wide">
      <FastlaneTopBar
        creditsRemaining={creditsRemaining}
        rightSlot={
          <Link to="/app/create" className="fl-btn">
            Create
          </Link>
        }
      />

      <div className="fl-section-header">
        <div>
          <h1 className="fl-h1">Analytics</h1>
          <p className="fl-subtitle">
            Verified Shopify orders and sales driven by your Fastlane video ads.
          </p>
        </div>
        <Link to="/app/queue" className="fl-btn">
          Open Library
        </Link>
      </div>

      {/* 3 Monochrome KPI Cards */}
      <section className="fl-kpi-strip" aria-label="Sales Summary">
        <div className="fl-kpi-card">
          <span className="fl-caption">Attributed Sales</span>
          <span className="fl-kpi-value">
            {formatCurrency(totalAttributedRevenue)}
          </span>
          <span className="fl-caption">
            Revenue from shoppers who clicked your links
          </span>
        </div>

        <div className="fl-kpi-card">
          <span className="fl-caption">Orders Driven</span>
          <span className="fl-kpi-value">{attributions.length}</span>
          <span className="fl-caption">
            Paid checkouts linked to Fastlane ads
          </span>
        </div>

        <div className="fl-kpi-card">
          <span className="fl-caption">Ad Credits Remaining</span>
          <span className="fl-kpi-value">{creditsRemaining}</span>
          <span className="fl-caption">1 credit per generated video ad</span>
        </div>
      </section>

      {/* Attributed Orders Table + 3-Step Guide */}
      <div className="fl-analytics-grid">
        <section className="fl-card" aria-label="Attributed Orders">
          <div className="fl-card-header">
            <h2 className="fl-card-title">Attributed Orders</h2>
            <span className="fl-tag fl-tabular">
              {attributions.length} order{attributions.length === 1 ? "" : "s"}
            </span>
          </div>

          {attributions.length === 0 ? (
            <div className="fl-empty">
              <span className="fl-empty-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none">
                  <path
                    d="M3.5 14.5 7.5 10l3 2.5L16.5 6"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M13 6h3.5v3.5"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <h3 className="fl-card-title">No attributed orders yet</h3>
              <p className="fl-caption">
                Share any video from your Library using its trackable link.
                Completed checkouts appear here automatically.
              </p>
              <Link to="/app/queue" className="fl-btn">
                Go to Library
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
                      <td className="fl-tabular" style={{ fontWeight: 500 }}>
                        #{row.shopifyOrderId}
                      </td>
                      <td>{jobTitleById.get(row.ugcJobId) ?? "Video Ad"}</td>
                      <td className="fl-tabular" style={{ fontWeight: 600 }}>
                        {formatCurrency(row.revenueAmount, row.currency)}
                      </td>
                      <td className="fl-caption">
                        {formatDate(row.recordedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <aside className="fl-card" aria-label="Track TikTok and Reels Sales">
          <div className="fl-card-header">
            <h2 className="fl-card-title">Track TikTok &amp; Reels Sales</h2>
          </div>

          <div className="fl-guide-list">
            <div className="fl-guide-step">
              <span className="fl-guide-num">1</span>
              <div>
                <div className="fl-guide-title">Generate a video ad</div>
                <div className="fl-caption">
                  Select a product on Create, pick a preset, and generate your
                  9:16 vertical ad.
                </div>
              </div>
            </div>

            <div className="fl-guide-step">
              <span className="fl-guide-num">2</span>
              <div>
                <div className="fl-guide-title">Share your trackable link</div>
                <div className="fl-caption">
                  Copy the link from Library and use it in your TikTok bio,
                  Reels sticker, or ad destination URL.
                </div>
              </div>
            </div>

            <div className="fl-guide-step">
              <span className="fl-guide-num">3</span>
              <div>
                <div className="fl-guide-title">Review attributed orders</div>
                <div className="fl-caption">
                  Every paid order from your links is logged here automatically.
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
