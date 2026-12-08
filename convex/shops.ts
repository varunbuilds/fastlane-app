import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { assertValidShopDomain, logEvent, verifyServerSecret } from "./lib/security";

export const INITIAL_CREDITS = 10;
const DASHBOARD_JOB_LIMIT = 50;
// Bounded scan for revenue totals. Move to @convex-dev/aggregate if a shop exceeds this.
const ATTRIBUTION_SCAN_LIMIT = 5000;

export async function getShopByDomain(ctx: QueryCtx, shopDomain: string) {
  return await ctx.db
    .query("shops")
    .withIndex("by_shop_domain", (q) => q.eq("shopDomain", shopDomain))
    .unique();
}

/**
 * Called by the Shopify app server after OAuth / on app load.
 * New shops get INITIAL_CREDITS. Existing shops are re-activated but keep their
 * current balance, so uninstall/reinstall cannot be used to farm free credits.
 */
export const upsertShop = mutation({
  args: { serverSecret: v.string(), shopDomain: v.string() },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);
    assertValidShopDomain(args.shopDomain);

    const now = Date.now();
    const existing = await getShopByDomain(ctx, args.shopDomain);

    if (existing) {
      if (!existing.isActive) {
        await ctx.db.patch("shops", existing._id, { isActive: true, installedAt: now });
        logEvent("INFO", "Shop reactivated", { shopDomain: args.shopDomain });
      }
      return existing._id;
    }

    const shopId = await ctx.db.insert("shops", {
      shopDomain: args.shopDomain,
      creditsRemaining: INITIAL_CREDITS,
      isActive: true,
      installedAt: now,
    });
    logEvent("INFO", "Shop installed", { shopDomain: args.shopDomain, credits: INITIAL_CREDITS });
    return shopId;
  },
});

/**
 * Tenant-scoped dashboard data. Requires the server secret: shop domains are
 * public, so an unauthenticated query keyed by domain would leak any tenant's data.
 */
export const getShopDashboardData = query({
  args: { serverSecret: v.string(), shopDomain: v.string() },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);

    const shop = await getShopByDomain(ctx, args.shopDomain);
    if (!shop) {
      return { shop: null, jobs: [], attributions: [], totalAttributedRevenue: 0 };
    }

    const jobs = await ctx.db
      .query("ugcJobs")
      .withIndex("by_shop", (q) => q.eq("shopDomain", args.shopDomain))
      .order("desc")
      .take(DASHBOARD_JOB_LIMIT);

    const attributions = await ctx.db
      .query("attributions")
      .withIndex("by_shop", (q) => q.eq("shopDomain", args.shopDomain))
      .order("desc")
      .take(ATTRIBUTION_SCAN_LIMIT);

    // Amounts are stored in the shop's own currency (shop_money), so summing is safe.
    const totalAttributedRevenue =
      Math.round(attributions.reduce((sum, a) => sum + a.revenueAmount, 0) * 100) / 100;

    return {
      shop,
      jobs,
      attributions: attributions.slice(0, 50),
      totalAttributedRevenue,
    };
  },
});
