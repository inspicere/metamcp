// Who a public-endpoint session belongs to.
//
// MetaMCP checks the API key (or OAuth token) on every request to /metamcp/<endpoint>/mcp and
// /message, but the routes never checked that the session ID in the request was created with
// that key. A private endpoint accepts only keys owned by its owner, so when several people each get a
// key of their own, every key belongs to the same MetaMCP user and the user ID cannot tell their
// sessions apart. The key's own uuid can.
//
// The routers record the creating principal when a session is created and answer any other
// principal exactly as they answer an unknown session ID (404), so a session ID is no use to
// anyone but the caller who made it.

export interface SessionCaller {
  endpointName?: string;
  authMethod?: "api_key" | "oauth";
  apiKeyUuid?: string;
  apiKeyUserId?: string;
  oauthUserId?: string;
}

/**
 * The principal a request authenticated as, scoped to its endpoint:
 * `<endpoint>|api_key:<key uuid>`, `<endpoint>|oauth:<user id>`, or `<endpoint>|anonymous` for
 * an endpoint with authentication switched off. Throws when the auth middleware said a method
 * was used but left out the identifier, rather than treating the caller as anonymous.
 */
export function sessionPrincipal(caller: SessionCaller): string {
  const endpoint = caller.endpointName ?? "";
  switch (caller.authMethod) {
    case "api_key":
      if (!caller.apiKeyUuid) {
        throw new Error("API-key request without a key uuid");
      }
      return `${endpoint}|api_key:${caller.apiKeyUuid}`;
    case "oauth":
      if (!caller.oauthUserId) {
        throw new Error("OAuth request without a user id");
      }
      return `${endpoint}|oauth:${caller.oauthUserId}`;
    default:
      return `${endpoint}|anonymous`;
  }
}

/**
 * sessionPrincipal, or null when the auth middleware left the caller's identifier out. The routes
 * answer null with 401 (a new session) or 404 (an existing one), never a 500.
 */
export function sessionPrincipalOrNull(caller: SessionCaller): string | null {
  try {
    return sessionPrincipal(caller);
  } catch {
    return null;
  }
}

export class SessionOwners {
  private owners = new Map<string, string>();
  // The API key uuid a session was created with, for sessions created with a key.
  private keys = new Map<string, string>();

  set(sessionId: string, principal: string, apiKeyUuid?: string): void {
    this.owners.set(sessionId, principal);
    if (apiKeyUuid) this.keys.set(sessionId, apiKeyUuid);
  }

  /** Session IDs grouped by the API key uuid that created them. */
  byApiKey(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [sid, uuid] of this.keys) {
      out.set(uuid, [...(out.get(uuid) ?? []), sid]);
    }
    return out;
  }

  /** True only when the session has a recorded owner and it is `principal`. */
  owns(sessionId: string, principal: string): boolean {
    const owner = this.owners.get(sessionId);
    return owner !== undefined && owner === principal;
  }

  delete(sessionId: string): void {
    this.owners.delete(sessionId);
    this.keys.delete(sessionId);
  }
}

// ── Revoked keys end their sessions ─────────────────────────────────────────────
// Every request is authenticated, so a deleted or deactivated key cannot send anything new. But
// a stream it opened earlier (the SSE GET, the streamable-HTTP GET) stays open and keeps
// delivering what the server sends. This sweep ends every session whose key is no longer active.

/**
 * Ends each session whose creating API key `isKeyActive` reports inactive or gone, and returns
 * their IDs. A key whose status cannot be read is left alone until the next sweep.
 */
export async function endSessionsOfRevokedKeys(
  owners: SessionOwners,
  isKeyActive: (uuid: string) => Promise<boolean>,
  end: (sessionId: string) => Promise<void>,
): Promise<string[]> {
  const ended: string[] = [];
  for (const [uuid, sessionIds] of owners.byApiKey()) {
    let active: boolean;
    try {
      active = await isKeyActive(uuid);
    } catch {
      continue;
    }
    if (active) continue;
    for (const sid of sessionIds) {
      try {
        await end(sid);
      } catch {
        // cleanup logs its own failure and still forgets the session
      }
      owners.delete(sid);
      ended.push(sid);
    }
  }
  return ended;
}

/** How often the sweep runs: REVOKED_KEY_SWEEP_MS, default 30 s, never under 1 s. */
export function revokedKeySweepMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const n = Number.parseInt(env.REVOKED_KEY_SWEEP_MS ?? "", 10);
  return Number.isFinite(n) && n >= 1000 ? n : 30_000;
}

export function startRevokedKeySweep(
  owners: SessionOwners,
  isKeyActive: (uuid: string) => Promise<boolean>,
  end: (sessionId: string) => Promise<void>,
  intervalMs: number = revokedKeySweepMs(),
): NodeJS.Timeout {
  const timer = setInterval(() => {
    void endSessionsOfRevokedKeys(owners, isKeyActive, end);
  }, intervalMs);
  timer.unref?.();
  return timer;
}

// ── Per-key session cap ─────────────────────────────────────────────────────────
// Streamable-HTTP sessions live until DELETE or the idle cleanup, and each one holds a backend
// connection per server, which the pool caps per server. Without a per-key limit, one key (by
// design, or a client that exits without DELETE) can hold enough sessions to fill every
// server's cap for everyone else. With MAX_SESSIONS_PER_API_KEY set, a key opening a session
// at its limit ends its own oldest sessions first, so the only sessions displaced are its own
// and a person's forgotten sessions never lock them out.

/** MAX_SESSIONS_PER_API_KEY: a positive integer, or no limit (0) when unset, 0 or invalid. */
export function maxSessionsPerApiKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const n = Number.parseInt(env.MAX_SESSIONS_PER_API_KEY ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Before `apiKeyUuid` opens one more session, ends its oldest sessions until it holds fewer
 * than `limit`, through `end` (the same cleanup the revoked-key sweep uses), and returns their
 * IDs. A limit of 0 means no limit. Sessions are ordered by when they were recorded.
 */
export async function evictOldestSessionsOfKey(
  owners: SessionOwners,
  apiKeyUuid: string,
  limit: number,
  end: (sessionId: string) => Promise<void>,
): Promise<string[]> {
  if (limit <= 0) return [];
  const sessionIds = owners.byApiKey().get(apiKeyUuid) ?? [];
  const excess = sessionIds.length - (limit - 1);
  const evicted: string[] = [];
  for (const sid of sessionIds.slice(0, Math.max(0, excess))) {
    try {
      await end(sid);
    } catch {
      // cleanup logs its own failure and still forgets the session
    }
    owners.delete(sid);
    evicted.push(sid);
  }
  return evicted;
}
