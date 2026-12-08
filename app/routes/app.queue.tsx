import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Link, useFetcher, useLoaderData, useRevalidator } from "react-router";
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
type CreatorPersona = "gen_z_creator" | "tech_reviewer" | "lifestyle_host";
type JobStatus = "queued" | "scripting" | "rendering" | "completed" | "failed";
type LibraryFilter = "ALL" | "GENERATING" | "READY" | "LIVE";

const FORMAT_LABELS: Record<JobFormat, string> = {
  influencer_video: "UGC Product-in-Hand",
  hook_demo: "3-Sec Scroll-Stopper",
  slideshow: "Viral Slideshow",
};

const PERSONA_LABELS: Record<CreatorPersona, string> = {
  gen_z_creator: "Everyday Buyer",
  tech_reviewer: "Expert Reviewer",
  lifestyle_host: "Aesthetic Lifestyle",
};

const ACTIVE_STATUSES = new Set<JobStatus>([
  "queued",
  "scripting",
  "rendering",
]);

type ActionResult =
  | { ok: true; intent: "publish"; jobId: string; message: string }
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
    jobs: dashboardData.jobs,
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
    return { ok: true, intent: "refresh", message: "Ad Library updated" };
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
        error: "This video isn't ready to add to your product page yet.",
      };
    }

    try {
      await publishVideoToProduct(
        admin,
        shopifyProductId,
        outputVideoUrl,
        `${productTitle} - Product Video`,
      );

      const convex = getConvexServerClient();
      await convex.mutation(api.jobs.markPublished, {
        serverSecret: getConvexServerSecret(),
        shopDomain,
        jobId: jobId as Id<"ugcJobs">,
      });

      return {
        ok: true,
        intent: "publish",
        jobId,
        message: `Added video to "${productTitle}" product page`,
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

function getRenderProgress(status: JobStatus): {
  percent: number;
  label: string;
} {
  if (status === "queued") return { percent: 22, label: "Preparing studio…" };
  if (status === "scripting") return { percent: 55, label: "Writing script…" };
  if (status === "rendering") return { percent: 84, label: "Rendering video…" };
  return { percent: 100, label: "Ready" };
}

function buildCaptionAndHashtags(
  productTitle: string,
  hook: string,
  body: string,
): string {
  const cleanTitle = productTitle.split(" — Offer:")[0] ?? productTitle;
  const tagWord = cleanTitle
    .replace(/[^a-zA-Z0-9\s]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toLowerCase();
  const productTag = tagWord ? `#${tagWord}` : "";
  const hashtags = [
    productTag,
    "#tiktokmademebuyit",
    "#ugccreator",
    "#musthaves",
    "#shopnow",
  ]
    .filter(Boolean)
    .join(" ");

  return `${hook}\n\n${body}\n\n${hashtags}`;
}

export default function AdLibraryPage() {
  const { shopDomain, jobs, products } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();

  const [filter, setFilter] = useState<LibraryFilter>("ALL");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const hasGenerating = useMemo(
    () => jobs.some((job) => ACTIVE_STATUSES.has(job.status)),
    [jobs],
  );

  const productHandleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of products) {
      map.set(p.id, p.handle);
    }
    return map;
  }, [products]);

  const counts = useMemo(() => {
    let generating = 0;
    let ready = 0;
    let live = 0;
    for (const j of jobs) {
      if (ACTIVE_STATUSES.has(j.status)) generating++;
      if (j.status === "completed") ready++;
      if (j.publishedToShopify) live++;
    }
    return { all: jobs.length, generating, ready, live };
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    return jobs.filter((job) => {
      if (filter === "GENERATING") return ACTIVE_STATUSES.has(job.status);
      if (filter === "READY") return job.status === "completed";
      if (filter === "LIVE") return job.publishedToShopify;
      return true;
    });
  }, [jobs, filter]);

  // Automatically check for finished videos every 3 seconds while any ad is generating.
  useEffect(() => {
    if (!hasGenerating) return;
    const interval = setInterval(() => {
      if (revalidator.state === "idle") {
        revalidator.revalidate();
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [hasGenerating, revalidator]);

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
  const submittingJobId = fetcher.formData?.get("jobId");
  const isRefreshing = isSubmitting && submittingIntent === "refresh";

  const copyWithFeedback = async (
    key: string,
    text: string,
    toastMsg: string,
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      shopify.toast.show(toastMsg);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      shopify.toast.show("Couldn't copy to clipboard", { isError: true });
    }
  };

  const handleCopyCaption = (job: (typeof jobs)[number]) => {
    const hook = job.generatedScript?.hook ?? "";
    const body = job.generatedScript?.body ?? "";
    const caption = buildCaptionAndHashtags(job.productTitle, hook, body);
    void copyWithFeedback(
      `caption:${job._id}`,
      caption,
      "Caption & hashtags copied!",
    );
  };

  const handleCopyLink = (job: (typeof jobs)[number]) => {
    const handle = productHandleById.get(job.shopifyProductId);
    const path = handle ? `/products/${handle}` : "/";
    const url = `https://${shopDomain}${path}?utm_source=fastlane&utm_campaign=${job._id}`;
    void copyWithFeedback(
      `link:${job._id}`,
      url,
      "Trackable sales link copied!",
    );
  };

  const handlePublish = (job: (typeof jobs)[number]) => {
    if (!job.outputVideoUrl || isSubmitting) return;
    const cleanTitle =
      job.productTitle.split(" — Offer:")[0] ?? job.productTitle;
    fetcher.submit(
      {
        intent: "publish",
        jobId: job._id,
        shopifyProductId: job.shopifyProductId,
        outputVideoUrl: job.outputVideoUrl,
        productTitle: cleanTitle,
      },
      { method: "POST" },
    );
  };

  const handleRefresh = () => {
    fetcher.submit({ intent: "refresh" }, { method: "POST" });
  };

  return (
    <div className="fl-page">
      {/* Header */}
      <header className="fl-header">
        <div className="fl-header-title-group">
          <span className="fl-brand-eyebrow">
            <span className="fl-brand-mark" />
            Fastlane Studio
          </span>
          <div className="fl-header-title-row">
            <h1 className="fl-h1">Ad Library</h1>
            {hasGenerating && (
              <span className="fl-badge fl-badge--generating">
                <span className="fl-status-dot fl-status-dot--amber" />
                Generating {counts.generating} ad
                {counts.generating === 1 ? "" : "s"}…
              </span>
            )}
          </div>
          <p className="fl-subtitle">
            Preview your vertical video ads, copy ready-to-post captions &amp;
            trackable links, or publish straight to your Shopify product pages.
          </p>
        </div>

        <div className="fl-header-actions">
          <button
            type="button"
            className="fl-secondary-btn"
            onClick={handleRefresh}
            disabled={isRefreshing}
          >
            {isRefreshing ? "Updating…" : "Refresh"}
          </button>
          <Link to="/app" className="fl-primary-btn" style={{ width: "auto", height: "36px", fontSize: "13px" }}>
            + Create Ad
          </Link>
        </div>
      </header>

      {fetcher.data && !fetcher.data.ok && (
        <div className="fl-banner fl-banner--error" role="alert">
          <span>{fetcher.data.error}</span>
        </div>
      )}

      {/* Filter Tabs */}
      <div>
        <div
          className="fl-segmented"
          role="tablist"
          aria-label="Filter ad library"
        >
          {(
            [
              ["ALL", `All Ads (${counts.all})`],
              ["GENERATING", `Generating (${counts.generating})`],
              ["READY", `Ready to Post (${counts.ready})`],
              ["LIVE", `Live on Store (${counts.live})`],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={filter === value}
              className={`fl-seg-btn fl-tabular ${
                filter === value ? "fl-seg-btn--active" : ""
              }`}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 2-Column Social-Ready Ad Cards */}
      {filteredJobs.length === 0 ? (
        <div className="fl-card">
          <div className="fl-empty">
            <h2 className="fl-empty-title">
              {jobs.length === 0
                ? "Your Ad Library is empty"
                : "No ads in this tab"}
            </h2>
            <p className="fl-empty-desc">
              {jobs.length === 0
                ? "Pick a product in Create Ad to generate your first scroll-stopping 9:16 video ad."
                : "Switch tabs above or create a new video ad for another product."}
            </p>
            {jobs.length === 0 && (
              <Link
                to="/app"
                className="fl-primary-btn"
                style={{ width: "auto", height: "40px", fontSize: "13px" }}
              >
                Create Your First Ad →
              </Link>
            )}
          </div>
        </div>
      ) : (
        <section className="fl-library-grid" aria-label="Video Ads">
          {filteredJobs.map((job) => {
            const isGenerating = ACTIVE_STATUSES.has(job.status);
            const isPublishingThis =
              isSubmitting &&
              submittingIntent === "publish" &&
              submittingJobId === job._id;
            const progress = getRenderProgress(job.status);
            const displayTitle =
              job.productTitle.split(" — Offer:")[0] ?? job.productTitle;
            const personaLabel =
              PERSONA_LABELS[
                (job.persona as CreatorPersona | undefined) ?? "gen_z_creator"
              ];

            return (
              <article key={job._id} className="fl-ad-card">
                {/* Left: 9:16 Video Preview or Animated Progress Bar */}
                <div>
                  {job.status === "completed" && job.outputVideoUrl ? (
                    <video
                      className="fl-video-frame"
                      controls
                      playsInline
                      preload="metadata"
                      src={job.outputVideoUrl}
                    >
                      <track kind="captions" />
                    </video>
                  ) : (
                    <div
                      className={`fl-render-frame ${
                        job.status === "failed"
                          ? "fl-render-frame--failed"
                          : ""
                      }`}
                    >
                      {job.status === "failed" ? (
                        <>
                          <span className="fl-status-dot fl-status-dot--red" />
                          <span style={{ fontSize: "13px", fontWeight: 600 }}>
                            Generation Failed
                          </span>
                          <span style={{ fontSize: "11px" }}>
                            1 credit returned
                          </span>
                        </>
                      ) : (
                        <>
                          <span style={{ fontSize: "13px", fontWeight: 600 }}>
                            {progress.label}
                          </span>
                          <div className="fl-progress-track">
                            <div
                              className="fl-progress-fill"
                              style={{ width: `${progress.percent}%` }}
                            />
                          </div>
                          <span style={{ fontSize: "11px", opacity: 0.72 }}>
                            Usually takes ~10 seconds
                          </span>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {/* Right: 3-Second Hook, Voiceover & Caption Copy, 3 Action Buttons */}
                <div className="fl-ad-details">
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <h2 className="fl-card-title">{displayTitle}</h2>
                    <div className="fl-badge-row">
                      {job.publishedToShopify ? (
                        <span className="fl-badge fl-badge--emerald">
                          Live on Store
                        </span>
                      ) : job.status === "completed" ? (
                        <span className="fl-badge fl-badge--emerald">
                          Ready to Post
                        </span>
                      ) : job.status === "failed" ? (
                        <span className="fl-badge fl-badge--critical">
                          Failed
                        </span>
                      ) : (
                        <span className="fl-badge fl-badge--generating">
                          Generating
                        </span>
                      )}
                      <span className="fl-badge fl-badge--neutral">
                        {FORMAT_LABELS[job.format]}
                      </span>
                      <span className="fl-badge fl-badge--draft">
                        {personaLabel}
                      </span>
                    </div>
                  </div>

                  {job.generatedScript ? (
                    <>
                      <div className="fl-hook-callout">
                        <span className="fl-callout-eyebrow">
                          3-Second Hook
                        </span>
                        <span className="fl-hook-text">
                          &ldquo;{job.generatedScript.hook}&rdquo;
                        </span>
                      </div>

                      <div className="fl-caption-box">
                        <span className="fl-callout-eyebrow">
                          Voiceover &amp; Caption Copy
                        </span>
                        <span className="fl-script-body">
                          {job.generatedScript.body}
                        </span>
                      </div>
                    </>
                  ) : isGenerating ? (
                    <div className="fl-hook-callout">
                      <span className="fl-callout-eyebrow">In Progress</span>
                      <span className="fl-script-body">
                        Writing your 3-second hook and creator voiceover for{" "}
                        {displayTitle}…
                      </span>
                    </div>
                  ) : null}

                  {job.status === "failed" && (
                    <div className="fl-banner fl-banner--error">
                      <span>
                        We couldn&apos;t finish this video. Your 1 ad credit was
                        automatically refunded.
                      </span>
                    </div>
                  )}

                  {job.status === "completed" && job.outputVideoUrl && (
                    <div className="fl-ad-actions">
                      <div className="fl-ad-actions-row">
                        <button
                          type="button"
                          className="fl-secondary-btn"
                          onClick={() => handleCopyCaption(job)}
                        >
                          {copiedKey === `caption:${job._id}`
                            ? "Copied!"
                            : "Copy Caption & Hashtags"}
                        </button>

                        <button
                          type="button"
                          className="fl-secondary-btn"
                          onClick={() => handleCopyLink(job)}
                        >
                          {copiedKey === `link:${job._id}`
                            ? "Copied!"
                            : "Copy Trackable Link"}
                        </button>
                      </div>

                      <button
                        type="button"
                        className={`fl-publish-btn ${
                          job.publishedToShopify ? "fl-publish-btn--live" : ""
                        }`}
                        disabled={job.publishedToShopify || isPublishingThis}
                        onClick={() => handlePublish(job)}
                      >
                        {job.publishedToShopify
                          ? "Live on Product Page"
                          : isPublishingThis
                            ? "Adding to Product Page…"
                            : "Add to Product Page"}
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </section>
      )}
    </div>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
