import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const jobFormatValidator = v.union(
  v.literal("influencer_video"),
  v.literal("hook_demo"),
  v.literal("slideshow"),
);

export const creatorPersonaValidator = v.union(
  v.literal("gen_z_creator"),
  v.literal("tech_reviewer"),
  v.literal("lifestyle_host"),
);

export const jobStatusValidator = v.union(
  v.literal("queued"),
  v.literal("scripting"),
  v.literal("rendering"),
  v.literal("completed"),
  v.literal("failed"),
);

export const generatedScriptValidator = v.object({
  hook: v.string(),
  body: v.string(),
  visualPrompt: v.string(),
});

export default defineSchema({
  shops: defineTable({
    shopDomain: v.string(),
    creditsRemaining: v.number(),
    isActive: v.boolean(),
    installedAt: v.number(),
  }).index("by_shop_domain", ["shopDomain"]),

  ugcJobs: defineTable({
    shopDomain: v.string(),
    traceId: v.string(),
    shopifyProductId: v.string(),
    productTitle: v.string(),
    sourceImageUrl: v.string(),
    format: jobFormatValidator,
    persona: v.optional(creatorPersonaValidator),
    status: jobStatusValidator,
    generatedScript: v.optional(generatedScriptValidator),
    falRequestId: v.optional(v.string()),
    outputVideoUrl: v.optional(v.string()),
    publishedToShopify: v.boolean(),
    errorMessage: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_shop", ["shopDomain"])
    .index("by_shop_and_status", ["shopDomain", "status"])
    .index("by_fal_request", ["falRequestId"])
    // Cross-tenant index used only by the stale-job reaper so it never scans the whole table.
    .index("by_status_and_updatedAt", ["status", "updatedAt"]),

  webhookEvents: defineTable({
    eventId: v.string(),
    source: v.union(v.literal("shopify"), v.literal("fal")),
    processedAt: v.number(),
  }).index("by_event_id", ["eventId"]),

  attributions: defineTable({
    shopDomain: v.string(),
    ugcJobId: v.id("ugcJobs"),
    shopifyOrderId: v.string(),
    revenueAmount: v.number(),
    currency: v.string(),
    recordedAt: v.number(),
  })
    .index("by_shop", ["shopDomain"])
    .index("by_order_id", ["shopifyOrderId"]),

  shopifySessions: defineTable({
    sessionId: v.string(),
    shop: v.string(),
    state: v.string(),
    isOnline: v.boolean(),
    scope: v.optional(v.string()),
    expires: v.optional(v.number()),
    accessToken: v.optional(v.string()),
    userId: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    refreshTokenExpires: v.optional(v.number()),
    onlineAccessInfo: v.optional(v.string()),
  })
    .index("by_session_id", ["sessionId"])
    .index("by_shop", ["shop"]),
});
