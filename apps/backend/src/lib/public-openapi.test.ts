import { describe, expect, it } from "vitest";

import { publicOpenApiEnabled } from "./public-openapi";

describe("public OpenAPI switch (fix wave 1, L2)", () => {
  it("is on by default, as upstream", () => {
    expect(publicOpenApiEnabled({})).toBe(true);
  });
  it("is off with PUBLIC_OPENAPI_ENABLED=false, in any case", () => {
    expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: "false" })).toBe(
      false,
    );
    expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: " FALSE " })).toBe(
      false,
    );
  });
  it("stays on for anything else", () => {
    expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: "true" })).toBe(true);
    expect(publicOpenApiEnabled({ PUBLIC_OPENAPI_ENABLED: "0" })).toBe(true);
  });
});
