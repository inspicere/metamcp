// METAMCP_ADMIN_TOOLS_DISABLED switches the admin MCP tools off for every endpoint, whatever an
// endpoint's enable_metamcp_admin_tools flag in the database says.
import type { DatabaseEndpoint } from "@repo/zod-types";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApiKeyAuthenticatedRequest } from "@/middleware/api-key-oauth.middleware";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@/utils/logger", () => ({
  default: { info() {}, warn, error() {}, debug() {} },
}));
vi.mock("./resolve-auth-user", () => ({
  resolveAdminUserIdFromRequest: async () => "admin-user",
}));

import {
  clearAdminToolsContext,
  getAdminToolsContext,
  setAdminToolsContext,
} from "./admin-session-context";
import { buildAdminToolsOptions } from "./build-admin-tools-options";

// An endpoint with the admin tools switched on in the database.
const endpoint = {
  name: "example",
  enable_metamcp_admin_tools: true,
  enable_api_key_auth: true,
  enable_oauth: false,
} as unknown as DatabaseEndpoint;
const req = {
  headers: { "x-api-key": "TESTONLY-key" },
  authMethod: "api_key",
  apiKeyUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
} as unknown as ApiKeyAuthenticatedRequest;

describe("METAMCP_ADMIN_TOOLS_DISABLED", () => {
  afterEach(() => {
    delete process.env.METAMCP_ADMIN_TOOLS_DISABLED;
    clearAdminToolsContext("s1");
  });

  it("leaves the endpoint flag in charge when unset", async () => {
    expect(await buildAdminToolsOptions(endpoint, req)).toEqual({
      enabled: true,
      userId: "admin-user",
    });
  });

  it("gives no admin tools to a session when set, though the endpoint flag is on", async () => {
    process.env.METAMCP_ADMIN_TOOLS_DISABLED = "true";
    expect(await buildAdminToolsOptions(endpoint, req)).toBeUndefined();
  });

  it("hides a context recorded earlier, so tools/list adds no admin tools and calls are refused", () => {
    setAdminToolsContext("s1", { enabled: true, userId: "admin-user" });
    process.env.METAMCP_ADMIN_TOOLS_DISABLED = "yes";
    expect(getAdminToolsContext("s1")).toBeUndefined();
  });

  it("accepts the usual off values", async () => {
    for (const v of ["false", "0", "off", ""]) {
      process.env.METAMCP_ADMIN_TOOLS_DISABLED = v;
      expect(await buildAdminToolsOptions(endpoint, req)).toBeDefined();
    }
  });

  it("warns once about an unrecognised value, which leaves the tools on", async () => {
    warn.mockClear();
    process.env.METAMCP_ADMIN_TOOLS_DISABLED = "ture";
    expect(await buildAdminToolsOptions(endpoint, req)).toBeDefined();
    await buildAdminToolsOptions(endpoint, req);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not warn for recognised values or when unset", async () => {
    warn.mockClear();
    for (const v of ["true", "false", "0", "on"]) {
      process.env.METAMCP_ADMIN_TOOLS_DISABLED = v;
      await buildAdminToolsOptions(endpoint, req);
    }
    delete process.env.METAMCP_ADMIN_TOOLS_DISABLED;
    await buildAdminToolsOptions(endpoint, req);
    expect(warn).not.toHaveBeenCalled();
  });
});
