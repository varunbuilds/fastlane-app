import { Session } from "@shopify/shopify-api";
import type { OnlineAccessInfo } from "@shopify/shopify-api";
import type { SessionStorage } from "@shopify/shopify-app-session-storage";
import { api } from "../../convex/_generated/api";
import type { Doc } from "../../convex/_generated/dataModel";
import {
  getConvexServerClient,
  getConvexServerSecret,
} from "./convex.server";

function rowToSession(row: Doc<"shopifySessions">): Session {
  let onlineAccessInfo: OnlineAccessInfo | undefined;
  if (row.onlineAccessInfo) {
    try {
      onlineAccessInfo = JSON.parse(row.onlineAccessInfo) as OnlineAccessInfo;
    } catch {
      onlineAccessInfo = undefined;
    }
  }

  return new Session({
    id: row.sessionId,
    shop: row.shop,
    state: row.state,
    isOnline: row.isOnline,
    scope: row.scope,
    expires: row.expires !== undefined ? new Date(row.expires) : undefined,
    accessToken: row.accessToken,
    refreshToken: row.refreshToken,
    refreshTokenExpires:
      row.refreshTokenExpires !== undefined
        ? new Date(row.refreshTokenExpires)
        : undefined,
    onlineAccessInfo,
  });
}

/**
 * Serverless Shopify SessionStorage backed by Convex (`shopifySessions` table).
 * Replaces local SQLite Prisma session storage so the app runs cleanly on Vercel.
 */
export class ConvexSessionStorage implements SessionStorage {
  async storeSession(session: Session): Promise<boolean> {
    const convex = getConvexServerClient();
    const userId = session.onlineAccessInfo?.associated_user?.id;

    return await convex.mutation(api.sessions.storeSession, {
      serverSecret: getConvexServerSecret(),
      sessionId: session.id,
      shop: session.shop,
      state: session.state,
      isOnline: session.isOnline,
      scope: session.scope,
      expires: session.expires ? session.expires.getTime() : undefined,
      accessToken: session.accessToken,
      userId: userId !== undefined ? String(userId) : undefined,
      refreshToken: session.refreshToken,
      refreshTokenExpires: session.refreshTokenExpires
        ? session.refreshTokenExpires.getTime()
        : undefined,
      onlineAccessInfo: session.onlineAccessInfo
        ? JSON.stringify(session.onlineAccessInfo)
        : undefined,
    });
  }

  async loadSession(id: string): Promise<Session | undefined> {
    const convex = getConvexServerClient();
    const row = await convex.query(api.sessions.loadSession, {
      serverSecret: getConvexServerSecret(),
      sessionId: id,
    });
    return row ? rowToSession(row) : undefined;
  }

  async deleteSession(id: string): Promise<boolean> {
    const convex = getConvexServerClient();
    return await convex.mutation(api.sessions.deleteSession, {
      serverSecret: getConvexServerSecret(),
      sessionId: id,
    });
  }

  async deleteSessions(ids: string[]): Promise<boolean> {
    if (ids.length === 0) return true;
    const convex = getConvexServerClient();
    return await convex.mutation(api.sessions.deleteSessions, {
      serverSecret: getConvexServerSecret(),
      sessionIds: ids,
    });
  }

  async findSessionsByShop(shop: string): Promise<Session[]> {
    const convex = getConvexServerClient();
    const rows = await convex.query(api.sessions.findSessionsByShop, {
      serverSecret: getConvexServerSecret(),
      shop,
    });
    return rows.map(rowToSession);
  }
}
