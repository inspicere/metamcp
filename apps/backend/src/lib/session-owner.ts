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

export class SessionOwners {
  private owners = new Map<string, string>();

  set(sessionId: string, principal: string): void {
    this.owners.set(sessionId, principal);
  }

  /** True only when the session has a recorded owner and it is `principal`. */
  owns(sessionId: string, principal: string): boolean {
    const owner = this.owners.get(sessionId);
    return owner !== undefined && owner === principal;
  }

  delete(sessionId: string): void {
    this.owners.delete(sessionId);
  }
}
