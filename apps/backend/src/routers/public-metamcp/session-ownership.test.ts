// A session belongs to the key (or OAuth user) that created it. Any other key gets the same 404
// as an unknown session ID, on every route that takes a session ID.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: { info() {}, warn() {}, error() {}, debug() {} },
}));

vi.mock("@/middleware/lookup-endpoint-middleware", () => ({
  lookupEndpoint: (
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => {
    const r = req as unknown as Record<string, unknown>;
    r.endpointName = req.params.endpoint_name;
    r.namespaceUuid = "ns-" + req.params.endpoint_name;
    r.endpoint = {
      name: req.params.endpoint_name,
      enable_api_key_auth: true,
      enable_oauth: false,
      enable_metamcp_admin_tools: false,
      user_id: "admin-user",
    };
    next();
  },
}));

// Two TESTONLY keys that belong to the same MetaMCP user, as happens when one account issues
// a key to each of several people.
const KEYS: Record<string, string> = {
  "TESTONLY-key-a": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "TESTONLY-key-b": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
};

vi.mock("@/middleware/api-key-oauth.middleware", () => ({
  authenticateApiKey: (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const uuid = KEYS[(req.headers["x-api-key"] as string) || ""];
    if (!uuid) {
      res.status(401).json({ error: "invalid_api_key" });
      return;
    }
    const r = req as unknown as Record<string, unknown>;
    r.apiKeyUuid = uuid;
    r.apiKeyUserId = "admin-user";
    r.authMethod = "api_key";
    next();
  },
}));

vi.mock("@/middleware/rate-limit.middleware", () => ({
  rateLimitMiddleware: (
    _req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
  ) => next(),
}));

vi.mock("../../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    getServer: async () => ({ server: { connect: async () => {} } }),
    cleanupSession: async () => {},
  },
}));

vi.mock("../../lib/admin-mcp/build-admin-tools-options", () => ({
  buildAdminToolsOptions: async () => undefined,
}));

vi.mock("../../lib/session-lifetime-manager", () => ({
  SessionLifetimeManagerImpl: class<T> {
    private m = new Map<string, T>();
    addSession(id: string, s: T) {
      this.m.set(id, s);
    }
    removeSession(id: string) {
      this.m.delete(id);
    }
    getSession(id: string) {
      return this.m.get(id);
    }
    getSessionIds() {
      return [...this.m.keys()];
    }
    getSessionCount() {
      return this.m.size;
    }
    startCleanupTimer() {}
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: class {
    sessionId?: string;
    constructor(private opts: { sessionIdGenerator: () => string }) {}
    async handleRequest(_req: express.Request, res: express.Response) {
      if (!this.sessionId) this.sessionId = this.opts.sessionIdGenerator();
      res.setHeader("mcp-session-id", this.sessionId);
      res.status(200).json({ ok: true });
    }
    async close() {}
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/sse.js", () => ({
  SSEServerTransport: class {
    sessionId = randomUUID();
    constructor(_path: string, res: express.Response) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${this.sessionId}\n\n`);
    }
    async handlePostMessage(_req: express.Request, res: express.Response) {
      res.status(202).end("Accepted");
    }
    async close() {}
  },
}));

const A = "TESTONLY-key-a";
const B = "TESTONLY-key-b";

let server: Server;
let base: string;

beforeAll(async () => {
  const { default: streamableHttpRouter } = await import("./streamable-http");
  const { default: sseRouter } = await import("./sse");
  const app = express();
  app.use(express.json());
  app.use("/metamcp", streamableHttpRouter);
  app.use("/metamcp", sseRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/metamcp`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

async function mcp(
  method: string,
  key: string,
  sessionId?: string,
  endpoint = "example",
) {
  const headers: Record<string, string> = {
    "x-api-key": key,
    "content-type": "application/json",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return fetch(`${base}/${endpoint}/mcp`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0" }) : undefined,
  });
}

async function newSession(key: string, endpoint = "example") {
  const res = await mcp("POST", key, undefined, endpoint);
  expect(res.status).toBe(200);
  const id = res.headers.get("mcp-session-id");
  expect(id).toBeTruthy();
  return id as string;
}

describe("streamable HTTP: a session is usable only with the key that made it", () => {
  it("lets the creating key use its session", async () => {
    const sid = await newSession(A);
    expect((await mcp("POST", A, sid)).status).toBe(200);
    expect((await mcp("GET", A, sid)).status).toBe(200);
  });

  it("gives another key 404 on GET, POST and DELETE, and leaves the session alive", async () => {
    const sid = await newSession(A);
    expect((await mcp("GET", B, sid)).status).toBe(404);
    expect((await mcp("POST", B, sid)).status).toBe(404);
    expect((await mcp("DELETE", B, sid)).status).toBe(404);
    expect((await mcp("POST", A, sid)).status).toBe(200);
  });

  it("answers another key exactly as it answers an unknown session", async () => {
    const sid = await newSession(A);
    const unknown = randomUUID();
    for (const method of ["GET", "POST", "DELETE"]) {
      const theirs = await mcp(method, B, sid);
      const none = await mcp(method, B, unknown);
      expect(theirs.status).toBe(none.status);
      const strip = (t: string, id: string) =>
        t
          .split(id)
          .join("<id>")
          .replace(/"timestamp":"[^"]*"/, "");
      expect(strip(await theirs.text(), sid)).toBe(
        strip(await none.text(), unknown),
      );
    }
  });

  it("refuses a session presented on a different endpoint", async () => {
    const sid = await newSession(A, "example");
    expect((await mcp("POST", A, sid, "other")).status).toBe(404);
  });

  it("forgets the owner when the owner deletes the session", async () => {
    const sid = await newSession(A);
    expect((await mcp("DELETE", A, sid)).status).toBe(200);
    expect((await mcp("POST", A, sid)).status).toBe(404);
  });
});

describe("SSE: /message is usable only with the key that opened the stream", () => {
  it("gives another key 404 and the opener 202", async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/example/sse`, {
      headers: { "x-api-key": A },
      signal: ctrl.signal,
    });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error("no SSE body");
    const { value } = await res.body.getReader().read();
    const match = new TextDecoder().decode(value).match(/data: (\S+)/);
    if (!match) throw new Error("no session id in the SSE stream");
    const sid = match[1];

    const post = (key: string) =>
      fetch(`${base}/example/message?sessionId=${sid}`, {
        method: "POST",
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: "{}",
      });
    const theirs = await post(B);
    expect(theirs.status).toBe(404);
    const none = await fetch(
      `${base}/example/message?sessionId=${randomUUID()}`,
      {
        method: "POST",
        headers: { "x-api-key": B, "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(await theirs.text()).toBe(await none.text());
    expect((await post(A)).status).toBe(202);
    ctrl.abort();
  });
});
