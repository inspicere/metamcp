import { describe, expect, it } from "vitest";

import { SessionOwners, sessionPrincipal } from "./session-owner";

describe("sessionPrincipal", () => {
  it("names an API-key caller by endpoint and key uuid", () => {
    expect(
      sessionPrincipal({
        endpointName: "notarium",
        authMethod: "api_key",
        apiKeyUuid: "11111111-1111-4111-8111-111111111111",
      }),
    ).toBe("notarium|api_key:11111111-1111-4111-8111-111111111111");
  });

  it("names an OAuth caller by endpoint and user id", () => {
    expect(
      sessionPrincipal({
        endpointName: "notarium",
        authMethod: "oauth",
        oauthUserId: "user-1",
      }),
    ).toBe("notarium|oauth:user-1");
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
