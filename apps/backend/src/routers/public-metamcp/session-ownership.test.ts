// A session belongs to the key (or OAuth user) that created it. Any other key gets the same 404
// as an unknown session ID, on every route that takes a session ID.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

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
// a key to each of several people. Key c is revoked mid-test, and the last one is a key the
// middleware "authenticates" without a key uuid, as a middleware regression might.
const KEYS: Record<string, string> = {
  "TESTONLY-key-a": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "TESTONLY-key-b": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "TESTONLY-key-c": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "TESTONLY-key-d": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  "TESTONLY-key-e": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  "TESTONLY-key-f": "ffffffff-ffff-4fff-8fff-ffffffffffff",
  "TESTONLY-key-g": "11111111-2222-4333-8444-555555555555",
  "TESTONLY-key-h": "66666666-7777-4888-8999-aaaaaaaaaaaa",
  "TESTONLY-no-uuid": "",
};

// Keys revoked since their sessions were opened. The sweep runs every second here.
const revoked = new Set<string>();
process.env.REVOKED_KEY_SWEEP_MS = "1000";
vi.mock("../../lib/api-key-status", () => ({
  isApiKeyActive: async (uuid: string) => !revoked.has(uuid),
}));

vi.mock("@/middleware/api-key-oauth.middleware", () => ({
  authenticateApiKey: (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const presented = (req.headers["x-api-key"] as string) || "";
    const uuid = KEYS[presented];
    if (uuid === undefined) {
      res.status(401).json({ error: "invalid_api_key" });
      return;
    }
    const r = req as unknown as Record<string, unknown>;
    r.apiKeyUuid = uuid || undefined;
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

// Every streamable-HTTP transport the fake creates, by session ID, and every pool session the
// routers release.
// getServerDelay stands in for the DB I/O getServer does, so concurrent requests interleave.
const { httpTransports, poolCleanups, getServerDelay } = vi.hoisted(() => ({
  httpTransports: new Map<string, { closed: boolean }>(),
  poolCleanups: [] as string[],
  getServerDelay: { ms: 0 },
}));

vi.mock("../../lib/metamcp/metamcp-server-pool", () => ({
  metaMcpServerPool: {
    getServer: async () => {
      if (getServerDelay.ms > 0) {
        await new Promise((r) => setTimeout(r, getServerDelay.ms));
      }
      // As the SDK's Server.connect: it starts the transport.
      return {
        server: {
          connect: async (t: { start?: () => Promise<void> }) => {
            await t.start?.();
          },
        },
      };
    },
    cleanupSession: async (sessionId: string) => {
      poolCleanups.push(sessionId);
    },
    endSession: async (sessionId: string) => {
      poolCleanups.push(sessionId);
    },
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
    closed = false;
    constructor(private opts: { sessionIdGenerator: () => string }) {}
    async handleRequest(_req: express.Request, res: express.Response) {
      if (!this.sessionId) {
        this.sessionId = this.opts.sessionIdGenerator();
        httpTransports.set(this.sessionId, this);
      }
      res.setHeader("mcp-session-id", this.sessionId);
      res.status(200).json({ ok: true });
    }
    // Recorded so tests can check that ending a session really closed its transport.
    async close() {
      this.closed = true;
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/server/sse.js", () => ({
  SSEServerTransport: class {
    sessionId = randomUUID();
    private res?: express.Response;
    private pendingRes?: express.Response;
    // As the SDK's: the constructor writes nothing; start(), called by server.connect(),
    // sends the headers and the endpoint event.
    constructor(_path: string, res: express.Response) {
      this.pendingRes = res;
    }
    async start() {
      this.res = this.pendingRes;
      this.res?.writeHead(200, { "content-type": "text/event-stream" });
      this.res?.write(`data: ${this.sessionId}\n\n`);
    }
    async handlePostMessage(_req: express.Request, res: express.Response) {
      res.status(202).end("Accepted");
    }
    // As the SDK's: closing the transport ends the stream.
    async close() {
      this.res?.end();
      this.res = undefined;
    }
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

describe("a middleware that leaves the key uuid out gets 401/404, never 500", () => {
  const BROKEN = "TESTONLY-no-uuid";

  it("refuses a new streamable-HTTP session with 401", async () => {
    expect((await mcp("POST", BROKEN)).status).toBe(401);
  });

  it("answers an existing session ID with 404 on GET, POST and DELETE", async () => {
    const sid = await newSession(A);
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await mcp(method, BROKEN, sid)).status).toBe(404);
    }
    expect((await mcp("POST", A, sid)).status).toBe(200);
  });

  it("refuses a new SSE stream with 401 and /message with 404", async () => {
    const res = await fetch(`${base}/example/sse`, {
      headers: { "x-api-key": BROKEN },
    });
    expect(res.status).toBe(401);
    const msg = await fetch(
      `${base}/example/message?sessionId=${randomUUID()}`,
      {
        method: "POST",
        headers: { "x-api-key": BROKEN, "content-type": "application/json" },
        body: "{}",
      },
    );
    expect(msg.status).toBe(404);
  });
});

describe("a revoked key's open sessions end", () => {
  const C = "TESTONLY-key-c";
  const CU = KEYS[C];

  it("ends its streamable-HTTP sessions and its SSE stream within one sweep", async () => {
    const { streamableHttpSessionOwners } = await import("./streamable-http");
    const sid = await newSession(C);
    const other = await newSession(A);

    const ctrl = new AbortController();
    const res = await fetch(`${base}/example/sse`, {
      headers: { "x-api-key": C },
      signal: ctrl.signal,
    });
    expect(res.status).toBe(200);
    if (!res.body) throw new Error("no SSE body");
    const reader = res.body.getReader();
    await reader.read(); // the endpoint event

    revoked.add(CU);
    await new Promise((r) => setTimeout(r, 2500));

    expect(streamableHttpSessionOwners.byApiKey().has(CU)).toBe(false);
    // The sweep really ended the session: its transport is closed and its backend session in
    // the pool released. Another key's transport is left open.
    expect(httpTransports.get(sid)?.closed).toBe(true);
    expect(poolCleanups).toContain(sid);
    expect(httpTransports.get(other)?.closed).toBe(false);
    expect(poolCleanups).not.toContain(other);
    expect(streamableHttpSessionOwners.owns(sid, `example|api_key:${CU}`)).toBe(
      false,
    );
    // The other key's session is untouched.
    expect((await mcp("POST", A, other)).status).toBe(200);
    // The stream the revoked key opened has been closed by the server.
    const next = await Promise.race([
      reader
        .read()
        .then((r) => (r.done ? "closed" : "data"))
        .catch(() => "closed"),
      new Promise((r) => setTimeout(() => r("still open"), 1500)),
    ]);
    expect(next).toBe("closed");
    ctrl.abort();
    revoked.delete(CU);
  }, 10_000);
});

describe("MAX_SESSIONS_PER_API_KEY", () => {
  const D = "TESTONLY-key-d";
  const E = "TESTONLY-key-e";
  const F = "TESTONLY-key-f";

  afterEach(() => {
    delete process.env.MAX_SESSIONS_PER_API_KEY;
    getServerDelay.ms = 0;
  });

  it("holds a key to the cap when it opens many streamable-HTTP sessions at once", async () => {
    const G = "TESTONLY-key-g";
    process.env.MAX_SESSIONS_PER_API_KEY = "3";
    getServerDelay.ms = 30;
    const { streamableHttpSessionOwners } = await import("./streamable-http");

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => mcp("POST", G)),
    );
    getServerDelay.ms = 0;
    const ids = responses
      .map((r) => r.headers.get("mcp-session-id"))
      .filter((id): id is string => !!id);

    // No more than three of G's sessions are recorded, open, or usable.
    expect(
      streamableHttpSessionOwners.byApiKey().get(KEYS[G])?.length ?? 0,
    ).toBeLessThanOrEqual(3);
    const open = ids.filter((id) => httpTransports.get(id)?.closed === false);
    expect(open.length).toBeLessThanOrEqual(3);
    let usable = 0;
    for (const id of ids) {
      if ((await mcp("POST", G, id)).status === 200) usable++;
    }
    expect(usable).toBeLessThanOrEqual(3);
    expect(usable).toBeGreaterThan(0);
  });

  it("holds a key to the cap when it opens many SSE streams at once", async () => {
    const H = "TESTONLY-key-h";
    process.env.MAX_SESSIONS_PER_API_KEY = "2";
    getServerDelay.ms = 30;
    const { sseSessionOwners } = await import("./sse");
    const ctrls: AbortController[] = [];
    // Every request gets an answer: a stream (200) or, for a request a newer one of the same
    // key superseded before it was set up, 409. None is left hanging.
    const statuses = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const ctrl = new AbortController();
        ctrls.push(ctrl);
        const timeout = setTimeout(() => ctrl.abort(), 2000);
        try {
          const res = await fetch(`${base}/example/sse`, {
            headers: { "x-api-key": H },
            signal: ctrl.signal,
          });
          await res.body?.getReader().read();
          return res.status;
        } catch {
          return "no answer";
        } finally {
          clearTimeout(timeout);
        }
      }),
    );
    for (const status of statuses) expect([200, 409]).toContain(status);
    expect(statuses.filter((st) => st === 409).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 100));
    getServerDelay.ms = 0;

    expect(
      sseSessionOwners.byApiKey().get(KEYS[H])?.length ?? 0,
    ).toBeLessThanOrEqual(2);
    for (const c of ctrls) c.abort();
  });

  it("a key at the cap that opens a new session ends its own oldest one, and nobody else's", async () => {
    process.env.MAX_SESSIONS_PER_API_KEY = "2";
    const d1 = await newSession(D);
    const d2 = await newSession(D);
    const b1 = await newSession(B);

    const d3 = await newSession(D);

    // D's oldest session is gone: transport closed, pool session released, ID unusable.
    expect(httpTransports.get(d1)?.closed).toBe(true);
    expect(poolCleanups).toContain(d1);
    expect((await mcp("POST", D, d1)).status).toBe(404);
    // D's newer sessions work.
    expect((await mcp("POST", D, d2)).status).toBe(200);
    expect((await mcp("POST", D, d3)).status).toBe(200);
    expect(httpTransports.get(d2)?.closed).toBe(false);
    // Another key's session is untouched.
    expect(httpTransports.get(b1)?.closed).toBe(false);
    expect(poolCleanups).not.toContain(b1);
    expect((await mcp("POST", B, b1)).status).toBe(200);
  });

  it("ends the same key's oldest SSE stream when it opens one over the cap", async () => {
    process.env.MAX_SESSIONS_PER_API_KEY = "1";
    const open = async (key: string) => {
      const ctrl = new AbortController();
      const res = await fetch(`${base}/example/sse`, {
        headers: { "x-api-key": key },
        signal: ctrl.signal,
      });
      expect(res.status).toBe(200);
      if (!res.body) throw new Error("no SSE body");
      const reader = res.body.getReader();
      await reader.read();
      return { ctrl, reader };
    };
    const state = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
      Promise.race([
        reader
          .read()
          .then((r) => (r.done ? "closed" : "data"))
          .catch(() => "closed"),
        new Promise((r) => setTimeout(() => r("still open"), 500)),
      ]);

    const first = await open(F);
    const other = await open(A);
    const second = await open(F);

    expect(await state(first.reader)).toBe("closed");
    expect(await state(other.reader)).toBe("still open");
    expect(await state(second.reader)).toBe("still open");
    for (const s of [first, other, second]) s.ctrl.abort();
  });

  it("sets no limit when unset or 0", async () => {
    for (const value of [undefined, "0"]) {
      if (value === undefined) delete process.env.MAX_SESSIONS_PER_API_KEY;
      else process.env.MAX_SESSIONS_PER_API_KEY = value;
      const ids: string[] = [];
      for (let i = 0; i < 4; i++) ids.push(await newSession(E));
      for (const id of ids) {
        expect(httpTransports.get(id)?.closed).toBe(false);
        expect((await mcp("POST", E, id)).status).toBe(200);
      }
    }
  });
});
