import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { completeJobTx, failJobTx } from "./jobs";
import { logEvent } from "./lib/security";

const WEBHOOK_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 500;

async function isDuplicateEvent(ctx: MutationCtx, eventId: string) {
  const existing = await ctx.db
    .query("webhookEvents")
    .withIndex("by_event_id", (q) => q.eq("eventId", eventId))
    .first();
  return existing !== null;
}

/**
 * Idempotency check, event recording and job resolution in ONE transaction,
 * so concurrent redeliveries cannot both apply.
 */
export const processFalWebhook = internalMutation({
  args: {
    requestId: v.string(),
    jobIdHint: v.optional(v.string()),
    outcome: v.union(
      v.object({ kind: v.literal("success"), videoUrl: v.string() }),
      v.object({ kind: v.literal("error"), errorMessage: v.string() }),
    ),
  },
  handler: async (ctx, args): Promise<"duplicate" | "processed" | "job_not_found"> => {
    const eventId = `fal:${args.requestId}`;
    if (await isDuplicateEvent(ctx, eventId)) {
      logEvent("INFO", "Duplicate FAL webhook ignored", { falRequestId: args.requestId });
      return "duplicate";
    }

    let job: Doc<"ugcJobs"> | null = await ctx.db
      .query("ugcJobs")
      .withIndex("by_fal_request", (q) => q.eq("falRequestId", args.requestId))
      .first();

    // Fallback: webhook arrived before falRequestId was persisted.
    if (!job && args.jobIdHint) {
      const hintedId = ctx.db.normalizeId("ugcJobs", args.jobIdHint);
      const hinted = hintedId ? await ctx.db.get("ugcJobs", hintedId) : null;
      if (hinted && (hinted.falRequestId === undefined || hinted.falRequestId === args.requestId)) {
        job = hinted;
      }
    }

    if (!job) {
      // Not recorded, so a retry after the job row is linked can still succeed.
      logEvent("WARN", "FAL webhook for unknown request", { falRequestId: args.requestId });
      return "job_not_found";
    }

    await ctx.db.insert("webhookEvents", { eventId, source: "fal", processedAt: Date.now() });

    if (args.outcome.kind === "success") {
      await completeJobTx(ctx, job, args.outcome.videoUrl);
    } else {
      await failJobTx(ctx, job, `Render failed: ${args.outcome.errorMessage}`);
    }
    return "processed";
  },
});

function jobIdFromCampaign(ctx: MutationCtx, utmCampaign: string): Id<"ugcJobs"> | null {
  const candidate = utmCampaign.trim().replace(/^(fastlane|fl)[_-]/i, "");
  return ctx.db.normalizeId("ugcJobs", candidate);
}

export const processShopifyWebhook = internalMutation({
  args: {
    webhookId: v.string(),
    topic: v.string(),
    shopDomain: v.string(),
    order: v.optional(
      v.object({
        orderId: v.string(),
        utmCampaign: v.optional(v.string()),
        amount: v.number(),
        currency: v.string(),
      }),
    ),
  },
  handler: async (ctx, args): Promise<"duplicate" | "processed" | "ignored"> => {
    const eventId = `shopify:${args.webhookId}`;
    if (await isDuplicateEvent(ctx, eventId)) {
      logEvent("INFO", "Duplicate Shopify webhook ignored", {
        webhookId: args.webhookId,
        topic: args.topic,
        shopDomain: args.shopDomain,
      });
      return "duplicate";
    }
    await ctx.db.insert("webhookEvents", { eventId, source: "shopify", processedAt: Date.now() });

    if (args.topic === "app/uninstalled") {
      const shop = await ctx.db
        .query("shops")
        .withIndex("by_shop_domain", (q) => q.eq("shopDomain", args.shopDomain))
        .unique();
      if (shop && shop.isActive) {
        await ctx.db.patch("shops", shop._id, { isActive: false });
      }
      logEvent("INFO", "Shop uninstalled", { shopDomain: args.shopDomain, known: shop !== null });
      return "processed";
    }

    if (args.topic === "orders/paid") {
      const order = args.order;
      if (!order?.utmCampaign) return "ignored";

      const jobId = jobIdFromCampaign(ctx, order.utmCampaign);
      const job = jobId ? await ctx.db.get("ugcJobs", jobId) : null;
      // Tenant isolation: never attribute an order to another shop's job.
      if (!job || job.shopDomain !== args.shopDomain) {
        logEvent("INFO", "Order campaign did not match a job for this shop", {
          shopDomain: args.shopDomain,
          shopifyOrderId: order.orderId,
          utmCampaign: order.utmCampaign,
        });
        return "ignored";
      }

      const existingForOrder = await ctx.db
        .query("attributions")
        .withIndex("by_order_id", (q) => q.eq("shopifyOrderId", order.orderId))
        .take(10);
      if (existingForOrder.some((a) => a.shopDomain === args.shopDomain)) {
        return "duplicate";
      }

      await ctx.db.insert("attributions", {
        shopDomain: args.shopDomain,
        ugcJobId: job._id,
        shopifyOrderId: order.orderId,
        revenueAmount: order.amount,
        currency: order.currency,
        recordedAt: Date.now(),
      });
      logEvent("INFO", "Revenue attributed", {
        traceId: job.traceId,
        jobId: job._id,
        shopDomain: args.shopDomain,
        shopifyOrderId: order.orderId,
        revenueAmount: order.amount,
        currency: order.currency,
      });
      return "processed";
    }

    return "ignored";
  },
});

/** Keeps the idempotency table bounded. */
export const pruneWebhookEvents = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const cutoff = Date.now() - WEBHOOK_EVENT_RETENTION_MS;
    const old = await ctx.db
      .query("webhookEvents")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(PRUNE_BATCH_SIZE);
    for (const event of old) {
      await ctx.db.delete("webhookEvents", event._id);
    }
    if (old.length === PRUNE_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.webhooks.pruneWebhookEvents, {});
    }
    return null;
  },
});
