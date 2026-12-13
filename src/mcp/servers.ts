import { type ExtensionFactory, createMcpExtension, type McpServerEntry } from "@earendil-works/pi-coding-agent";
import { type AuthProvider, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { TokenProvider } from "../shared/integrations/linear/token.js";

export interface McpServerRuntime {
  name: string;
  url: string;
  tokenProvider: TokenProvider;
}

/**
 * Pi extension that connects the given HTTP MCP servers for one session. Every server's tools are
 * declared to the model directly. Each server authenticates with its own client-credentials token, so
 * no interactive sign-in is possible or attempted.
 */
export function createMcpServersExtension(servers: readonly McpServerRuntime[]): ExtensionFactory {
  const byName = new Map(servers.map((server) => [server.name, server]));
  const entries: McpServerEntry[] = servers.map((server) => ({
    name: server.name,
    config: { url: server.url, exposure: "direct" },
    source: "bear-metal",
    scope: "extension",
  }));

  return createMcpExtension({
    loadConfig: () => ({ servers: entries, errors: [], autoEnableCodemode: false }),
    createTransport: (entry) => {
      const server = byName.get(entry.name);
      if (!server) throw new Error(`No MCP server ${entry.name} is configured`);
      return new StreamableHttpTransport({ url: server.url, authProvider: toAuthProvider(server.tokenProvider) });
    },
    openUrl: () => {
      throw new Error("Bear Metal cannot sign in to MCP servers interactively");
    },
    updateConfig: () => {
      throw new Error("Bear Metal does not save MCP configuration changes");
    },
  });
}

export function toAuthProvider(tokens: TokenProvider): AuthProvider {
  return {
    token: () => tokens.getToken(),
    onUnauthorized: async () => tokens.invalidate(),
  };
}
