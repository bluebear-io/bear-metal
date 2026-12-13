import { describe, expect, it } from "vitest";
import { McpAuthRequiredError, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { TokenProvider } from "../shared/integrations/linear/token.js";
import { toAuthProvider } from "./servers.js";

describe("MCP auth on a rejected credential", () => {
  it("refetches the token once after a 401, then fails with an auth error", async () => {
    let tokenMints = 0;
    let invalidations = 0;
    const tokens: TokenProvider = {
      getToken: async () => `token-${++tokenMints}`,
      invalidate: () => {
        invalidations += 1;
      },
    };
    let requests = 0;
    const transport = new StreamableHttpTransport({
      url: new URL("https://mcp.example.test/mcp"),
      authProvider: toAuthProvider(tokens),
      fetch: async () => {
        requests += 1;
        return new Response("unauthorized", { status: 401 });
      },
    });

    await transport.start();
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toBeInstanceOf(McpAuthRequiredError);

    expect(requests).toBe(2);
    expect(invalidations).toBe(1);
    expect(tokenMints).toBe(2);
  });
});
