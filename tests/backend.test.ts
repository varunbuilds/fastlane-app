/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import schema from "../convex/schema";

const SERVER_SECRET = "test-convex-server-secret";
const SHOP_A = "fastlane-alpha.myshopify.com";
const SHOP_B = "fastlane-beta.myshopify.com";
const SAMPLE_IMAGE = "https://cdn.shopify.com/s/files/1/0000/product.jpg";

// convex-test expects a module map of all Convex function files.
const modules = import.meta.glob("../convex/**/*.*s");

function createTestBackend() {
  return convexTest(schema, modules);
}

describe("Fastlane Convex Backend", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    process.env.CONVEX_SERVER_SECRET = SERVER_SECRET;
    process.env.MOCK_AI = "true";
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("atomically deducts 1 credit per job and rejects when creditsRemaining === 0", async () => {
    const t = createTestBackend();

    await t.mutation(api.shops.upsertShop, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });

    const initial = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(initial.shop?.creditsRemaining).toBe(10);

    // Creating a job deducts 1 credit atomically.
    const { jobId, traceId } = await t.mutation(api.jobs.createGenerationJob, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
      shopifyProductId: "gid://shopify/Product/1001",
      productTitle: "Hydrating Serum",
      sourceImageUrl: SAMPLE_IMAGE,
      format: "influencer_video",
    });
    expect(jobId).toBeTruthy();
    expect(traceId).toBeTruthy();

    const afterOne = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(afterOne.shop?.creditsRemaining).toBe(9);
    expect(afterOne.jobs).toHaveLength(1);

    // Deplete shop credits to 0 and verify rejection with zero side effects.
    await t.run(async (ctx) => {
      const shop = await ctx.db
        .query("shops")
        .withIndex("by_shop_domain", (q) => q.eq("shopDomain", SHOP_A))
        .unique();
      if (!shop) throw new Error("Shop missing");
      await ctx.db.patch("shops", shop._id, { creditsRemaining: 0 });
    });

    await expect(
      t.mutation(api.jobs.createGenerationJob, {
        serverSecret: SERVER_SECRET,
        shopDomain: SHOP_A,
        shopifyProductId: "gid://shopify/Product/1002",
        productTitle: "Vitamin C Cream",
        sourceImageUrl: SAMPLE_IMAGE,
        format: "hook_demo",
      }),
    ).rejects.toThrow(/No credits remaining/);

    const afterReject = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(afterReject.shop?.creditsRemaining).toBe(0);
    expect(afterReject.jobs).toHaveLength(1);
  });

  it("enforces the per-shop concurrency limit of 3 active jobs without blocking other shops", async () => {
    const t = createTestBackend();

    await t.mutation(api.shops.upsertShop, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    await t.mutation(api.shops.upsertShop, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_B,
    });

    // Queue 3 active jobs for SHOP_A (allowed).
    for (let i = 1; i <= 3; i++) {
      await t.mutation(api.jobs.createGenerationJob, {
        serverSecret: SERVER_SECRET,
        shopDomain: SHOP_A,
        shopifyProductId: `gid://shopify/Product/200${i}`,
        productTitle: `Product ${i}`,
        sourceImageUrl: SAMPLE_IMAGE,
        format: "slideshow",
      });
    }

    // 4th active job for SHOP_A must be blocked and must NOT deduct a credit.
    await expect(
      t.mutation(api.jobs.createGenerationJob, {
        serverSecret: SERVER_SECRET,
        shopDomain: SHOP_A,
        shopifyProductId: "gid://shopify/Product/2004",
        productTitle: "Product 4",
        sourceImageUrl: SAMPLE_IMAGE,
        format: "influencer_video",
      }),
    ).rejects.toThrow(/At most 3 jobs can run at once/);

    const shopAData = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(shopAData.shop?.creditsRemaining).toBe(7);
    expect(shopAData.jobs).toHaveLength(3);

    // Multi-tenant isolation: SHOP_B is unaffected by SHOP_A's active queue.
    const shopBJob = await t.mutation(api.jobs.createGenerationJob, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_B,
      shopifyProductId: "gid://shopify/Product/3001",
      productTitle: "Beta Store Product",
      sourceImageUrl: SAMPLE_IMAGE,
      format: "hook_demo",
    });
    expect(shopBJob.jobId).toBeTruthy();
  });

  it("enforces webhook idempotency without double-counting revenue or double-refunding credits", async () => {
    const t = createTestBackend();

    await t.mutation(api.shops.upsertShop, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });

    // 1. Create a job and test Shopify orders/paid webhook idempotency.
    const { jobId: paidJobId } = await t.mutation(
      api.jobs.createGenerationJob,
      {
        serverSecret: SERVER_SECRET,
        shopDomain: SHOP_A,
        shopifyProductId: "gid://shopify/Product/4001",
        productTitle: "Glow Drops",
        sourceImageUrl: SAMPLE_IMAGE,
        format: "influencer_video",
      },
    );

    const firstOrderWebhook = await t.mutation(
      internal.webhooks.processShopifyWebhook,
      {
        webhookId: "shopify-wh-order-999",
        topic: "orders/paid",
        shopDomain: SHOP_A,
        order: {
          orderId: "999000111",
          utmCampaign: paidJobId,
          amount: 149.5,
          currency: "USD",
        },
      },
    );
    expect(firstOrderWebhook).toBe("processed");

    // Duplicate delivery with the exact same webhookId must be ignored.
    const duplicateOrderWebhook = await t.mutation(
      internal.webhooks.processShopifyWebhook,
      {
        webhookId: "shopify-wh-order-999",
        topic: "orders/paid",
        shopDomain: SHOP_A,
        order: {
          orderId: "999000111",
          utmCampaign: paidJobId,
          amount: 149.5,
          currency: "USD",
        },
      },
    );
    expect(duplicateOrderWebhook).toBe("duplicate");

    const afterOrder = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(afterOrder.totalAttributedRevenue).toBe(149.5);

    // 2. Create a second job, move it to rendering with a falRequestId, and
    // verify duplicate FAL error webhooks refund only 1 credit (not 2).
    const { jobId: falJobId } = await t.mutation(api.jobs.createGenerationJob, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
      shopifyProductId: "gid://shopify/Product/4002",
      productTitle: "Night Mask",
      sourceImageUrl: SAMPLE_IMAGE,
      format: "hook_demo",
    });

    // Credits should now be 8 (10 - 2 jobs).
    await t.run(async (ctx) => {
      await ctx.db.patch("ugcJobs", falJobId, {
        status: "rendering",
        falRequestId: "fal-req-idempotent-1",
      });
    });

    const firstFalWebhook = await t.mutation(
      internal.webhooks.processFalWebhook,
      {
        requestId: "fal-req-idempotent-1",
        outcome: { kind: "error", errorMessage: "Render worker timeout" },
      },
    );
    expect(firstFalWebhook).toBe("processed");

    const duplicateFalWebhook = await t.mutation(
      internal.webhooks.processFalWebhook,
      {
        requestId: "fal-req-idempotent-1",
        outcome: { kind: "error", errorMessage: "Render worker timeout" },
      },
    );
    expect(duplicateFalWebhook).toBe("duplicate");

    const afterFalError = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    // 8 + 1 single refund = 9 (never 10).
    expect(afterFalError.shop?.creditsRemaining).toBe(9);
  });

  it("stores/loads Convex Shopify sessions and purges shop + sessions on shop/redact", async () => {
    const t = createTestBackend();

    await t.mutation(api.shops.upsertShop, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });

    await t.mutation(api.sessions.storeSession, {
      serverSecret: SERVER_SECRET,
      sessionId: `offline_${SHOP_A}`,
      shop: SHOP_A,
      state: "nonce-123",
      isOnline: false,
      scope: "read_products,write_products",
      accessToken: "shpat_test_token",
    });

    const loaded = await t.query(api.sessions.loadSession, {
      serverSecret: SERVER_SECRET,
      sessionId: `offline_${SHOP_A}`,
    });
    expect(loaded?.accessToken).toBe("shpat_test_token");

    const byShop = await t.query(api.sessions.findSessionsByShop, {
      serverSecret: SERVER_SECRET,
      shop: SHOP_A,
    });
    expect(byShop).toHaveLength(1);

    // Mandatory compliance webhooks: customers/data_request & customers/redact return processed.
    expect(
      await t.mutation(internal.webhooks.processShopifyWebhook, {
        webhookId: "wh-gdpr-data-req-1",
        topic: "customers/data_request",
        shopDomain: SHOP_A,
      }),
    ).toBe("processed");

    expect(
      await t.mutation(internal.webhooks.processShopifyWebhook, {
        webhookId: "wh-gdpr-cust-redact-1",
        topic: "customers/redact",
        shopDomain: SHOP_A,
      }),
    ).toBe("processed");

    // shop/redact removes the shop record and all its sessions.
    expect(
      await t.mutation(internal.webhooks.processShopifyWebhook, {
        webhookId: "wh-gdpr-shop-redact-1",
        topic: "shop/redact",
        shopDomain: SHOP_A,
      }),
    ).toBe("processed");

    const afterRedactDashboard = await t.query(api.shops.getShopDashboardData, {
      serverSecret: SERVER_SECRET,
      shopDomain: SHOP_A,
    });
    expect(afterRedactDashboard.shop).toBeNull();

    const afterRedactSessions = await t.query(api.sessions.findSessionsByShop, {
      serverSecret: SERVER_SECRET,
      shop: SHOP_A,
    });
    expect(afterRedactSessions).toHaveLength(0);
  });
});
