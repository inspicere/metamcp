// Whether /metamcp/<endpoint>/api and /api/openapi.json are served. MetaMCP serves them for every
// endpoint, and their tool calls share ONE backend session per namespace across every key, so
// one person's calls and backend state would be visible to the next. PUBLIC_OPENAPI_ENABLED set
// to an off value (false/0/no/n/off, as every other MetaMCP boolean setting) removes the routes
// (404) until they are bound to the calling key the way /mcp is.
import logger from "@/utils/logger";

import { parseBool } from "./parse-bool";

export function publicOpenApiEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PUBLIC_OPENAPI_ENABLED;
  const enabled = parseBool(raw, true);
  // parseBool falls back to the default for a value it does not know. Say so, since a typo in
  // an attempt to switch the routes off would otherwise leave them on silently.
  if (raw !== undefined && parseBool(raw, false) !== enabled) {
    logger.warn(
      `PUBLIC_OPENAPI_ENABLED=${JSON.stringify(raw)} is not a recognised boolean; the public OpenAPI routes stay enabled`,
    );
  }
  return enabled;
}
