// PUBLIC_OPENAPI_ENABLED=false leaves the OpenAPI router unmounted, so its paths 404 while the
// rest of /metamcp keeps working. The real sub-routers are replaced by stubs: this checks only
// what public-metamcp.ts mounts.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/utils/logger", () => ({
  default: { info() {}, warn() {}, error() {}, debug() {} },
}));

vi.mock("../db/repositories/endpoints.repo", () => ({
  endpointsRepository: { findAllWithNamespaces: async () => [] },
}));

vi.mock("./public-metamcp/openapi", async () => {
  const { default: ex } = await import("express");
  const router = ex.Router();
  router.get("/:endpoint_name/api/openapi.json", (_req, res) => {
    res.json({ openapi: "3.1.0" });
  });
  router.post("/:endpoint_name/api/:tool_name", (_req, res) => {
    res.json({ ok: true });
  });
  return { openApiRouter: router };
});

for (const mod of [
  "./public-metamcp/streamable-http",
  "./public-metamcp/sse",
  "./public-metamcp/admin",
]) {
  vi.doMock(mod, async () => {
    const { default: ex } = await import("express");
    return { default: ex.Router() };
  });
}

let server: Server | undefined;

async function serve(value: string | undefined): Promise<string> {
  if (value === undefined) delete process.env.PUBLIC_OPENAPI_ENABLED;
  else process.env.PUBLIC_OPENAPI_ENABLED = value;
  vi.resetModules();
  const { default: publicEndpointsRouter } = await import("./public-metamcp");
  const app = express();
  app.use("/metamcp", publicEndpointsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server?.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/metamcp`;
}

afterEach(async () => {
  delete process.env.PUBLIC_OPENAPI_ENABLED;
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server?.close(r));
    server = undefined;
  }
});

describe("public OpenAPI routes", () => {
  it("are served by default", async () => {
    const base = await serve(undefined);
    expect((await fetch(`${base}/example/api/openapi.json`)).status).toBe(200);
    const call = await fetch(`${base}/example/api/some_tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(call.status).toBe(200);
  });

  it("404 with PUBLIC_OPENAPI_ENABLED=false, and /health still answers", async () => {
    const base = await serve("false");
    expect((await fetch(`${base}/example/api/openapi.json`)).status).toBe(404);
    const call = await fetch(`${base}/example/api/some_tool`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(call.status).toBe(404);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });
});
