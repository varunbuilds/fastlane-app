import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { verifyServerSecret } from "./lib/security";

const MAX_SESSIONS_PER_SHOP = 200;

export const storeSession = mutation({
  args: {
    serverSecret: v.string(),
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
  },
  handler: async (ctx, args): Promise<boolean> => {
    verifyServerSecret(args.serverSecret);

    const existing = await ctx.db
      .query("shopifySessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .first();

    const doc = {
      sessionId: args.sessionId,
      shop: args.shop,
      state: args.state,
      isOnline: args.isOnline,
      scope: args.scope,
      expires: args.expires,
      accessToken: args.accessToken,
      userId: args.userId,
      refreshToken: args.refreshToken,
      refreshTokenExpires: args.refreshTokenExpires,
      onlineAccessInfo: args.onlineAccessInfo,
    };

    if (existing) {
      await ctx.db.replace("shopifySessions", existing._id, doc);
    } else {
      await ctx.db.insert("shopifySessions", doc);
    }
    return true;
  },
});

export const loadSession = query({
  args: {
    serverSecret: v.string(),
    sessionId: v.string(),
  },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);

    return await ctx.db
      .query("shopifySessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .first();
  },
});

export const deleteSession = mutation({
  args: {
    serverSecret: v.string(),
    sessionId: v.string(),
  },
  handler: async (ctx, args): Promise<boolean> => {
    verifyServerSecret(args.serverSecret);

    const existing = await ctx.db
      .query("shopifySessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .first();

    if (existing) {
      await ctx.db.delete("shopifySessions", existing._id);
    }
    return true;
  },
});

export const deleteSessions = mutation({
  args: {
    serverSecret: v.string(),
    sessionIds: v.array(v.string()),
  },
  handler: async (ctx, args): Promise<boolean> => {
    verifyServerSecret(args.serverSecret);

    for (const sessionId of args.sessionIds) {
      const existing = await ctx.db
        .query("shopifySessions")
        .withIndex("by_session_id", (q) => q.eq("sessionId", sessionId))
        .first();
      if (existing) {
        await ctx.db.delete("shopifySessions", existing._id);
      }
    }
    return true;
  },
});

export const findSessionsByShop = query({
  args: {
    serverSecret: v.string(),
    shop: v.string(),
  },
  handler: async (ctx, args) => {
    verifyServerSecret(args.serverSecret);

    return await ctx.db
      .query("shopifySessions")
      .withIndex("by_shop", (q) => q.eq("shop", args.shop))
      .take(MAX_SESSIONS_PER_SHOP);
  },
});
