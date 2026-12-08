import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  env,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
} from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import {
  creatorPersonaValidator,
  generatedScriptValidator,
  jobFormatValidator,
} from "./schema";
import { getShopByDomain } from "./shops";
import {
  assertValidShopDomain,
  errorMessage,
  logEvent,
  truncate,
  verifyServerSecret,
} from "./lib/security";

export const MAX_CONCURRENT_JOBS = 3;
const ACTIVE_STATUSES = ["queued", "scripting", "rendering"] as const;
const STALE_JOB_MS = 15 * 60 * 1000;
const REAP_BATCH_SIZE = 100;
const MAX_ERROR_LENGTH = 1000;
const MOCK_RENDER_DELAY_MS = 4000;
// Override with MOCK_VIDEO_URL to point at your own hosted sample.
const SAMPLE_VERTICAL_MP4 = "https://samplelib.com/lib/preview/mp4/sample-vertical-15s.mp4";
const DEFAULT_FAL_MODEL = "fal-ai/kling-video/v2.1/standard/image-to-video";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";
const HTTP_TIMEOUT_MS = 30_000;

type GeneratedScript = { hook: string; body: string; visualPrompt: string };
type JobStatus = Doc<"ugcJobs">["status"];

const isTerminal = (status: JobStatus) => status === "completed" || status === "failed";

// ---------------------------------------------------------------------------
// Shared transactional helpers (also used by webhooks.ts inside one mutation)
// ---------------------------------------------------------------------------

async function refundCredit(ctx: MutationCtx, job: Doc<"ugcJobs">, reason: string) {
  const shop = await getShopByDomain(ctx, job.shopDomain);
  if (!shop) {
    logEvent("WARN", "Refund skipped: shop not found", { traceId: job.traceId, shopDomain: job.shopDomain });
    return;
  }
  await ctx.db.patch("shops", shop._id, { creditsRemaining: shop.creditsRemaining + 1 });
  logEvent("INFO", "Credit refunded", {
    traceId: job.traceId,
    shopDomain: job.shopDomain,
    reason,
    creditsRemaining: shop.creditsRemaining + 1,
  });
}

/** Transitions a job to completed. No-op (returns false) if already terminal. */
export async function completeJobTx(
  ctx: MutationCtx,
  job: Doc<"ugcJobs">,
  outputVideoUrl: string,
): Promise<boolean> {
  if (isTerminal(job.status)) {
    logEvent("WARN", "completeJob ignored: job already terminal", {
      traceId: job.traceId,
      jobId: job._id,
      status: job.status,
    });
    return false;
  }
  await ctx.db.patch("ugcJobs", job._id, {
    status: "completed",
    outputVideoUrl,
    errorMessage: undefined,
    updatedAt: Date.now(),
  });
  logEvent("INFO", "Job completed", { traceId: job.traceId, jobId: job._id, shopDomain: job.shopDomain });
  return true;
}

/**
 * Transitions a job to failed and refunds 1 credit. Refund happens only on the
 * non-terminal -> failed transition, so retries/reaper/webhooks can't double-refund.
 */
export async function failJobTx(
  ctx: MutationCtx,
  job: Doc<"ugcJobs">,
  message: string,
): Promise<boolean> {
  if (isTerminal(job.status)) {
    logEvent("WARN", "failJob ignored: job already terminal", {
      traceId: job.traceId,
      jobId: job._id,
      status: job.status,
    });
    return false;
  }
  const errorText = truncate(message, MAX_ERROR_LENGTH);
  await ctx.db.patch("ugcJobs", job._id, {
    status: "failed",
    errorMessage: errorText,
    updatedAt: Date.now(),
  });
  logEvent("ERROR", "Job failed", {
    traceId: job.traceId,
    jobId: job._id,
    shopDomain: job.shopDomain,
    previousStatus: job.status,
    error: errorText,
  });
  await refundCredit(ctx, job, "job_failed");
  return true;
}

// ---------------------------------------------------------------------------
// Public (server-secret protected) mutations
// ---------------------------------------------------------------------------

export const createGenerationJob = mutation({
  args: {
    serverSecret: v.string(),
    shopDomain: v.string(),
    shopifyProductId: v.string(),
    productTitle: v.string(),
    sourceImageUrl: v.string(),
    format: jobFormatValidator,
    persona: v.optional(creatorPersonaValidator),
  },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);
    assertValidShopDomain(args.shopDomain);

    let imageUrl: URL;
    try {
      imageUrl = new URL(args.sourceImageUrl);
    } catch {
      throw new ConvexError({ code: "INVALID_INPUT", message: "sourceImageUrl must be a valid URL" });
    }
    if (imageUrl.protocol !== "https:") {
      throw new ConvexError({ code: "INVALID_INPUT", message: "sourceImageUrl must use https" });
    }
    const productTitle = args.productTitle.trim();
    if (!productTitle || productTitle.length > 255 || !args.shopifyProductId.trim()) {
      throw new ConvexError({ code: "INVALID_INPUT", message: "Invalid product details" });
    }

    const shop = await getShopByDomain(ctx, args.shopDomain);
    if (!shop || !shop.isActive) {
      throw new ConvexError({ code: "SHOP_NOT_ACTIVE", message: "Shop is not installed or inactive" });
    }
    if (shop.creditsRemaining < 1) {
      throw new ConvexError({ code: "INSUFFICIENT_CREDITS", message: "No credits remaining" });
    }

    // Concurrency guard. Mutations are serializable, so this read + the insert
    // below are atomic: two concurrent calls cannot both pass the limit.
    let activeJobs = 0;
    for (const status of ACTIVE_STATUSES) {
      const rows = await ctx.db
        .query("ugcJobs")
        .withIndex("by_shop_and_status", (q) =>
          q.eq("shopDomain", args.shopDomain).eq("status", status),
        )
        .take(MAX_CONCURRENT_JOBS);
      activeJobs += rows.length;
      if (activeJobs >= MAX_CONCURRENT_JOBS) {
        throw new ConvexError({
          code: "CONCURRENCY_LIMIT",
          message: `At most ${MAX_CONCURRENT_JOBS} jobs can run at once`,
        });
      }
    }

    await ctx.db.patch("shops", shop._id, { creditsRemaining: shop.creditsRemaining - 1 });

    const traceId = crypto.randomUUID();
    const jobId = await ctx.db.insert("ugcJobs", {
      shopDomain: args.shopDomain,
      traceId,
      shopifyProductId: args.shopifyProductId,
      productTitle,
      sourceImageUrl: imageUrl.toString(),
      format: args.format,
      persona: args.persona ?? "gen_z_creator",
      status: "queued",
      publishedToShopify: false,
      updatedAt: Date.now(),
    });

    await ctx.scheduler.runAfter(0, internal.jobs.processUgcPipeline, { jobId });

    logEvent("INFO", "Job created", {
      traceId,
      jobId,
      shopDomain: args.shopDomain,
      format: args.format,
      creditsRemaining: shop.creditsRemaining - 1,
    });
    return { jobId, traceId };
  },
});

export const markPublished = mutation({
  args: { serverSecret: v.string(), shopDomain: v.string(), jobId: v.id("ugcJobs") },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);
    const job = await ctx.db.get("ugcJobs", args.jobId);
    // Same error for "missing" and "other tenant" to avoid leaking job existence.
    if (!job || job.shopDomain !== args.shopDomain) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Job not found" });
    }
    if (job.status !== "completed") {
      throw new ConvexError({ code: "INVALID_STATE", message: "Only completed jobs can be published" });
    }
    if (job.publishedToShopify) return null;
    await ctx.db.patch("ugcJobs", job._id, { publishedToShopify: true, updatedAt: Date.now() });
    logEvent("INFO", "Job published to Shopify", { traceId: job.traceId, jobId: job._id, shopDomain: job.shopDomain });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Internal state transitions
// ---------------------------------------------------------------------------

export const getJob = internalQuery({
  args: { jobId: v.id("ugcJobs") },
  handler: async (ctx, args) => await ctx.db.get("ugcJobs", args.jobId),
});

const ALLOWED_STAGE_TRANSITIONS: Record<JobStatus, ReadonlyArray<JobStatus>> = {
  queued: ["scripting"],
  scripting: ["rendering"],
  rendering: ["rendering"], // re-entry allowed to attach falRequestId
  completed: [],
  failed: [],
};

/** Returns false if the transition is not allowed (e.g. job was reaped meanwhile). */
export const updateJobStage = internalMutation({
  args: {
    jobId: v.id("ugcJobs"),
    status: v.union(v.literal("scripting"), v.literal("rendering")),
    generatedScript: v.optional(generatedScriptValidator),
    falRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<boolean> => {
    const job = await ctx.db.get("ugcJobs", args.jobId);
    if (!job) return false;
    if (!ALLOWED_STAGE_TRANSITIONS[job.status].includes(args.status)) {
      logEvent("WARN", "Rejected stage transition", {
        traceId: job.traceId,
        jobId: job._id,
        from: job.status,
        to: args.status,
      });
      return false;
    }
    await ctx.db.patch("ugcJobs", job._id, {
      status: args.status,
      updatedAt: Date.now(),
      ...(args.generatedScript !== undefined && { generatedScript: args.generatedScript }),
      ...(args.falRequestId !== undefined && { falRequestId: args.falRequestId }),
    });
    logEvent("INFO", "Job stage updated", {
      traceId: job.traceId,
      jobId: job._id,
      from: job.status,
      to: args.status,
      falRequestId: args.falRequestId,
    });
    return true;
  },
});

export const completeJob = internalMutation({
  args: { jobId: v.id("ugcJobs"), outputVideoUrl: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const job = await ctx.db.get("ugcJobs", args.jobId);
    if (!job) return false;
    return await completeJobTx(ctx, job, args.outputVideoUrl);
  },
});

export const failJob = internalMutation({
  args: { jobId: v.id("ugcJobs"), errorMessage: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const job = await ctx.db.get("ugcJobs", args.jobId);
    if (!job) return false;
    return await failJobTx(ctx, job, args.errorMessage);
  },
});

/**
 * Fails jobs stuck in a non-terminal state for > 15 minutes and refunds credits.
 * Also covers 'queued' so a job whose action never started can't hold a
 * concurrency slot forever. Processes in batches and self-continues.
 */
export const reapStaleJobs = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const cutoff = Date.now() - STALE_JOB_MS;
    let reaped = 0;
    let hasMore = false;

    for (const status of ACTIVE_STATUSES) {
      const stale = await ctx.db
        .query("ugcJobs")
        .withIndex("by_status_and_updatedAt", (q) => q.eq("status", status).lt("updatedAt", cutoff))
        .take(REAP_BATCH_SIZE);
      for (const job of stale) {
        logEvent("WARN", "Job timed out", {
          traceId: job.traceId,
          jobId: job._id,
          shopDomain: job.shopDomain,
          status: job.status,
          staleForMs: Date.now() - job.updatedAt,
        });
        if (await failJobTx(ctx, job, `Timed out in '${status}' stage after 15 minutes`)) reaped++;
      }
      if (stale.length === REAP_BATCH_SIZE) hasMore = true;
    }

    if (hasMore) {
      await ctx.scheduler.runAfter(0, internal.jobs.reapStaleJobs, {});
    }
    if (reaped > 0) logEvent("INFO", "Stale job reaper finished", { reaped, hasMore });
    return null;
  },
});

// ---------------------------------------------------------------------------
// Pipeline action
// ---------------------------------------------------------------------------

export const processUgcPipeline = internalAction({
  args: { jobId: v.id("ugcJobs") },
  handler: async (ctx, args): Promise<null> => {
    const job: Doc<"ugcJobs"> | null = await ctx.runQuery(internal.jobs.getJob, { jobId: args.jobId });
    if (!job) {
      logEvent("ERROR", "Pipeline started for missing job", { jobId: args.jobId });
      return null;
    }
    const logCtx = { traceId: job.traceId, jobId: job._id, shopDomain: job.shopDomain };
    const mockVideo = process.env.MOCK_AI === "true";
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY?.trim());
    const useMockScript = !hasGeminiKey && mockVideo;

    try {
      const toScripting: boolean = await ctx.runMutation(internal.jobs.updateJobStage, {
        jobId: job._id,
        status: "scripting",
      });
      if (!toScripting) return null;

      const script = useMockScript ? mockScript(job) : await generateScript(job);
      logEvent("INFO", "Script generated", {
        ...logCtx,
        mock: useMockScript,
        provider: useMockScript ? "mock" : hasGeminiKey ? "gemini" : "openai",
      });

      const toRendering: boolean = await ctx.runMutation(internal.jobs.updateJobStage, {
        jobId: job._id,
        status: "rendering",
        generatedScript: script,
      });
      if (!toRendering) return null;

      if (mockVideo) {
        await sleep(MOCK_RENDER_DELAY_MS);
        await ctx.runMutation(internal.jobs.completeJob, {
          jobId: job._id,
          outputVideoUrl: process.env.MOCK_VIDEO_URL || SAMPLE_VERTICAL_MP4,
        });
        return null;
      }

      const falRequestId = await dispatchToFal(job, script);
      await ctx.runMutation(internal.jobs.updateJobStage, {
        jobId: job._id,
        status: "rendering",
        falRequestId,
      });
      logEvent("INFO", "Dispatched to FAL queue", { ...logCtx, falRequestId });
    } catch (error) {
      logEvent("ERROR", "Pipeline error", { ...logCtx, error: errorMessage(error) });
      await ctx.runMutation(internal.jobs.failJob, {
        jobId: job._id,
        errorMessage: errorMessage(error),
      });
    }
    return null;
  },
});

// ---------------------------------------------------------------------------
// Provider helpers (default runtime; fetch only, no Node built-ins)
// ---------------------------------------------------------------------------

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  return `HTTP ${res.status}: ${truncate(text, 300)}`;
}

const FORMAT_GUIDANCE: Record<Doc<"ugcJobs">["format"], string> = {
  influencer_video:
    "A creator speaking to camera, authentic selfie-style UGC testimonial showing the product in use.",
  hook_demo: "A scroll-stopping first 2 seconds followed by a fast hands-on product demo.",
  slideshow: "A sequence of punchy text-overlay scenes showcasing product benefits.",
};

type CreatorPersona = NonNullable<Doc<"ugcJobs">["persona"]>;

const PERSONA_GUIDANCE: Record<CreatorPersona, string> = {
  gen_z_creator:
    "Gen-Z Creator: high-energy, candid, fast-paced TikTok delivery with relatable everyday language.",
  tech_reviewer:
    "Tech Reviewer: crisp, analytical, detail-oriented breakdown highlighting specs, build quality, and real-world performance.",
  lifestyle_host:
    "Lifestyle Host: warm, polished, aspirational storytelling focused on aesthetic appeal and daily routine upgrades.",
};

function mockScript(job: Doc<"ugcJobs">): GeneratedScript {
  const persona: CreatorPersona = job.persona ?? "gen_z_creator";
  const hookByPersona: Record<CreatorPersona, string> = {
    gen_z_creator: `Okay wait—stop scrolling, you actually need to see ${job.productTitle}.`,
    tech_reviewer: `I tested ${job.productTitle} for a week—here's the honest breakdown.`,
    lifestyle_host: `This one simple upgrade completely elevated my routine: ${job.productTitle}.`,
  };
  return {
    hook: hookByPersona[persona],
    body: `I've tried plenty of alternatives, but ${job.productTitle} genuinely stands out. Here's how it looks in action and why it's worth the switch.`,
    visualPrompt: `Vertical 9:16 handheld UGC video (${PERSONA_GUIDANCE[persona]}), natural lighting, showcasing ${job.productTitle}, close-up product shots, authentic social media style.`,
  };
}

function buildPrompt(job: Doc<"ugcJobs">): string {
  const persona: CreatorPersona = job.persona ?? "gen_z_creator";
  return [
    "You are a top-performing short-form UGC ad scriptwriter for TikTok, Reels and Shorts.",
    `Product: ${job.productTitle}`,
    `Format: ${job.format} — ${FORMAT_GUIDANCE[job.format]}`,
    `Creator Persona: ${PERSONA_GUIDANCE[persona]}`,
    "Return ONLY a JSON object with string fields:",
    '- "hook": a scroll-stopping opening line (max 15 words)',
    '- "body": the spoken/overlay script (max 80 words)',
    '- "visualPrompt": a detailed image-to-video prompt for a vertical 9:16 video (max 120 words), describing camera motion, setting, lighting and action',
  ].join("\n");
}

function parseScript(raw: string): GeneratedScript {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  const parsed: unknown = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object") throw new Error("AI response was not an object");
  const { hook, body, visualPrompt } = parsed as Record<string, unknown>;
  if (typeof hook !== "string" || typeof body !== "string" || typeof visualPrompt !== "string") {
    throw new Error("AI response missing hook/body/visualPrompt");
  }
  if (!hook.trim() || !body.trim() || !visualPrompt.trim()) {
    throw new Error("AI response contained empty fields");
  }
  return {
    hook: truncate(hook.trim(), 300),
    body: truncate(body.trim(), 2000),
    visualPrompt: truncate(visualPrompt.trim(), 2000),
  };
}

async function generateScript(job: Doc<"ugcJobs">): Promise<GeneratedScript> {
  const prompt = buildPrompt(job);

  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    const res = await fetchWithTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                hook: { type: "STRING" },
                body: { type: "STRING" },
                visualPrompt: { type: "STRING" },
              },
              required: ["hook", "body", "visualPrompt"],
            },
          },
        }),
      },
    );
    if (!res.ok) throw new Error(`Gemini request failed: ${await readError(res)}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Gemini returned no content");
    return parseScript(text);
  }

  const openAiKey = process.env.OPENAI_API_KEY;
  if (openAiKey) {
    const res = await fetchWithTimeout("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openAiKey}` },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI request failed: ${await readError(res)}`);
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error("OpenAI returned no content");
    return parseScript(text);
  }

  throw new Error("No AI provider configured (set GEMINI_API_KEY or OPENAI_API_KEY, or MOCK_AI=true)");
}

async function dispatchToFal(job: Doc<"ugcJobs">, script: GeneratedScript): Promise<string> {
  const falKey = requireEnv("FAL_KEY");
  const webhookSecret = requireEnv("FAL_WEBHOOK_SECRET");
  const model = process.env.FAL_MODEL_ID || DEFAULT_FAL_MODEL;

  const webhookUrl = new URL("/webhooks/fal", env.CONVEX_SITE_URL);
  webhookUrl.searchParams.set("token", webhookSecret);
  // Fallback correlation in case the webhook beats the falRequestId write.
  webhookUrl.searchParams.set("jobId", job._id);

  const queueUrl = new URL(`https://queue.fal.run/${model}`);
  queueUrl.searchParams.set("fal_webhook", webhookUrl.toString());

  const res = await fetchWithTimeout(queueUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${falKey}` },
    body: JSON.stringify({
      prompt: truncate(
        `${script.visualPrompt} Vertical 9:16 short-form social video, authentic UGC style.`,
        2400,
      ),
      image_url: job.sourceImageUrl,
      duration: "5",
    }),
  });
  if (!res.ok) throw new Error(`FAL queue submit failed: ${await readError(res)}`);
  const data = (await res.json()) as { request_id?: unknown };
  if (typeof data.request_id !== "string" || !data.request_id) {
    throw new Error("FAL queue response missing request_id");
  }
  return data.request_id;
}
