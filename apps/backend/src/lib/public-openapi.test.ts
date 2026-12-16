import { describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@/utils/logger", () => ({
  default: { info() {}, warn, error() {}, debug() {} },
}));

import { publicOpenApiEnabled } from "./public-openapi";

describe("public OpenAPI switch", () => {
  it("is on by default", () => {
    expect(publicOpenApiEnabled({})).toBe(true);
  });

  it("is off for every off value MetaMCP's other boolean settings accept", () => {
    for (const v of ["false", " FALSE ", "0", "no", "N", "off", "Off"]) {
      expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: v })).toBe(false);
    }
  });

  it("is on for on values", () => {
    for (const v of ["true", "1", "yes", "on"]) {
      expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: v })).toBe(true);
    }
  });

  it("keeps the default for an empty or unrecognised value, and warns", () => {
    for (const v of ["", "disabled", "nope"]) {
      warn.mockClear();
      expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: v })).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it("does not warn for a recognised value or when unset", () => {
    warn.mockClear();
    for (const v of ["false", "on", "0"]) {
      publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: v });
    }
    publicOpenApiEnabled({});
    expect(warn).not.toHaveBeenCalled();
  });
});
