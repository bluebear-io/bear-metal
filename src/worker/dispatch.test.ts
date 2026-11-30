import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BearMetalConfig } from "../customization/types.js";
import type { WorkerInputContext } from "./types.js";

const state = vi.hoisted(() => ({ calls: [] as string[], piInputs: [] as any[], tasks: [] as any[], downloadedAttachments: [] as any[], throwPi: false }));
vi.mock("./pi.js", () => ({
  runPiWorker: async (input: any) => {
    state.calls.push("pi"); state.piInputs.push(input);
    if (state.throwPi) throw new Error("pi failed");
    return { status: "pending", prs: [] };
  },
}));
vi.mock("./attachments.js", () => ({
  downloadTicketAttachments: async (attachments: any[]) => {
    state.downloadedAttachments.push(attachments);
    return [];
  },
}));

describe("dispatch customization boundary", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bear-metal-dispatch-test-"));
    process.env.BEAR_METAL_WORKSPACE_DIR = root;
    state.calls.length = 0; state.piInputs.length = 0; state.tasks.length = 0; state.downloadedAttachments.length = 0; state.throwPi = false;
  });
  afterEach(async () => { delete process.env.BEAR_METAL_WORKSPACE_DIR; await rm(root, { recursive: true, force: true }); });

  it("customizes before building and passes exact provider, model, prompt, and limits to Pi", async () => {
    const config = makeConfig();
    const result = await dispatch(config);
    expect(result.status).toBe("pending");
    expect(state.calls).toEqual(["customize", "build", "in-progress", "pi"]);
    expect(state.piInputs[0]).toMatchObject({ llmProvider: "openai", llmModel: "gpt-test", llmApiKey: "openai-key", systemPrompt: "Extra", maxWorkerTimeMs: 123, maxWorkerTokens: 456 });
  });

  it("runs a task API ticket as its profile, with the request and tighter limits on its first run", async () => {
    const profile = { id: "developer", name: "Developer", instructions: "Write code.", toolCeiling: [], shell: true, customerData: false };
    const deadline = new Date(Date.now() + 100).toISOString();
    await dispatch(makeConfig(), { api: { profile, firstRun: { instruction: "Fix it", inputs: { area: "billing" }, deadline, maxTokens: 50 } } });
    expect(state.tasks[0]?.profile).toEqual(profile);
    expect(state.piInputs[0].maxWorkerTokens).toBe(50);
    expect(state.piInputs[0].maxWorkerTimeMs).toBeLessThanOrEqual(100);
    expect(state.piInputs[0].context.request).toEqual({ instruction: "Fix it", inputs: { area: "billing" } });

    await dispatch(makeConfig(), { api: { profile } });
    expect(state.tasks[1]?.profile).toEqual(profile);
    expect(state.piInputs[1]).toMatchObject({ maxWorkerTimeMs: 123, maxWorkerTokens: 456 });
    expect(state.piInputs[1].context.request).toBeUndefined();
  });

  it("resolves only the selected provider", async () => {
    const config = makeConfig();
    const anthropic = config.llmProviders.anthropic as { getApiKey: ReturnType<typeof vi.fn> };
    const openai = config.llmProviders.openai as { getApiKey: ReturnType<typeof vi.fn> };
    await dispatch(config);
    expect(openai.getApiKey).toHaveBeenCalledOnce(); expect(anthropic.getApiKey).not.toHaveBeenCalled();
  });

  it("fails before workspace construction when the selected provider is absent", async () => {
    const config = makeConfig(); config.llmProviders = {};
    await expect(dispatch(config)).rejects.toThrow("unconfigured LLM provider");
    expect(state.calls).toEqual(["customize"]);
  });

  it("moves the ticket to In Progress before starting Pi", async () => {
    await dispatch(makeConfig());
    expect(state.calls.indexOf("in-progress")).toBeLessThan(state.calls.indexOf("pi"));
  });

  it("keeps simultaneous attempts for one ticket in separate checkouts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const built: string[] = [];
    const config = makeConfig();
    const original = config.customizeTask;
    config.customizeTask = async (task) => {
      const customization = await original(task);
      return { ...customization, buildWorkspace: async ({ workspacePath }) => {
        built.push(workspacePath);
        await writeFile(join(workspacePath, "README.md"), workspacePath);
        await gate;
      } };
    };
    const attempts = [dispatch(config), dispatch(config)];
    try {
      await vi.waitFor(() => expect(built).toHaveLength(2));
      expect(new Set(built).size).toBe(2);
    } finally {
      release();
      await Promise.all(attempts);
    }
    for (const path of built) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the entire owned task workspace on success and Pi failure", async () => {
    await dispatch(makeConfig());
    await expect(stat(state.piInputs[0].context.cloneScript.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
    state.throwPi = true;
    await expect(dispatch(makeConfig())).rejects.toThrow("pi failed");
    await expect(stat(state.piInputs[1].context.cloneScript.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses context attachments once, exposes all to customization, and downloads only Linear uploads", async () => {
    const ticket = makeTicketContext();
    ticket.attachments = [
      { id: "upload", title: "Evidence", url: "https://uploads.linear.app/evidence" },
      { id: "link", title: "Design", url: "https://example.com/design" },
    ];
    const integrations = makeIntegrations({ ticket });

    await dispatch(makeConfig(), { integrations });

    expect(integrations.linear.getTicketContext).toHaveBeenCalledOnce();
    expect(integrations.linear.getTicketAttachments).not.toHaveBeenCalled();
    expect(state.tasks[0].attachments).toEqual(ticket.attachments);
    expect(state.downloadedAttachments).toEqual([[ticket.attachments[0]]]);
  });

  it("skips completed-comment storage when a pull request has no issue comments", async () => {
    const pullRequest = makePullRequestContext([]);
    const commentStore = { getCompleted: vi.fn(), markCompleted: vi.fn() };
    await dispatch(makeConfig(), { state: "iteration", prs: [{ owner: "acme", repo: "repo", number: 1 }], integrations: makeIntegrations({ pullRequest, commentStore }) });

    expect(commentStore.getCompleted).not.toHaveBeenCalled();
    expect(state.piInputs[0].context.pullRequests[0]).toBe(pullRequest);
  });

  it("applies ticket labels before In Progress when customizeTask returns ticketLabels", async () => {
    const addLabelsByName = vi.fn(async () => ["missing-label"]);
    const config = makeConfig();
    config.customizeTask = async (task) => {
      if (!("identifier" in task)) throw new Error("Expected a Linear task");
      state.tasks.push(task);
      state.calls.push("customize");
      return {
        llm: { provider: "openai", model: "gpt-test" },
        buildWorkspace: async ({ workspacePath }) => { state.calls.push("build"); await writeFile(join(workspacePath, "README.md"), "ready"); },
        ticketLabels: ["my-label", "missing-label"],
      };
    };
    const integrations = makeIntegrations();
    integrations.linear.addLabelsByName = addLabelsByName;
    await dispatch(config, { integrations, ticketIssueId: "issue-uuid", hasSlackLinkedTicket: async () => false });
    expect(addLabelsByName).toHaveBeenCalledWith("id", ["my-label", "missing-label"]);
    expect(state.calls.indexOf("in-progress")).toBeGreaterThan(state.calls.indexOf("build"));
  });

  it("preserves the pull request context when no issue comments are completed", async () => {
    const pullRequest = makePullRequestContext([{ id: "comment-1", body: "Review", author: "reviewer", authorId: null, databaseId: 1, isMinimized: false, createdAt: "created", updatedAt: "updated" }]);
    const commentStore = { getCompleted: vi.fn(async () => new Set<string>()), markCompleted: vi.fn() };
    await dispatch(makeConfig(), { state: "iteration", prs: [{ owner: "acme", repo: "repo", number: 1 }], integrations: makeIntegrations({ pullRequest, commentStore }) });

    expect(commentStore.getCompleted).toHaveBeenCalledOnce();
    expect(state.piInputs[0].context.pullRequests[0]).toBe(pullRequest);
  });

  it("hands the agent only what the pull-request filter keeps and traces what it acted on and ignored", async () => {
    const comment = (id: string, author: string, body: string) => ({ id, body, author, authorId: null, databaseId: 1, isMinimized: false, createdAt: "c", updatedAt: "u" });
    const pullRequest = {
      ...makePullRequestContext([comment("IC_bot", "deploy-bot", "Preview deployed"), comment("IC_human", "reviewer", "Rename this")]),
      failedCheckRuns: [{ checkRun: { name: "Approval status", app: { slug: "gatekeeper" } }, annotations: [] }],
    };
    const config = makeConfig();
    config.pullRequestFilter = {
      ignoreCheck: (check) => check.name === "Approval status",
      ignoreComment: (c) => c.author === "deploy-bot",
    };
    const traces: Array<{ kind: string; content: Record<string, unknown> }> = [];
    const onTraceEvent = (kind: string, content: Record<string, unknown>) => { traces.push({ kind, content }); state.calls.push(`trace:${kind}`); };
    await dispatch(config, { state: "iteration", prs: [{ owner: "acme", repo: "repo", number: 1 }], integrations: makeIntegrations({ pullRequest }), onTraceEvent });

    const handed = state.piInputs[0].context.pullRequests[0];
    expect(handed.failedCheckRuns).toEqual([]);
    expect(handed.issueComments.map((c: { id: string }) => c.id)).toEqual(["IC_human"]);
    expect(traces.map((t) => t.kind)).toEqual(["pull_request_inputs"]);
    expect(state.calls.indexOf("trace:pull_request_inputs")).toBeLessThan(state.calls.indexOf("pi"));
    expect(traces[0]!.content).toEqual({
      pullRequests: [{
        pullRequest: "acme/repo#1",
        failedChecks: [],
        openReviewThreads: [],
        openComments: [{ id: "IC_human", author: "reviewer", excerpt: "Rename this" }],
        ignoredChecks: ["Approval status"],
        ignoredComments: [{ id: "IC_bot", author: "deploy-bot", excerpt: "Preview deployed" }],
      }],
    });

    traces.length = 0;
    await dispatch(config, { integrations: makeIntegrations(), onTraceEvent });
    expect(traces).toEqual([]);
  });
});

async function dispatch(
  config: BearMetalConfig,
  options: {
    state?: "new" | "iteration";
    prs?: Array<{ owner: string; repo: string; number: number }>;
    integrations?: ReturnType<typeof makeIntegrations>;
    ticketIssueId?: string;
    hasSlackLinkedTicket?: (id: string) => Promise<boolean>;
    api?: import("./dispatch.js").DispatchInput["api"];
    onTraceEvent?: (kind: string, content: Record<string, unknown>) => void;
  } = {},
) {
  const { dispatch } = await import("./dispatch.js");
  return dispatch({
    state: options.state ?? "new",
    iteration: 1,
    ticketId: "ABC-1",
    runId: "run-1",
    prs: options.prs ?? [],
    integrations: options.integrations ?? makeIntegrations(),
    agentToolGateway: { availableTools: () => [], execute: vi.fn() },
    config,
    ticketIssueId: options.ticketIssueId,
    hasSlackLinkedTicket: options.hasSlackLinkedTicket,
    ...(options.api ? { api: options.api } : {}),
    onTraceEvent: options.onTraceEvent,
  });
}

function makeConfig(): BearMetalConfig {
  return {
    linear: { clientId: "id", getClientSecret: () => "secret" },
    github: { appId: 1, installationId: 2, getPrivateKey: () => "private" },
    agentIntegrations: {
      github: { appId: 3, installationId: 4, getPrivateKey: () => "agent-private" },
      linear: { clientId: "agent-id", getClientSecret: () => "agent-secret" },
      slack: { getBotToken: () => "agent-slack" },
    },
    llmProviders: { anthropic: { getApiKey: vi.fn(() => "anthropic-key") }, openai: { getApiKey: vi.fn(() => "openai-key") } },
    customizeTask: async (task) => {
      if (!("identifier" in task)) throw new Error("Expected a Linear task");
      expect(task.identifier).toBe("ABC-1"); expect(Object.isFrozen(task)).toBe(true); state.tasks.push(task); state.calls.push("customize");
      return { llm: { provider: "openai", model: "gpt-test" }, additionalSystemPrompt: "Extra", limits: { maxDurationMs: 123, maxTokens: 456 }, buildWorkspace: async ({ workspacePath }) => { state.calls.push("build"); await writeFile(join(workspacePath, "README.md"), "ready"); } };
    },
  };
}

function makeIntegrations(options: { ticket?: WorkerInputContext["ticket"]; pullRequest?: any; commentStore?: any } = {}) {
  return {
    github: {
      getInstallationToken: vi.fn(async () => "github-token"), getBotIdentity: vi.fn(async () => ({ login: "bear-metal", id: "bot", numericId: 1, userNumericId: 1 })), getPullRequestContext: vi.fn(async () => options.pullRequest), resolveReviewThread: vi.fn(), replyToReviewThread: vi.fn(), leaveComment: vi.fn(), getDefaultBranch: vi.fn(), createPullRequest: vi.fn(), updatePullRequest: vi.fn(),
    },
    linear: {
      getTicketContext: vi.fn(async () => options.ticket ?? makeTicketContext()), getTicketAttachments: vi.fn(async () => []), getAccessToken: vi.fn(async () => "linear-token"), moveTicketToInProgress: vi.fn(async () => { state.calls.push("in-progress"); }), moveTicketToInReview: vi.fn(), commentAndHandBack: vi.fn(), attachFileToTicket: vi.fn(), getUserEmail: vi.fn(async () => null), addLabelsByName: vi.fn(async (_id: string, _names: readonly string[]) => [] as string[]),
    },
    commentStore: options.commentStore,
  };
}

function makeTicketContext(): WorkerInputContext["ticket"] {
  return { issue: { id: "id", identifier: "ABC-1", title: "Task", description: null, url: "https://linear.app/ABC-1", branchName: "branch", status: { name: "Todo", type: "unstarted" }, priority: 0, labels: [], teamKey: "ABC", assignee: null, delegate: null }, comments: [] };
}

function makePullRequestContext(issueComments: any[]) {
  return { pullRequest: { number: 1 }, headSha: "sha", failedCheckRuns: [], failedStatuses: [], unresolvedReviewThreads: [], reviewThreads: [], issueComments, completedIssueComments: [], mergeable: true };
}
