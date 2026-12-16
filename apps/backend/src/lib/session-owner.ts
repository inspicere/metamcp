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

/**
 * A place for one new session of an API key, taken synchronously before the session is built
 * so that concurrent requests from the key are counted at once. `cancelled` is set when a
 * newer request of the same key needs the place first.
 */
export interface SessionReservation {
  readonly apiKeyUuid: string;
  cancelled: boolean;
}

export class SessionOwners {
  private owners = new Map<string, string>();
  // The API key uuid a session was created with, for sessions created with a key.
  private keys = new Map<string, string>();
  // Places taken by sessions of a key that are still being created, oldest first.
  private pending = new Set<SessionReservation>();

  /**
   * Takes a place for a new session of `apiKeyUuid` under a cap of `limit` sessions (0 = no
   * limit). Synchronous, so a burst of concurrent requests cannot all see room. When the key's
   * recorded sessions plus places already taken reach the limit, the oldest recorded sessions
   * are forgotten here (their IDs are returned for the caller to end) and, if that is not
   * enough, the oldest places still being created are cancelled. The newest request always
   * gets its place, so a key only ever displaces its own sessions.
   */
  reserve(
    apiKeyUuid: string,
    limit: number,
  ): { reservation: SessionReservation; evict: string[] } {
    const reservation: SessionReservation = { apiKeyUuid, cancelled: false };
    const evict: string[] = [];
    if (limit > 0) {
      const recorded = this.byApiKey().get(apiKeyUuid) ?? [];
      const waiting = [...this.pending].filter(
        (r) => r.apiKeyUuid === apiKeyUuid,
      );
      let excess = recorded.length + waiting.length + 1 - limit;
      for (const sid of recorded) {
        if (excess <= 0) break;
        this.delete(sid);
        evict.push(sid);
        excess--;
      }
      for (const r of waiting) {
        if (excess <= 0) break;
        r.cancelled = true;
        this.pending.delete(r);
        excess--;
      }
    }
    this.pending.add(reservation);
    return { reservation, evict };
  }

  /**
   * Records the session for the place taken with `reserve`. Returns false, recording nothing,
   * when a newer request of the same key cancelled the place; the caller then ends the session
   * it built.
   */
  commit(
    reservation: SessionReservation,
    sessionId: string,
    principal: string,
  ): boolean {
    this.pending.delete(reservation);
    if (reservation.cancelled) return false;
    this.set(sessionId, principal, reservation.apiKeyUuid);
    return true;
  }

  /** Gives back a place whose session was never created (an error on the way). */
  release(reservation: SessionReservation): void {
    this.pending.delete(reservation);
  }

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
// at its limit ends its own oldest sessions first (SessionOwners.reserve), so the only sessions
// displaced are its own and a person's forgotten sessions never lock them out.

/** MAX_SESSIONS_PER_API_KEY: a positive integer, or no limit (0) when unset, 0 or invalid. */
export function maxSessionsPerApiKeyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const n = Number.parseInt(env.MAX_SESSIONS_PER_API_KEY ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
