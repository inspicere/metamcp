import { describe, expect, it, vi } from "vitest";

import {
  applyRegistrationControls,
  isFatalBootstrapError,
  RegistrationControlError,
} from "./registration-controls";

const fail = async () => {
  throw new Error("fixture: config table unavailable");
};

describe("registration controls", () => {
  it("writes both switches", async () => {
    const write = vi.fn(async (_key: string, _value: string) => {});
    await applyRegistrationControls(
      { disableUiRegistration: true, disableSsoRegistration: false },
      write,
    );
    expect(write.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["DISABLE_SIGNUP", "true"],
      ["DISABLE_SSO_SIGNUP", "false"],
    ]);
  });

  it("throws when sign-up should be closed and the write fails", async () => {
    await expect(
      applyRegistrationControls(
        { disableUiRegistration: true, disableSsoRegistration: false },
        fail,
      ),
    ).rejects.toBeInstanceOf(RegistrationControlError);
  });

  it("throws when SSO sign-up should be closed and the write fails", async () => {
    const write = vi.fn(async (key: string) => {
      if (key === "DISABLE_SSO_SIGNUP") await fail();
    });
    await expect(
      applyRegistrationControls(
        { disableUiRegistration: false, disableSsoRegistration: true },
        write,
      ),
    ).rejects.toBeInstanceOf(RegistrationControlError);
  });

  it("only warns when a failed write would have opened registration", async () => {
    const warn = vi.fn();
    await applyRegistrationControls(
      { disableUiRegistration: false, disableSsoRegistration: false },
      fail,
      warn,
    );
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("marks only the registration error as fatal", () => {
    expect(isFatalBootstrapError(new RegistrationControlError("X", null))).toBe(
      true,
    );
    expect(isFatalBootstrapError(new Error("other bootstrap failure"))).toBe(
      false,
    );
  });
});
