import { describe, expect, it } from "vitest";
import { mcpServersGrantedBy } from "./grants.js";
import type { McpServerRuntime } from "./servers.js";

const server = (name: string): McpServerRuntime => ({ name, url: `https://${name}.example/mcp`, tokenProvider: {} as McpServerRuntime["tokenProvider"] });

describe("mcpServersGrantedBy", () => {
  it("reaches no server when the task has no tool list", () => {
    expect(mcpServersGrantedBy([server("bluebear")], undefined)).toEqual([]);
  });

  it("reaches only the servers named by an mcp grant", () => {
    const granted = mcpServersGrantedBy([server("bluebear"), server("github")], ["read", "mcp.bluebear"]);
    expect(granted.map((s) => s.name)).toEqual(["bluebear"]);
  });

  it("does not match a server whose name only shares a prefix", () => {
    expect(mcpServersGrantedBy([server("blue")], ["mcp.bluebear"])).toEqual([]);
  });
});
