import { describe, expect, it } from "vitest";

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

  it("keeps the default for an empty or unrecognised value", () => {
    for (const v of ["", "disabled", "nope"]) {
      expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: v })).toBe(true);
    }
  });
});
