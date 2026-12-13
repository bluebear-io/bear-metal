import type { McpServerSpec } from "../customization/types.js";
import { AppTokenProvider } from "../shared/integrations/linear/token.js";
import type { McpServerRuntime } from "./servers.js";

// Same character set Pi uses for server names, so a name maps to one tool namespace.
const SERVER_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;
// Generic OAuth client-credentials tokens last about an hour; the Linear default (24h) would re-mint on every call.
export const MCP_TOKEN_REFRESH_WINDOW_MS = 60_000;

type TokenLogger = ConstructorParameters<typeof AppTokenProvider>[0]["logger"];

export async function createMcpServerRuntimes(
  specs: Readonly<Record<string, McpServerSpec>> | undefined,
  logger?: TokenLogger,
): Promise<McpServerRuntime[]> {
  return Promise.all(
    Object.entries(specs ?? {}).map(async ([name, spec]) => {
      if (!SERVER_NAME.test(name)) throw new Error(`MCP server name ${JSON.stringify(name)} is not a valid name`);
      const clientSecret = await spec.auth.getClientSecret();
      return {
        name,
        url: spec.url,
        tokenProvider: new AppTokenProvider({
          clientId: spec.auth.clientId,
          clientSecret,
          scopes: spec.auth.scopes,
          tokenEndpoint: spec.auth.tokenEndpoint,
          refreshWindowMs: MCP_TOKEN_REFRESH_WINDOW_MS,
          logger,
        }),
      };
    }),
  );
}
