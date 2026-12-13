import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { BearMetalConfig } from "../customization/types.js";
import { SqlDbClient } from "../db/client.js";
import { SlackThreadApi } from "../manager/slack-thread-api.js";
import type { SlackIntegration, SlackReadClient } from "../shared/integrations/slack/client.js";
import { runSlackAgent } from "./slack-agent.js";

const sessionFactory = vi.hoisted(() => vi.fn());
vi.mock("./pi-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-runtime.js")>()),
  createPiSessionRuntime: async (options: unknown) => {
    const { session, dispose } = await sessionFactory(options);
    return { session, dispose: dispose ?? (async () => {}) };
  },
}));

describe("Slack agent review deferral", () => {
  it("reports the session start before prompting and ends the session through the runtime", async () => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-lifecycle-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    const events: string[] = [];
    sessionFactory.mockResolvedValue({
      session: {
        subscribe: () => () => {},
        bindExtensions: async () => { events.push("bindExtensions"); },
        prompt: async () => { events.push("prompt"); },
        getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
      },
      dispose: async () => { events.push("runtime.dispose"); },
    });
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await runSlackAgent({
        task: { id: "lifecycle-coordinator", type: "coordinator", request: "request", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        prompt: "prompt", config, db, tools: [], getGithubToken: async () => "token",
      });
      expect(events).toEqual(["bindExtensions", "prompt", "runtime.dispose"]);
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("fails on the time limit and still ends the session when an extension session_start never settles", async () => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-stuck-bind-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    const events: string[] = [];
    sessionFactory.mockResolvedValue({
      session: {
        subscribe: () => () => {},
        bindExtensions: () => new Promise<void>(() => {}),
        prompt: async () => { events.push("prompt"); },
        abort: async () => { events.push("abort"); },
        getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
      },
      dispose: async () => { events.push("runtime.dispose"); },
    });
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        limits: { maxDurationMs: 50 },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await expect(runSlackAgent({
        task: { id: "stuck-bind-coordinator", type: "coordinator", request: "request", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        prompt: "prompt", config, db, tools: [], getGithubToken: async () => "token",
      })).rejects.toThrow("Slack agent time limit reached");
      expect(events).toEqual(["abort", "runtime.dispose"]);
      expect((await db.getAgentRunDetail("stuck-bind-coordinator"))?.run.error).toContain("Slack agent time limit reached");
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  it.each(["research", "coordinator"] as const)("provides shell execution only to %s tasks when appropriate", async (type) => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-shell-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    const taskId = type === "research" ? (await db.createSlackTask({
      type: "research", thread: { workspaceId: "T", channelId: "C", threadTs: "100.0" },
      sourceTs: "101.0", requestIndex: 1, request: "research", quote: "research",
    })).task.id : "shell-coordinator";
    if (type === "research") await db.claimSlackResearchTask();
    sessionFactory.mockImplementation(async (options) => ({ session: {
      subscribe: () => () => {},
      prompt: async () => {
        const bash = options.customTools.find((tool: { name: string }) => tool.name === "bash");
        if (type === "coordinator") {
          expect(bash).toBeUndefined();
          return;
        }
        expect(bash).toBeDefined();
        const result = await bash.execute("shell-call", { command: "printf research-shell-ready" });
        expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("research-shell-ready") })]));
        const granted = options.customTools.map((tool: { name: string }) => tool.name);
        expect(granted).not.toContain("write");
        expect(granted).not.toContain("edit");
      },
      bindExtensions: async () => {},
      getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
    } }));
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await runSlackAgent({
        task: { id: taskId, type, request: "research", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        prompt: "Research", config, db, tools: [], githubToken: "token", getGithubToken: async () => "token",
      });
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("aborts the review session and records a clean deferred run", async () => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-deferred-review-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    let deferred = false;
    let notifyAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => { notifyAbort = resolve; });
    const abort = vi.fn(async () => { notifyAbort?.(); });
    const listeners: Array<(event: unknown) => void> = [];
    const tool = defineTool({
      name: "defer_review", label: "Defer review", description: "Defer on a newer message",
      parameters: Type.Object({}),
      execute: async () => {
        deferred = true;
        return { content: [{ type: "text" as const, text: "Deferred" }], details: { deferred: true } };
      },
    });
    sessionFactory.mockResolvedValue({ session: {
      subscribe: (listener: (event: unknown) => void) => { listeners.push(listener); return () => {}; },
      prompt: async () => {
        const result = await tool.execute("call-1", {}, undefined, undefined, {} as never);
        for (const listener of listeners) listener({ type: "tool_execution_end", toolCallId: "call-1", toolName: tool.name, result, isError: false });
        await aborted;
      },
      abort,
      bindExtensions: async () => {},
      getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
    } });
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await runSlackAgent({
        task: { id: "review-deferred", type: "coordinator", request: "review", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        prompt: "Review answer", config, db, tools: [tool], getGithubToken: async () => "token",
        stopRequested: () => deferred,
        validateOutcome: async () => { expect(deferred).toBe(true); },
        output: async () => ({ decision: "Research review deferred." }),
      });
      expect(abort).toHaveBeenCalledTimes(1);
      expect((await db.getAgentRunDetail("review-deferred"))?.run).toMatchObject({ status: "succeeded", stopReason: "deferred", error: null });
      expect((await db.getAgentRunDetail("review-deferred"))?.run.resultJson).toBe('{"decision":"Research review deferred."}');
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("Slack agent BlueBear owner", () => {
  it.each([
    { name: "the sender's email", owner: { slackUserId: "U1", directory: { findUserEmail: async () => "sender@example.com" } }, want: "sender@example.com" },
    { name: "no owner for a bot sender", owner: { slackUserId: "B1", directory: slackUsers({ ok: true, user: { id: "B1", is_bot: true, profile: {} } }) }, want: null },
    { name: "no owner without a sender", owner: { slackUserId: null, directory: { findUserEmail: async () => "unused@example.com" } }, want: null },
    { name: "no owner when the caller names none", owner: undefined, want: null },
  ])("starts the session with $name", async ({ owner, want }) => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-owner-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    const ownerEmails: unknown[] = [];
    sessionFactory.mockImplementation(async (options: { ownerEmail?: string | null }) => {
      ownerEmails.push(options.ownerEmail ?? null);
      return { session: {
        subscribe: () => () => {},
        bindExtensions: async () => {},
        prompt: async () => {},
        getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }),
      } };
    });
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await runSlackAgent({
        task: { id: "owner-coordinator", type: "coordinator", request: "request", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        owner,
        prompt: "prompt", config, db, tools: [], getGithubToken: async () => "token",
      });
      expect(ownerEmails).toEqual([want]);
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "a human sender has no email", response: { ok: true, user: { id: "U1", is_bot: false, profile: {} } }, error: "missing user email (check the users:read.email scope)" },
    { name: "the sender email lookup fails", response: { ok: false, error: "missing_scope" }, error: "missing_scope" },
  ])("fails the run when $name", async ({ response, error }) => {
    const base = await mkdtemp(join(tmpdir(), "bear-metal-owner-test-"));
    vi.stubEnv("BEAR_METAL_WORKSPACE_DIR", base);
    const db = new SqlDbClient("sqlite::memory:", 5);
    await db.initSchema();
    const config: BearMetalConfig = {
      linear: { clientId: "id", getClientSecret: () => "secret" },
      github: { appId: 1, installationId: 1, getPrivateKey: () => "key" },
      llmProviders: { anthropic: { getApiKey: () => "test-key" } },
      customizeTask: () => ({
        llm: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" },
        buildWorkspace: async ({ workspacePath }) => { await writeFile(join(workspacePath, "AGENTS.md"), "Repository guidance"); },
      }),
    };
    try {
      await expect(runSlackAgent({
        task: { id: "owner-lookup-failed", type: "coordinator", request: "request", slack: { workspaceId: "T", channelId: "C", threadTs: "100.0", sourceTs: "101.0" } },
        owner: { slackUserId: "U1", directory: slackUsers(response) },
        prompt: "prompt", config, db, tools: [], getGithubToken: async () => "token",
      })).rejects.toThrow(`Cannot resolve Slack email for U1: ${error}`);
      expect(sessionFactory).not.toHaveBeenCalled();
      expect((await db.getAgentRunDetail("owner-lookup-failed"))?.run).toMatchObject({ status: "failed" });
    } finally {
      sessionFactory.mockReset();
      vi.unstubAllEnvs();
      await db.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});

function slackUsers(response: unknown): SlackThreadApi {
  return new SlackThreadApi({ call: async () => response } as unknown as SlackReadClient, {} as SlackIntegration);
}
