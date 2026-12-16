// METAMCP_ADMIN_TOOLS_DISABLED: when true (parseBool: 1/true/yes/y/on), no session gets the
// MetaMCP admin MCP tools, whatever an endpoint's enable_metamcp_admin_tools flag says. Unset or
// false leaves the per-endpoint flag in charge, as before. It is read on every use; changing it
// takes a restart, as for any env var.
import { parseBool } from "../parse-bool";

export function adminToolsDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseBool(env.METAMCP_ADMIN_TOOLS_DISABLED, false);
}
