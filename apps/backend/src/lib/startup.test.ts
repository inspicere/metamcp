// initializeOnStartup swallows bootstrap errors unless BOOTSTRAP_FAIL_HARD=true, except a
// registration switch that could not be recorded as closed: that one always stops startup.
import { afterEach, describe, expect, it, vi } from "vitest";

const init = vi.hoisted(() => vi.fn());

vi.mock("./bootstrap.service", () => ({
  initializeEnvironmentConfiguration: init,
}));
vi.mock("../db/repositories", () => ({
  mcpServersRepository: {},
  namespacesRepository: {},
}));
vi.mock("./metamcp", () => ({ metaMcpServerPool: {} }));
vi.mock("./metamcp/server-error-tracker", () => ({ serverErrorTracker: {} }));
vi.mock("./metamcp/utils", () => ({ convertDbServerToParams: vi.fn() }));

import { RegistrationControlError } from "./registration-controls";
import { initializeOnStartup } from "./startup";

describe("initializeOnStartup", () => {
  afterEach(() => {
    delete process.env.BOOTSTRAP_FAIL_HARD;
    delete process.env.BOOTSTRAP_ENABLE;
    init.mockReset();
    vi.restoreAllMocks();
  });

  it("stops startup when registration could not be closed, without BOOTSTRAP_FAIL_HARD", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    init.mockRejectedValue(
      new RegistrationControlError("DISABLE_SIGNUP", new Error("db down")),
    );
    await expect(initializeOnStartup()).rejects.toBeInstanceOf(
      RegistrationControlError,
    );
  });

  it("still ignores other bootstrap errors without BOOTSTRAP_FAIL_HARD", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    init.mockRejectedValue(new Error("namespace bootstrap failed"));
    await expect(initializeOnStartup()).resolves.toBeUndefined();
  });

  it("stops startup on any bootstrap error with BOOTSTRAP_FAIL_HARD=true", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.BOOTSTRAP_FAIL_HARD = "true";
    init.mockRejectedValue(new Error("namespace bootstrap failed"));
    await expect(initializeOnStartup()).rejects.toThrow(/namespace/);
  });
});
