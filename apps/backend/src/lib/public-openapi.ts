// Whether /metamcp/<endpoint>/api and /api/openapi.json are served. MetaMCP serves them for every
// endpoint, and their tool calls share ONE backend session per namespace across every key, so
// one person's calls and backend state would be visible to the next. PUBLIC_OPENAPI_ENABLED set
// to an off value (false/0/no/n/off, as every other MetaMCP boolean setting) removes the routes
// (404) until they are bound to the calling key the way /mcp is.
import { parseBool } from "./parse-bool";

export function publicOpenApiEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseBool(env.PUBLIC_OPENAPI_ENABLED, true);
}
