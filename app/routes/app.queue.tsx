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
import { FastlaneTopBar } from "../components/FastlaneTopBar";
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
type FolderTab = "READY" | "GENERATING" | "LIVE" | "ALL";

const FORMAT_LABELS: Record<JobFormat, string> = {
  influencer_video: "Talking Head UGC",
  hook_demo: "UGC + Hook Demo",
  slideshow: "Viral Slideshow",
};

const PERSONA_LABELS: Record<CreatorPersona, string> = {
  gen_z_creator: "Everyday Buyer",
  tech_reviewer: "Tech Reviewer",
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
    shop: dashboardData.shop,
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
    return { ok: true, intent: "refresh", message: "Library updated" };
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
        error: "This video isn't ready to publish yet.",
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
        message: `Published video to "${productTitle}" product page`,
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
  if (status === "queued") return { percent: 25, label: "Starting studio…" };
  if (status === "scripting") return { percent: 55, label: "Writing hook…" };
  if (status === "rendering") return { percent: 85, label: "Rendering video…" };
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

export default function LibraryPage() {
  const { shopDomain, shop, jobs, products } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<ActionResult>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();

  const [activeFolder, setActiveFolder] = useState<FolderTab>("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [formatFilter, setFormatFilter] = useState<JobFormat | "ALL">("ALL");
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

  const folderCounts = useMemo(() => {
    let readyToPost = 0;
    let generating = 0;
    let liveOnStore = 0;
    for (const j of jobs) {
      if (ACTIVE_STATUSES.has(j.status)) generating++;
      if (j.publishedToShopify) liveOnStore++;
      if (j.status === "completed" && !j.publishedToShopify) readyToPost++;
    }
    return { readyToPost, generating, liveOnStore, all: jobs.length };
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return jobs.filter((job) => {
      if (
        activeFolder === "READY" &&
        !(job.status === "completed" && !job.publishedToShopify)
      ) {
        return false;
      }
      if (activeFolder === "GENERATING" && !ACTIVE_STATUSES.has(job.status)) {
        return false;
      }
      if (activeFolder === "LIVE" && !job.publishedToShopify) {
        return false;
      }
      if (formatFilter !== "ALL" && job.format !== formatFilter) {
        return false;
      }
      if (!needle) return true;
      const hook = job.generatedScript?.hook ?? "";
      return (
        job.productTitle.toLowerCase().includes(needle) ||
        hook.toLowerCase().includes(needle)
      );
    });
  }, [jobs, activeFolder, formatFilter, searchQuery]);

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
      "Trackable link copied!",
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
          <h1 className="fl-h1">Library</h1>
          <p className="fl-subtitle">
            Preview generated videos, copy captions and trackable links, or
            publish to your product pages.
          </p>
        </div>
        <button
          type="button"
          className="fl-btn"
          onClick={handleRefresh}
          disabled={isRefreshing}
        >
          {isRefreshing ? "Updating…" : "Refresh"}
        </button>
      </div>

      {fetcher.data && !fetcher.data.ok && (
        <div className="fl-notice" role="alert">
          <div className="fl-notice-left">
            <span className="fl-dot fl-dot--charcoal" />
            <span>{fetcher.data.error}</span>
          </div>
        </div>
      )}

      {/* Subtle Monochrome Folder-Tab Cards */}
      <section className="fl-folder-grid" aria-label="Library Folders">
        {(
          [
            {
              key: "READY" as const,
              label: "Ready to post",
              count: folderCounts.readyToPost,
              hint: "Completed videos",
            },
            {
              key: "GENERATING" as const,
              label: "Generating",
              count: folderCounts.generating,
              hint: "In progress",
            },
            {
              key: "LIVE" as const,
              label: "Live on store",
              count: folderCounts.liveOnStore,
              hint: "On product pages",
            },
            {
              key: "ALL" as const,
              label: "All assets",
              count: folderCounts.all,
              hint: "Full library",
            },
          ] as const
        ).map((folder) => {
          const isSelected = activeFolder === folder.key;
          return (
            <button
              key={folder.key}
              type="button"
              className={`fl-folder-card ${
                isSelected ? "fl-folder-card--active" : ""
              }`}
              onClick={() => setActiveFolder(folder.key)}
            >
              <div className="fl-folder-top">
                <span className="fl-folder-icon" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none">
                    <path
                      d="M2.5 5.5A1.5 1.5 0 0 1 4 4h4l1.5 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="fl-folder-count">{folder.count}</span>
              </div>
              <div>
                <div className="fl-folder-label">{folder.label}</div>
                <div className="fl-caption">{folder.hint}</div>
              </div>
            </button>
          );
        })}
      </section>

      {/* Search & Preset Filter Controls */}
      <div className="fl-section-header">
        <input
          type="search"
          className="fl-search-input"
          aria-label="Search library"
          placeholder="Search by product or hook…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />

        <div className="fl-segmented" role="tablist" aria-label="Filter preset">
          {(
            [
              ["ALL", "All presets"],
              ["influencer_video", "Talking Head"],
              ["hook_demo", "Hook Demo"],
              ["slideshow", "Slideshow"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={formatFilter === value}
              className={`fl-seg-btn ${
                formatFilter === value ? "fl-seg-btn--active" : ""
              }`}
              onClick={() => setFormatFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* 2-Column Media Cards or Minimalist Empty State */}
      {filteredJobs.length === 0 ? (
        <div className="fl-card">
          <div className="fl-empty">
            <span className="fl-empty-icon" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 20 20" fill="none">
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
            </span>
            <h2 className="fl-card-title">
              {jobs.length === 0 ? "Nothing made yet" : "No videos in this view"}
            </h2>
            <p className="fl-caption">
              {jobs.length === 0
                ? "Pick a product from your store and generate your first vertical video ad."
                : "Try selecting another folder or clearing your search."}
            </p>
            {jobs.length === 0 && (
              <Link to="/app/create" className="fl-generate-btn">
                Make something
              </Link>
            )}
          </div>
        </div>
      ) : (
        <section className="fl-library-grid" aria-label="Video Library">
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
                    <div className="fl-render-frame">
                      {job.status === "failed" ? (
                        <>
                          <span className="fl-dot fl-dot--charcoal" />
                          <span style={{ fontSize: "13px", fontWeight: 500 }}>
                            Generation failed
                          </span>
                          <span className="fl-caption">1 credit returned</span>
                        </>
                      ) : (
                        <>
                          <span className="fl-dot fl-dot--orange" />
                          <span style={{ fontSize: "13px", fontWeight: 500 }}>
                            {progress.label}
                          </span>
                          <div className="fl-progress-track">
                            <div
                              className="fl-progress-fill"
                              style={{ width: `${progress.percent}%` }}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div className="fl-ad-details">
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <h2 className="fl-card-title">{displayTitle}</h2>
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
                          ? "Live on store"
                          : job.status === "completed"
                            ? "Ready to post"
                            : job.status === "failed"
                              ? "Failed"
                              : "Generating"}
                      </span>
                      <span className="fl-tag">{FORMAT_LABELS[job.format]}</span>
                      <span className="fl-tag">{personaLabel}</span>
                    </div>
                  </div>

                  {job.generatedScript ? (
                    <>
                      <div className="fl-surface-box">
                        <span className="fl-eyebrow">3-Second Hook</span>
                        <span className="fl-hook-text">
                          &ldquo;{job.generatedScript.hook}&rdquo;
                        </span>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "3px",
                        }}
                      >
                        <span className="fl-eyebrow">Caption &amp; Script</span>
                        <span className="fl-caption">
                          {job.generatedScript.body}
                        </span>
                      </div>
                    </>
                  ) : isGenerating ? (
                    <div className="fl-surface-box">
                      <span className="fl-caption">
                        Writing your 3-second hook and script for {displayTitle}…
                      </span>
                    </div>
                  ) : null}

                  {job.status === "failed" && (
                    <div className="fl-surface-box">
                      <span className="fl-caption">
                        We couldn&apos;t finish this video. Your 1 credit was
                        returned automatically.
                      </span>
                    </div>
                  )}

                  {job.status === "completed" && job.outputVideoUrl && (
                    <div className="fl-ad-actions">
                      <div className="fl-ad-actions-row">
                        <button
                          type="button"
                          className="fl-btn"
                          onClick={() => handleCopyCaption(job)}
                        >
                          {copiedKey === `caption:${job._id}`
                            ? "Copied"
                            : "Copy Caption"}
                        </button>

                        <button
                          type="button"
                          className="fl-btn"
                          onClick={() => handleCopyLink(job)}
                        >
                          {copiedKey === `link:${job._id}`
                            ? "Copied"
                            : "Copy Link"}
                        </button>
                      </div>

                      {job.publishedToShopify ? (
                        <span className="fl-published-pill">
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 20 20"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="m5 10.5 3.2 3.2L15 7"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                          Live on Product Page
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="fl-charcoal-btn fl-charcoal-btn--full"
                          disabled={isPublishingThis}
                          onClick={() => handlePublish(job)}
                        >
                          {isPublishingThis
                            ? "Publishing…"
                            : "Publish to Product Page"}
                        </button>
                      )}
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
