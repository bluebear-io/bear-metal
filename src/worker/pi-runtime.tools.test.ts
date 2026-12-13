import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionFactory, ModelRuntime, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiSessionRuntime } from "./pi-runtime.js";

const noopTool = (name: string) =>
  defineTool({
    name,
    label: name,
    description: name,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  });

describe("createPiSessionRuntime tool activation", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bear-metal-pi-tools-test-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("activates Bear Metal and direct MCP tools, and no Pi built-in", async () => {
    const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models.json"), refreshOnCreate: false });
    const model = modelRuntime.getModel("anthropic", "claude-opus-5-5");
    if (!model) throw new Error("test model missing from the Pi catalog");
    const mcpTool: ExtensionFactory = (pi) => {
      pi.registerTool({ ...noopTool("mcp__bluebear__search_docs"), exposure: "direct" });
    };

    const runtime = await createPiSessionRuntime({
      cwd: root,
      modelRuntime,
      model,
      customTools: [noopTool("commit_changes")],
      extensions: [mcpTool],
    });
    try {
      await runtime.session.bindExtensions({});
      const active = runtime.session.getActiveToolNames();

      expect(active).toContain("commit_changes");
      expect(active).toContain("mcp__bluebear__search_docs");
      for (const builtin of ["read", "bash", "edit", "write", "find", "grep", "ls"]) {
        expect(active).not.toContain(builtin);
      }
    } finally {
      runtime.dispose();
    }
  });
});
