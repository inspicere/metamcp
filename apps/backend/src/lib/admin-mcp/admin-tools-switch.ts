// METAMCP_ADMIN_TOOLS_DISABLED: when true (parseBool: 1/true/yes/y/on), no session gets the
// MetaMCP admin MCP tools, whatever an endpoint's enable_metamcp_admin_tools flag says. Unset or
// false leaves the per-endpoint flag in charge, as before. It is read on every use; changing it
// takes a restart, as for any env var.
import logger from "@/utils/logger";

import { parseBool } from "../parse-bool";

// Values already warned about, so a bad value is logged once rather than on every tools/list.
const warned = new Set<string>();

export function adminToolsDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.METAMCP_ADMIN_TOOLS_DISABLED;
  const disabled = parseBool(raw, false);
  // parseBool falls back to the default for a value it does not know, which here leaves the
  // admin tools available. Say so, since that is probably a typo in an attempt to disable them.
  if (
    raw !== undefined &&
    parseBool(raw, true) !== disabled &&
    !warned.has(raw)
  ) {
    warned.add(raw);
    logger.warn(
      `METAMCP_ADMIN_TOOLS_DISABLED=${JSON.stringify(raw)} is not a recognised boolean; the admin MCP tools stay governed by each endpoint's setting`,
    );
  }
  return disabled;
}
