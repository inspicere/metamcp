import { describe, expect, it } from "vitest";

import {
  endSessionsOfRevokedKeys,
  maxSessionsPerApiKeyFromEnv,
  revokedKeySweepMs,
  SessionOwners,
  sessionPrincipal,
  sessionPrincipalOrNull,
} from "./session-owner";

describe("sessionPrincipal", () => {
  it("names an API-key caller by endpoint and key uuid", () => {
    expect(
      sessionPrincipal({
        endpointName: "example",
        authMethod: "api_key",
        apiKeyUuid: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("example|api_key:11111111-1111-4111-8111-111111111111");
  });

  it("names an OAuth caller by endpoint and user id", () => {
    expect(
      sessionPrincipal({
        endpointName: "example",
        authMethod: "oauth",
        oauthUserId: "user-1",
      }),
    ).toBe("example|oauth:user-1");
  });

  it("gives two keys for the same user different principals", () => {
    const a = sessionPrincipal({
      endpointName: "e",
      authMethod: "api_key",
      apiKeyUuid: "a",
      apiKeyUserId: "admin",
    });
    const b = sessionPrincipal({
      endpointName: "e",
      authMethod: "api_key",
      apiKeyUuid: "b",
      apiKeyUserId: "admin",
    });
    expect(a).not.toBe(b);
  });

  it("names an unauthenticated caller per endpoint", () => {
    expect(sessionPrincipal({ endpointName: "open" })).toBe("open|anonymous");
  });

  it("does not fall back to anonymous when an API key has no uuid", () => {
    expect(() =>
      sessionPrincipal({ endpointName: "e", authMethod: "api_key" }),
    ).toThrow();
  });
});

describe("SessionOwners", () => {
  it("accepts the principal that created the session", () => {
    const owners = new SessionOwners();
    owners.set("s1", "e|api_key:a");
    expect(owners.owns("s1", "e|api_key:a")).toBe(true);
  });

  it("refuses any other principal", () => {
    const owners = new SessionOwners();
    owners.set("s1", "e|api_key:a");
    expect(owners.owns("s1", "e|api_key:b")).toBe(false);
    expect(owners.owns("s1", "other|api_key:a")).toBe(false);
  });

  it("refuses a session it has no owner for", () => {
    const owners = new SessionOwners();
    expect(owners.owns("unknown", "e|api_key:a")).toBe(false);
  });

  it("forgets an owner on delete", () => {
    const owners = new SessionOwners();
    owners.set("s1", "e|api_key:a");
    owners.delete("s1");
    expect(owners.owns("s1", "e|api_key:a")).toBe(false);
  });
});

describe("sessionPrincipalOrNull", () => {
  it("is null, not a throw, when the middleware left the identifier out", () => {
    expect(
      sessionPrincipalOrNull({ endpointName: "n", authMethod: "api_key" }),
    ).toBeNull();
    expect(
      sessionPrincipalOrNull({ endpointName: "n", authMethod: "oauth" }),
    ).toBeNull();
    expect(
      sessionPrincipalOrNull({
        endpointName: "n",
        authMethod: "api_key",
        apiKeyUuid: "u",
      }),
    ).toBe("n|api_key:u");
  });
});

describe("revoked keys end their sessions", () => {
  const setup = () => {
    const owners = new SessionOwners();
    owners.set("s1", "n|api_key:k1", "k1");
    owners.set("s2", "n|api_key:k1", "k1");
    owners.set("s3", "n|api_key:k2", "k2");
    owners.set("s4", "n|oauth:u1");
    return owners;
  };

  it("groups sessions by the key that made them, and forgets them on delete", () => {
    const owners = setup();
    expect(Object.fromEntries(owners.byApiKey())).toEqual({
      k1: ["s1", "s2"],
      k2: ["s3"],
    });
    owners.delete("s3");
    expect(owners.byApiKey().has("k2")).toBe(false);
  });

  it("ends every session of an inactive key and nothing else", async () => {
    const owners = setup();
    const ended: string[] = [];
    const out = await endSessionsOfRevokedKeys(
      owners,
      async (uuid) => uuid !== "k1",
      async (sid) => {
        ended.push(sid);
      },
    );
    expect(out.sort()).toEqual(["s1", "s2"]);
    expect(ended.sort()).toEqual(["s1", "s2"]);
    expect(owners.owns("s1", "n|api_key:k1")).toBe(false);
    expect(owners.owns("s3", "n|api_key:k2")).toBe(true);
    expect(owners.owns("s4", "n|oauth:u1")).toBe(true);
  });

  it("leaves a key's sessions alone when its status cannot be read", async () => {
    const owners = setup();
    const out = await endSessionsOfRevokedKeys(
      owners,
      async () => {
        throw new Error("db down");
      },
      async () => {},
    );
    expect(out).toEqual([]);
    expect(owners.owns("s1", "n|api_key:k1")).toBe(true);
  });

  it("forgets a revoked session even if its cleanup throws", async () => {
    const owners = setup();
    const out = await endSessionsOfRevokedKeys(
      owners,
      async (uuid) => uuid !== "k2",
      async () => {
        throw new Error("close failed");
      },
    );
    expect(out).toEqual(["s3"]);
    expect(owners.owns("s3", "n|api_key:k2")).toBe(false);
  });

  it("sweeps every 30 s by default, REVOKED_KEY_SWEEP_MS when set and sane", () => {
    expect(revokedKeySweepMs({})).toBe(30_000);
    expect(revokedKeySweepMs({ REVOKED_KEY_SWEEP_MS: "5000" })).toBe(5000);
    expect(revokedKeySweepMs({ REVOKED_KEY_SWEEP_MS: "10" })).toBe(30_000);
    expect(revokedKeySweepMs({ REVOKED_KEY_SWEEP_MS: "x" })).toBe(30_000);
  });
});

describe("per-key session cap", () => {
  it("reads MAX_SESSIONS_PER_API_KEY, with unset, 0 and junk meaning no limit", () => {
    expect(maxSessionsPerApiKeyFromEnv({})).toBe(0);
    expect(maxSessionsPerApiKeyFromEnv({ MAX_SESSIONS_PER_API_KEY: "0" })).toBe(
      0,
    );
    expect(
      maxSessionsPerApiKeyFromEnv({ MAX_SESSIONS_PER_API_KEY: "many" }),
    ).toBe(0);
    expect(maxSessionsPerApiKeyFromEnv({ MAX_SESSIONS_PER_API_KEY: "3" })).toBe(
      3,
    );
  });

  it("forgets the key's oldest sessions so the new one fits, and no other key's", () => {
    const owners = new SessionOwners();
    owners.set("a1", "e|api_key:a", "a");
    owners.set("b1", "e|api_key:b", "b");
    owners.set("a2", "e|api_key:a", "a");
    owners.set("a3", "e|api_key:a", "a");
    const { evict } = owners.reserve("a", 2);
    expect(evict).toEqual(["a1", "a2"]);
    expect(owners.byApiKey().get("a")).toEqual(["a3"]);
    expect(owners.byApiKey().get("b")).toEqual(["b1"]);
  });

  it("counts places still being created, so a burst cannot pass the cap", () => {
    const owners = new SessionOwners();
    const taken = Array.from({ length: 5 }, () => owners.reserve("a", 3));
    // Only the three newest places survive; the two oldest were cancelled.
    expect(taken.map((t) => t.reservation.cancelled)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    const recorded = taken.map((t, i) =>
      owners.commit(t.reservation, `s${i}`, "e|api_key:a"),
    );
    expect(recorded).toEqual([false, false, true, true, true]);
    expect(owners.byApiKey().get("a")).toEqual(["s2", "s3", "s4"]);
  });

  it("gives a place back when its session is never created", () => {
    const owners = new SessionOwners();
    const first = owners.reserve("a", 1);
    owners.release(first.reservation);
    const second = owners.reserve("a", 1);
    expect(first.reservation.cancelled).toBe(false);
    expect(second.evict).toEqual([]);
    expect(owners.commit(second.reservation, "s1", "e|api_key:a")).toBe(true);
  });

  it("does nothing below the cap or with no limit", () => {
    const owners = new SessionOwners();
    owners.set("a1", "e|api_key:a", "a");
    expect(owners.reserve("a", 3).evict).toEqual([]);
    for (let i = 0; i < 5; i++) {
      const { reservation, evict } = owners.reserve("a", 0);
      expect(evict).toEqual([]);
      expect(reservation.cancelled).toBe(false);
    }
    expect(owners.byApiKey().get("a")).toEqual(["a1"]);
  });

  it("records the key uuid on commit, so the revoked-key sweep sees the session", () => {
    const owners = new SessionOwners();
    const { reservation } = owners.reserve("a", 0);
    expect(owners.commit(reservation, "s1", "e|api_key:a")).toBe(true);
    expect(owners.owns("s1", "e|api_key:a")).toBe(true);
    expect(owners.byApiKey().get("a")).toEqual(["s1"]);
  });
});
