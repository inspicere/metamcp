import { randomUUID } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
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

const streamableHttpRouter = express.Router();

// Session lifetime manager for StreamableHTTP sessions
const sessionManager =
  new SessionLifetimeManagerImpl<StreamableHTTPServerTransport>(
    "StreamableHTTP",
  );

// Who created each session. A session is used only with the key (or OAuth user) that created it,
// on the endpoint it was created on; anyone else gets the same 404 as an unknown session ID.
const sessionOwners = new SessionOwners();

// The session's transport, if it exists and belongs to the caller of `req`.
const ownedTransport = (
  req: express.Request,
  sessionId: string | undefined,
): StreamableHTTPServerTransport | undefined => {
  if (!sessionId) return undefined;
  const transport = sessionManager.getSession(sessionId);
  if (!transport) return undefined;
  const principal = sessionPrincipalOrNull(req as ApiKeyAuthenticatedRequest);
  if (principal === null) return undefined;
  return sessionOwners.owns(sessionId, principal) ? transport : undefined;
};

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

function normalizeStreamableHttpAcceptHeader(req: express.Request) {
  const acceptHeader = req.headers.accept;
  const acceptsJson =
    typeof acceptHeader === "string" &&
    acceptHeader.includes("application/json");
  const acceptsEventStream =
    typeof acceptHeader === "string" &&
    acceptHeader.includes("text/event-stream");

  // SDK requires both types in Accept to pass validation (returns 406 otherwise).
  if (!acceptsJson || !acceptsEventStream) {
    req.headers.accept = "application/json, text/event-stream";
  }
}

function getSafeHeaders(req: express.Request): Record<string, unknown> {
  const headers = { ...req.headers };
  if (headers.authorization) {
    headers.authorization = "<redacted>";
  }
  if (headers["x-api-key"]) {
    headers["x-api-key"] = "<redacted>";
  }
  return headers;
}

// Cleanup function for a specific session
const cleanupSession = async (
  sessionId: string,
  transport?: StreamableHTTPServerTransport,
) => {
  logger.info(`Cleaning up StreamableHTTP session ${sessionId}`);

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

// No /health/sessions route. Upstream served one without auth that listed every live session
// ID, and a session ID is all another key holder needs to attach to someone else's session.

streamableHttpRouter.get(
  "/:endpoint_name/mcp",
  lookupEndpoint,
  authenticateApiKey,
  rateLimitMiddleware,
  async (req, res) => {
    // const authReq = req as ApiKeyAuthenticatedRequest;
    // const { namespaceUuid, endpointName } = authReq;
    const sessionId = req.headers["mcp-session-id"] as string;

    // logger.info(
    //   `Received GET message for public endpoint ${endpointName} -> namespace ${namespaceUuid} sessionId ${sessionId}`,
    // );

    try {
      logger.info(`Looking up existing session: ${sessionId}`);
      logger.info(`Available sessions:`, sessionManager.getSessionIds());

      const transport = ownedTransport(req, sessionId);
      if (!transport) {
        logger.info(`Session ${sessionId} not found for this caller`);
        res.status(404).end("Session not found");
        return;
      } else {
        logger.info(`Found session ${sessionId}, handling request`);
        normalizeStreamableHttpAcceptHeader(req);
        await transport.handleRequest(req, res);
      }
    } catch (error) {
      logger.error("Error in public endpoint /mcp route:", error);
      res.status(500).json(error);
    }
  },
);

streamableHttpRouter.post(
  "/:endpoint_name/mcp",
  lookupEndpoint,
  authenticateApiKey,
  rateLimitMiddleware,
  async (req, res) => {
    const authReq = req as ApiKeyAuthenticatedRequest;
    const { namespaceUuid, endpointName } = authReq;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    // Log authentication information for debugging
    logger.info(`POST /mcp request for endpoint: ${endpointName}`);
    logger.info(`Authentication method: ${authReq.authMethod || "none"}`);
    logger.info(`Session ID: ${sessionId || "new session"}`);
    logger.info("StreamableHTTP request headers:", getSafeHeaders(req));

    res.on("finish", () => {
      logger.info(
        `StreamableHTTP response finished with status ${res.statusCode}`,
      );
      logger.info("StreamableHTTP response headers:", res.getHeaders());
    });

    if (!sessionId) {
      // The place this request holds under MAX_SESSIONS_PER_API_KEY, until it records its session
      // or fails.
      let reservation: SessionReservation | undefined;
      try {
        logger.info(
          `New public endpoint StreamableHttp connection request for ${endpointName} -> namespace ${namespaceUuid}`,
        );

        // Who is creating the session. If the auth middleware left the caller's identity out,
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

        // Generate session ID upfront
        const newSessionId = randomUUID();
        logger.info(
          `Generated new session ID: ${newSessionId} for endpoint: ${endpointName}`,
        );

        // Extract client request headers for per-server header forwarding
        const clientRequestHeaders = extractClientHeaders(req.headers);

        const adminTools = await buildAdminToolsOptions(
          authReq.endpoint,
          authReq,
        );

        // Get or create MetaMCP server instance from the pool
        const mcpServerInstance = await metaMcpServerPool.getServer(
          newSessionId,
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
          `Using MetaMCP server instance for public endpoint session ${newSessionId} (endpoint: ${endpointName})`,
        );

        // Create transport with the predetermined session ID
        const transport = new StreamableHTTPServerTransport({
          enableJsonResponse: true,
          sessionIdGenerator: () => newSessionId,
          onsessioninitialized: async (sessionId) => {
            try {
              logger.info(`Session initialized for sessionId: ${sessionId}`);
            } catch (error) {
              logger.error(
                `Error initializing public endpoint session ${sessionId}:`,
                error,
              );
            }
          },
        });

        // Note: Cleanup is handled explicitly via DELETE requests
        // StreamableHTTP is designed to persist across multiple requests
        logger.info("Created public endpoint StreamableHttp transport");
        logger.info(
          `Session ${newSessionId} will be cleaned up when DELETE request is received`,
        );

        // Record the owner. If a newer session of the same key took this place while it was
        // being built, end what was built and say so.
        if (reservation) {
          if (!sessionOwners.commit(reservation, newSessionId, principal)) {
            logger.info(
              `Session ${newSessionId} superseded by a newer session of the same API key (MAX_SESSIONS_PER_API_KEY)`,
            );
            await cleanupSession(newSessionId, transport).catch(() => {});
            res.status(409).json({
              error: "Session superseded",
              message:
                "A newer session of this API key took its place (MAX_SESSIONS_PER_API_KEY)",
            });
            return;
          }
        } else {
          sessionOwners.set(newSessionId, principal);
        }

        // Store transport reference
        sessionManager.addSession(newSessionId, transport);

        logger.info(
          `Public Endpoint Client <-> Proxy sessionId: ${newSessionId} for endpoint ${endpointName} -> namespace ${namespaceUuid}`,
        );
        logger.info(`Stored transport for sessionId: ${newSessionId}`);
        logger.info(`Current stored sessions:`, sessionManager.getSessionIds());
        logger.info(
          `Total active sessions: ${sessionManager.getSessionCount()}`,
        );

        // Connect the server to the transport before handling the request
        await mcpServerInstance.server.connect(transport);

        // Now handle the request - server is guaranteed to be ready
        normalizeStreamableHttpAcceptHeader(req);
        res.type("application/json");
        await transport.handleRequest(req, res);
      } catch (error) {
        if (reservation) sessionOwners.release(reservation);
        logger.error("Error in public endpoint /mcp POST route:", error);

        // Provide more detailed error information
        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        res.status(500).json({
          error: "Internal server error",
          message: errorMessage,
          endpoint: endpointName,
          timestamp: new Date().toISOString(),
        });
      }
    } else {
      // logger.info(
      //   `Received POST message for public endpoint ${endpointName} -> namespace ${namespaceUuid} sessionId ${sessionId}`,
      // );
      logger.info(`Available session IDs:`, sessionManager.getSessionIds());
      logger.info(`Looking for sessionId: ${sessionId}`);
      try {
        logger.info(`Looking up existing session: ${sessionId}`);
        logger.info(`Available sessions:`, sessionManager.getSessionIds());

        const transport = ownedTransport(req, sessionId);
        if (!transport) {
          logger.error(
            `Transport not found for sessionId ${sessionId} and this caller. Available sessions:`,
            sessionManager.getSessionIds(),
          );
          res.status(404).json({
            error: "Session not found",
            message: `Transport not found for sessionId ${sessionId}`,
            timestamp: new Date().toISOString(),
          });
        } else {
          logger.info(`Found session ${sessionId}, handling request`);
          normalizeStreamableHttpAcceptHeader(req);
          res.type("application/json");
          await transport.handleRequest(req, res);
        }
      } catch (error) {
        logger.error("Error in public endpoint /mcp route:", error);

        const errorMessage =
          error instanceof Error ? error.message : "Unknown error";
        res.status(500).json({
          error: "Internal server error",
          message: errorMessage,
          session_id: sessionId,
          endpoint: endpointName,
          timestamp: new Date().toISOString(),
        });
      }
    }
  },
);

streamableHttpRouter.delete(
  "/:endpoint_name/mcp",
  lookupEndpoint,
  authenticateApiKey,
  rateLimitMiddleware,
  async (req, res) => {
    const authReq = req as ApiKeyAuthenticatedRequest;
    const { namespaceUuid, endpointName } = authReq;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    logger.info(
      `Received DELETE message for public endpoint ${endpointName} -> namespace ${namespaceUuid} sessionId ${sessionId}`,
    );

    if (sessionId) {
      try {
        // Only the session's owner may end it. An unknown session and someone else's session
        // get the same answer.
        if (!ownedTransport(req, sessionId)) {
          logger.info(`DELETE: session ${sessionId} not found for this caller`);
          res.status(404).json({
            error: "Session not found",
            message: "Session not found",
          });
          return;
        }

        logger.info(`Starting cleanup for session ${sessionId}`);
        logger.info(
          `Available sessions before cleanup:`,
          sessionManager.getSessionIds(),
        );

        await cleanupSession(sessionId);

        logger.info(
          `Public endpoint session ${sessionId} cleaned up successfully`,
        );
        logger.info(
          `Available sessions after cleanup:`,
          sessionManager.getSessionIds(),
        );

        res.status(200).json({
          message: "Session cleaned up successfully",
          sessionId: sessionId,
        });
      } catch (error) {
        logger.error("Error in public endpoint /mcp DELETE route:", error);
        res.status(500).json({
          error: "Cleanup failed",
          message: error instanceof Error ? error.message : "Unknown error",
          sessionId: sessionId,
        });
      }
    } else {
      res.status(400).json({
        error: "Missing sessionId",
        message: "sessionId header is required for cleanup",
      });
    }
  },
);

// Initialize automatic cleanup timer using session manager
sessionManager.startCleanupTimer(async (sessionId, transport) => {
  await cleanupSession(sessionId, transport);
});

// A revoked key's open sessions end within one sweep (lib/session-owner.ts).
startRevokedKeySweep(sessionOwners, isApiKeyActive, (sessionId) =>
  cleanupSession(sessionId),
);

export { sessionOwners as streamableHttpSessionOwners };
export default streamableHttpRouter;
