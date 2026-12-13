import type { AgentToolChoice } from "../customization/types.js";
import type { McpServerRuntime } from "./servers.js";

/**
 * The configured servers a grant list reaches. A grant is `mcp.<server>`; a task without a grant list
 * reaches none, since MCP servers are never part of a default tool set.
 */
export function mcpServersGrantedBy(
  servers: readonly McpServerRuntime[],
  allowed: readonly AgentToolChoice[] | undefined,
): McpServerRuntime[] {
  if (allowed === undefined) return [];
  return servers.filter((server) => allowed.includes(`mcp.${server.name}`));
}
