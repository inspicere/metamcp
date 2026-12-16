import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import express from "express";

import {
  ApiKeyAuthenticatedRequest,
  authenticateApiKey,
} from "@/middleware/api-key-oauth.middleware";
import { lookupEndpoint } from "@/middleware/lookup-endpoint-middleware";
import { rateLimitMiddleware } from "@/middleware/rate-limit.middleware";
import logger from "@/utils/logger";

import { buildAdminToolsOptions } from "../../lib/admin-mcp/build-admin-tools-options";
import { isApiKeyActive } from "../../lib/api-key-status";
import { extractClientHeaders } from "../../lib/metamcp/header-forwarding";
import { MetaMCPHandlerContext } from "../../lib/metamcp/metamcp-middleware/functional-middleware";
import { metaMcpServerPool } from "../../lib/metamcp/metamcp-server-pool";
import { SessionLifetimeManagerImpl } from "../../lib/session-lifetime-manager";
import {
  maxSessionsPerApiKeyFromEnv,
  SessionOwners,
  sessionPrincipalOrNull,
  SessionReservation,
  startRevokedKeySweep,
} from "../../lib/session-owner";

const sseRouter = express.Router();

// Session lifetime manager for SSE sessions
const sessionManager = new SessionLifetimeManagerImpl<Transport>("SSE");

// Who opened each SSE stream. /message is accepted only from the same key (or OAuth user) on the
// same endpoint; anyone else gets the same 404 as an unknown session ID.
const sessionOwners = new SessionOwners();

function getRequestContext(
  req: ApiKeyAuthenticatedRequest,
): Pick<MetaMCPHandlerContext, "endpointName" | "auth"> {
  return {
    endpointName: req.endpointName,
    auth: {
      method: req.authMethod || "none",
      apiKeyUuid: req.apiKeyUuid,
      apiKeyUserId: req.apiKeyUserId,
      oauthUserId: req.oauthUserId,
    },
  };
}

// Cleanup function for a specific session
const cleanupSession = async (sessionId: string, transport?: Transport) => {
  logger.info(`Cleaning up SSE session ${sessionId}`);

  try {
    // Use provided transport or get from session manager
    const sessionTransport = transport || sessionManager.getSession(sessionId);

    if (sessionTransport) {
      logger.info(`Closing transport for session ${sessionId}`);
      await sessionTransport.close();
      logger.info(`Transport cleaned up for session ${sessionId}`);
    } else {
      logger.info(`No transport found for session ${sessionId}`);
    }

    // Remove from session manager
    sessionManager.removeSession(sessionId);
    sessionOwners.delete(sessionId);

    // Clean up MetaMCP server pool session
    // The client's session is over: end it for good, so nothing in flight can reconnect it.
    await metaMcpServerPool.endSession(sessionId);

    logger.info(`Session ${sessionId} cleanup completed successfully`);
  } catch (error) {
    logger.error(`Error during cleanup of session ${sessionId}:`, error);
    // Even if cleanup fails, remove the session from manager to prevent memory leaks
    sessionManager.removeSession(sessionId);
    sessionOwners.delete(sessionId);
    logger.info(`Removed orphaned session ${sessionId} due to cleanup error`);
    throw error;
  }
};

sseRouter.get(
  "/:endpoint_name/sse",
  lookupEndpoint,
  authenticateApiKey,
  rateLimitMiddleware,
  async (req, res) => {
    const authReq = req as ApiKeyAuthenticatedRequest;
    const { namespaceUuid, endpointName } = authReq;
    // The place this request holds under MAX_SESSIONS_PER_API_KEY, until it records its stream
    // or fails.
    let reservation: SessionReservation | undefined;

    try {
      logger.info(
        `New public endpoint SSE connection request for ${endpointName} -> namespace ${namespaceUuid}`,
      );

      // Who is opening the stream. If the auth middleware left the caller's identity out,
      // refuse with 401 before anything is created.
      const principal = sessionPrincipalOrNull(authReq);
      if (principal === null) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }

      // MAX_SESSIONS_PER_API_KEY: take this key's place synchronously, before the first await,
      // so a burst of concurrent requests from one key cannot all see room. A key at its limit
      // ends its own oldest sessions (lib/session-owner.ts). Only API-key sessions are counted;
      // OAuth and unauthenticated ones are not.
      if (authReq.authMethod === "api_key" && authReq.apiKeyUuid) {
        const { reservation: taken, evict } = sessionOwners.reserve(
          authReq.apiKeyUuid,
          maxSessionsPerApiKeyFromEnv(),
        );
        reservation = taken;
        if (evict.length > 0) {
          logger.info(
            `Ending ${evict.length} oldest session(s) of API key ${authReq.apiKeyUuid} at MAX_SESSIONS_PER_API_KEY`,
          );
          await Promise.allSettled(evict.map((sid) => cleanupSession(sid)));
        }
      }

      const webAppTransport = new SSEServerTransport(
        `/metamcp/${endpointName}/message`,
        res,
      );
      logger.info("Created public endpoint SSE transport");

      const sessionId = webAppTransport.sessionId;

      // Extract client request headers for per-server header forwarding
      const clientRequestHeaders = extractClientHeaders(req.headers);

      const adminTools = await buildAdminToolsOptions(
        authReq.endpoint,
        authReq,
      );

      // Get or create MetaMCP server instance from the pool
      const mcpServerInstance = await metaMcpServerPool.getServer(
        sessionId,
        namespaceUuid,
        false,
        clientRequestHeaders,
        adminTools,
        getRequestContext(authReq),
      );
      if (!mcpServerInstance) {
        throw new Error("Failed to get MetaMCP server instance from pool");
      }

      logger.info(
        `Using MetaMCP server instance for public endpoint session ${sessionId}`,
      );

      // Record the owner. If a newer stream of the same key took this place while it was being
      // set up, end this one and answer 409.
      if (reservation) {
        if (!sessionOwners.commit(reservation, sessionId, principal)) {
          logger.info(
            `SSE session ${sessionId} superseded by a newer session of the same API key (MAX_SESSIONS_PER_API_KEY)`,
          );
          await cleanupSession(sessionId, webAppTransport).catch(() => {});
          // The transport was never started, so closing it sent nothing. Answer as streamable
          // HTTP does.
          if (!res.headersSent) {
            res.status(409).json({
              error: "Session superseded",
              message:
                "A newer session of this API key took its place (MAX_SESSIONS_PER_API_KEY)",
            });
          } else {
            res.end();
          }
          return;
        }
      } else {
        sessionOwners.set(sessionId, principal);
      }

      sessionManager.addSession(sessionId, webAppTransport);

      // Handle cleanup when connection closes
      res.on("close", async () => {
        logger.info(
          `Public endpoint SSE connection closed for session ${sessionId}`,
        );
        await cleanupSession(sessionId);
      });

      await mcpServerInstance.server.connect(webAppTransport);
    } catch (error) {
      if (reservation) sessionOwners.release(reservation);
      logger.error("Error in public endpoint /sse route:", error);
      res.status(500).json(error);
    }
  },
);

sseRouter.post(
  "/:endpoint_name/message",
  lookupEndpoint,
  authenticateApiKey,
  rateLimitMiddleware,
  async (req, res) => {
    // const authReq = req as ApiKeyAuthenticatedRequest;
    // const { namespaceUuid, endpointName } = authReq;

    try {
      const sessionId = req.query.sessionId;
      // logger.info(
      //   `Received POST message for public endpoint ${endpointName} -> namespace ${namespaceUuid} sessionId ${sessionId}`,
      // );

      const transport = sessionManager.getSession(
        sessionId as string,
      ) as SSEServerTransport;
      const principal = sessionPrincipalOrNull(
        req as ApiKeyAuthenticatedRequest,
      );
      if (
        !transport ||
        principal === null ||
        !sessionOwners.owns(sessionId as string, principal)
      ) {
        res.status(404).end("Session not found");
        return;
      }
      await transport.handlePostMessage(req, res);
    } catch (error) {
      logger.error("Error in public endpoint /message route:", error);
      res.status(500).json(error);
    }
  },
);

// Initialize automatic cleanup timer using session manager
sessionManager.startCleanupTimer(async (sessionId, transport) => {
  await cleanupSession(sessionId, transport);
});

// A revoked key's open streams end within one sweep (lib/session-owner.ts).
startRevokedKeySweep(sessionOwners, isApiKeyActive, (sessionId) =>
  cleanupSession(sessionId),
);

export { sessionOwners as sseSessionOwners };
export default sseRouter;
