import { describe, expect, it } from "vitest";
import { createMcpServerRuntimes } from "./runtimes.js";

const spec = {
  url: "https://mcp.example/mcp",
  auth: { tokenEndpoint: "https://auth.example/oauth2/token", clientId: "client", scopes: "mcp:read", getClientSecret: () => "secret" },
};

describe("createMcpServerRuntimes", () => {
  it("names each configured server by its key and keeps its URL", async () => {
    const [runtime] = await createMcpServerRuntimes({ bluebear: spec });
    expect(runtime?.name).toBe("bluebear");
    expect(runtime?.url).toBe("https://mcp.example/mcp");
  });

  it("rejects a name Pi cannot use as a tool namespace", async () => {
    await expect(createMcpServerRuntimes({ "bad name": spec })).rejects.toThrow("not a valid name");
  });

  it("returns no servers when none are configured", async () => {
    await expect(createMcpServerRuntimes(undefined)).resolves.toEqual([]);
  });
});
