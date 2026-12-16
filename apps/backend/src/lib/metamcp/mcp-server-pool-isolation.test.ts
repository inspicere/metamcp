/**
 * A backend connection used by one session is never handed to another session: not at the
 * per-server cap, and not after the first session ends. Sessions can belong to different API
 * keys or users, and a backend connection carries state (and, for forward_headers servers, the
 * first caller's credentials).
 */
import type { ServerParameters } from "@repo/zod-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const connect = vi.hoisted(() => vi.fn());

vi.mock("./client", () => ({
  connectMetaMcpClient: connect,
}));
vi.mock("../config.service", () => ({
  configService: {
    getSessionLifetime: vi.fn().mockResolvedValue(null),
  },
}));
vi.mock("../../db/repositories/mcp-servers.repo", () => ({
  mcpServersRepository: {},
}));
vi.mock("./server-error-tracker", () => ({
  serverErrorTracker: {
    recordServerCrash: vi.fn(),
    resetServerAttempts: vi.fn(),
    markSuccess: vi.fn(),
    getServerAttempts: vi.fn().mockReturnValue(0),
    isServerInErrorState: vi.fn().mockResolvedValue(false),
    resetServerErrorState: vi.fn(),
  },
}));

import {
  maxConnectionsPerServerFromEnv,
  McpServerPool,
} from "./mcp-server-pool";

const PoolConstructor = McpServerPool as unknown as new (
  defaultIdleCount?: number,
  maxTotalConnections?: number,
  maxConnectionsPerServer?: number,
) => McpServerPool;

type FakeClient = {
  id: number;
  cleanup: ReturnType<typeof vi.fn<() => Promise<void>>>;
  listChangedSubscribers: Set<() => void>;
};

let nextId = 0;
function makeFakeClient(): FakeClient {
  return {
    id: ++nextId,
    cleanup: vi.fn(async () => {}),
    listChangedSubscribers: new Set(),
  };
}

function params(extra: Partial<ServerParameters> = {}): ServerParameters {
  return {
    uuid: "server",
    name: "fixture",
    description: "dummy STDIO fixture",
    type: "STDIO",
    stderr: "ignore",
    created_at: "2026-01-01T00:00:00Z",
    status: "ACTIVE",
    ...extra,
  } as ServerParameters;
}

// Let background idle creation (fire and forget) settle.
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

type Internals = { idleSessions: Record<string, FakeClient> };

describe("McpServerPool keeps backend connections to one session", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    connect.mockReset();
    connect.mockImplementation(async () => makeFakeClient());
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("refuses a second session at the per-server cap instead of sharing the first one's client", async () => {
    const pool = new PoolConstructor(1, 100, 1);
    const a = await pool.getSession("key-a-session", "server", params());
    expect(a).toBeDefined();
    await settle();

    const b = await pool.getSession("key-b-session", "server", params());

    expect(b).not.toBe(a);
    expect(b).toBeUndefined();
  });

  it("never lets a forward_headers server borrow another session's client at the cap", async () => {
    const fwd = params({
      forward_headers: { "x-user-token": "Authorization" },
    });
    const pool = new PoolConstructor(1, 100, 1);
    const a = await pool.getSession("key-a-session", "server", fwd);
    expect(a).toBeDefined();

    const b = await pool.getSession("key-b-session", "server", fwd);

    expect(b).not.toBe(a);
    expect(b).toBeUndefined();
  });

  it("destroys a session's client when the session ends and gives the next session another one", async () => {
    const pool = new PoolConstructor(1, 100, 1);
    const a = (await pool.getSession(
      "key-a-session",
      "server",
      params(),
    )) as unknown as FakeClient;
    expect(a).toBeDefined();

    await pool.cleanupSession("key-a-session");
    await settle();
    expect(a.cleanup).toHaveBeenCalledTimes(1);

    const b = await pool.getSession("key-b-session", "server", params());
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
  });

  it("hands a pre-warmed idle client out once, then destroys it with its session", async () => {
    const pool = new PoolConstructor(1, 100, 5);
    const internals = pool as unknown as Internals;
    const warm = makeFakeClient();
    internals.idleSessions.server = warm;

    const a = await pool.getSession("key-a-session", "server", params());
    expect(a).toBe(warm);

    await pool.cleanupSession("key-a-session");
    await settle();
    expect(warm.cleanup).toHaveBeenCalledTimes(1);
    expect(internals.idleSessions.server).not.toBe(warm);

    const b = await pool.getSession("key-b-session", "server", params());
    expect(b).toBeDefined();
    expect(b).not.toBe(warm);
  });

  it("replaces the idle client in the background after a session ends", async () => {
    const pool = new PoolConstructor(1, 100, 1);
    const internals = pool as unknown as Internals;
    const a = await pool.getSession("key-a-session", "server", params());

    await pool.cleanupSession("key-a-session");
    await settle();

    expect(internals.idleSessions.server).toBeDefined();
    expect(internals.idleSessions.server).not.toBe(a);
  });

  it("does not pre-warm a forward_headers server after its session ends", async () => {
    const fwd = params({
      forward_headers: { "x-user-token": "Authorization" },
    });
    const pool = new PoolConstructor(1, 100, 1);
    const internals = pool as unknown as Internals;
    await pool.getSession("key-a-session", "server", fwd);

    await pool.cleanupSession("key-a-session");
    await settle();

    expect(internals.idleSessions.server).toBeUndefined();
  });
});

describe("MAX_CONNECTIONS_PER_SERVER", () => {
  it("defaults to 5", () => {
    expect(maxConnectionsPerServerFromEnv({})).toBe(5);
  });
  it("reads a positive integer", () => {
    expect(
      maxConnectionsPerServerFromEnv({ MAX_CONNECTIONS_PER_SERVER: "40" }),
    ).toBe(40);
  });
  it("ignores zero, negatives and junk", () => {
    for (const v of ["0", "-3", "lots", ""]) {
      expect(
        maxConnectionsPerServerFromEnv({ MAX_CONNECTIONS_PER_SERVER: v }),
      ).toBe(5);
    }
  });
});
