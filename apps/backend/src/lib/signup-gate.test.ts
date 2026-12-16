import { describe, expect, it } from "vitest";

import { checkSignupAllowed, withBootstrapSignup } from "./signup-gate";

const closed = { signupDisabled: true, ssoSignupDisabled: true };

describe("sign-up gate", () => {
  it("refuses an ordinary sign-up while registration is closed", () => {
    expect(() =>
      checkSignupAllowed({ ...closed, email: "a@x", path: "/sign-up/email" }),
    ).toThrow(/disabled/);
  });

  it("allows an ordinary sign-up while registration is open", () => {
    expect(() =>
      checkSignupAllowed({
        signupDisabled: false,
        ssoSignupDisabled: true,
        email: "a@x",
        path: "/sign-up/email",
      }),
    ).not.toThrow();
  });

  it("lets bootstrap create exactly its own email while registration is closed", async () => {
    await withBootstrapSignup("Admin@X", async () => {
      expect(() =>
        checkSignupAllowed({
          ...closed,
          email: "admin@x",
          path: "/sign-up/email",
        }),
      ).not.toThrow();
      expect(() =>
        checkSignupAllowed({
          ...closed,
          email: "other@x",
          path: "/sign-up/email",
        }),
      ).toThrow(/disabled/);
    });
  });

  it("forgets the allowance when bootstrap's call ends, even when it throws", async () => {
    await expect(
      withBootstrapSignup("admin@x", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(() =>
      checkSignupAllowed({
        ...closed,
        email: "admin@x",
        path: "/sign-up/email",
      }),
    ).toThrow(/disabled/);
  });

  it("never lets the bootstrap allowance open an SSO registration", async () => {
    await withBootstrapSignup("admin@x", async () => {
      expect(() =>
        checkSignupAllowed({
          ...closed,
          email: "admin@x",
          path: "/callback/oidc",
        }),
      ).toThrow(/SSO/);
    });
  });
});
