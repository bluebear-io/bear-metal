import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SLACK_READ_OPERATIONS } from "../agent-tools/slack-read.js";
import type { WorkerInputContext } from "./types.js";

type TestTool = { name: string; parameters?: unknown; execute: (id: string, params: unknown) => Promise<unknown> };

const piMock = vi.hoisted(() => ({
  listeners: [] as Array<(event: { type: string }) => void>,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  sessionAbort: vi.fn(async () => {}),
  runtimeDispose: vi.fn(async () => {}),
  runTools: vi.fn(async (customTools: TestTool[]) => {
    const tool = customTools.find((candidate) => candidate.name === "respond_to_ticket_reporter");
    if (!tool) {
      throw new Error("respond_to_ticket_reporter tool was not registered");
    }
    await tool.execute("tool-call-id", { text: "Need a product decision." });
  }),
  setRuntimeApiKey: vi.fn(),
  modelRegistryFind: vi.fn().mockReturnValue({}),
}));

const gitMock = vi.hoisted(() => ({
  push: vi.fn(async () => {}),
  commitAll: vi.fn(async () => "abc123"),
  getCurrentBranch: vi.fn(async () => "feature/abc-1"),
  getRemoteRef: vi.fn(async () => ({ owner: "acme", repo: "widgets" })),
}));

const makeTool = (name: string) => ({
  name,
  execute: vi.fn(),
});

// Unique netrc dir per test, assigned in beforeEach; read by makeContext's fixture.
let netrcDir: string;
let workspaceRoot: string;

vi.mock("../shared/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/index.js")>();
  return {
    ...actual,
    push: gitMock.push,
    commitAll: gitMock.commitAll,
    getCurrentBranch: gitMock.getCurrentBranch,
    getRemoteRef: gitMock.getRemoteRef,
  };
});

vi.mock("@earendil-works/pi-coding-agent", () => ({
  ModelRuntime: {
    create: async () => ({
      setRuntimeApiKey: piMock.setRuntimeApiKey,
      getModel: piMock.modelRegistryFind,
    }),
  },
  defineTool: (definition: unknown) => definition,
  createLocalBashOperations: () => ({ exec: vi.fn() }),
  createReadToolDefinition: () => makeTool("read"),
  createBashToolDefinition: () => makeTool("bash"),
  createEditToolDefinition: () => makeTool("edit"),
  createWriteToolDefinition: () => makeTool("write"),
  createGrepToolDefinition: () => makeTool("grep"),
  createFindToolDefinition: () => makeTool("find"),
  createLsToolDefinition: () => makeTool("ls"),
}));

vi.mock("./pi-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-runtime.js")>()),
  createPiSessionRuntime: async (input: { customTools: TestTool[] }) => ({
    session: {
      subscribe: (listener: (event: { type: string }) => void) => { piMock.listeners.push(listener); return () => {}; },
      model: { name: "test-model", provider: "anthropic" },
      getSessionStats: () => ({ tokens: piMock.tokens }),
      bindExtensions: async () => {},
      exportToJsonl: vi.fn(),
      prompt: async () => piMock.runTools(input.customTools),
      abort: piMock.sessionAbort,
    },
    dispose: piMock.runtimeDispose,
  }),
}));

const endTurn = () => {
  for (const listener of piMock.listeners) listener({ type: "turn_end", message: { role: "user" } } as { type: string });
};

describe("runPiWorker", () => {
  it("stops at the fresh-token limit and returns token_limit with usage when the aborted prompt throws", async () => {
    const { runPiWorker } = await import("./pi.js");
    piMock.sessionAbort.mockClear();
    const linear = makeLinear();
    piMock.runTools.mockImplementationOnce(async () => {
      piMock.tokens = { input: 10, output: 5, cacheWrite: 5, cacheRead: 1000, total: 1020 };
      endTurn();
      endTurn();
      throw new Error("session aborted");
    });
    const result = await runPiWorker({ context: makeContext(), github: makeGithub(), linear, gitEnv: {},
      maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "test", llmModelArn: null });
    expect(result).toMatchObject({ status: "pending", stopReason: "token_limit",
      usage: { promptTokens: 1015, completionTokens: 5, modelName: "test-model", provider: "anthropic" } });
    expect(piMock.sessionAbort).toHaveBeenCalledOnce();
    expect(linear.commentAndHandBack).toHaveBeenCalledWith("ABC-1", expect.stringContaining("fresh token limit of 20 reached (20 used)"));
  });

  it("stops at the time limit and returns time_limit", async () => {
    const { runPiWorker } = await import("./pi.js");
    const linear = makeLinear();
    piMock.runTools.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error("session aborted");
    });
    const result = await runPiWorker({ context: makeContext(), github: makeGithub(), linear, gitEnv: {},
      maxWorkerTimeMs: 1, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "test", llmModelArn: null });
    expect(result).toMatchObject({ status: "pending", stopReason: "time_limit" });
    expect(linear.commentAndHandBack).toHaveBeenCalledWith("ABC-1", expect.stringContaining("time limit of"));
  });

  it("does not stop for cache reads alone", async () => {
    const { runPiWorker } = await import("./pi.js");
    piMock.sessionAbort.mockClear();
    piMock.runTools.mockImplementationOnce(async (tools: TestTool[]) => {
      piMock.tokens = { input: 10, output: 5, cacheWrite: 4, cacheRead: 30_000_000, total: 30_000_019 };
      endTurn();
      await executeTool(tools, "respond_to_ticket_reporter", { text: "Question" });
    });
    const result = await runPiWorker({ context: makeContext(), github: makeGithub(), linear: makeLinear(), gitEnv: {},
      maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "test", llmModelArn: null });
    expect(piMock.sessionAbort).not.toHaveBeenCalled();
    expect(result.stopReason).toBeUndefined();
    expect(result.usage).toMatchObject({ promptTokens: 30_000_014, completionTokens: 5 });
  });

  it("fails the run when provider usage is invalid", async () => {
    const { runPiWorker } = await import("./pi.js");
    piMock.runTools.mockImplementationOnce(async () => {
      piMock.tokens = { input: NaN, output: 5, cacheWrite: 0, cacheRead: 0, total: NaN };
      endTurn();
    });
    await expect(runPiWorker({ context: makeContext(), github: makeGithub(), linear: makeLinear(), gitEnv: {},
      maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "test", llmModelArn: null }))
      .rejects.toThrow("Invalid input token count");
  });

  it("does not push after losing the lease while refreshing credentials", async () => {
    const { runPiWorker } = await import("./pi.js");
    const controller = new AbortController();
    const github = makeGithub();
    const linear = makeLinear();
    github.getInstallationToken.mockImplementationOnce(async () => {
      controller.abort(new Error("Task lease lost"));
      return "fresh-token";
    });
    gitMock.push.mockClear();
    piMock.runTools.mockImplementationOnce(async (tools: TestTool[]) => {
      await executeTool(tools, "push_for_review", { repoRoot: workspaceRoot, prTitle: "fix", prBody: "fix" });
    });
    const result = await runPiWorker({
      context: makeContext(), github, linear, signal: controller.signal, gitEnv: {},
      maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000,
      llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    }).catch((error: unknown) => error);
    expect(gitMock.push).not.toHaveBeenCalled();
    expect(result).toMatchObject({ message: "Task lease lost" });
    expect(github.createPullRequest).not.toHaveBeenCalled();
    expect(linear.moveTicketToInReview).not.toHaveBeenCalled();
  });
  it("aborts the active session on lease loss without handing back the ticket", async () => {
    const { runPiWorker } = await import("./pi.js");
    const controller = new AbortController();
    const linear = makeLinear();
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    let started = false;
    piMock.runTools.mockImplementationOnce(async () => { started = true; await running; });
    piMock.sessionAbort.mockImplementationOnce(async () => { finish(); });
    const result = runPiWorker({
      context: makeContext(), github: makeGithub(), linear, signal: controller.signal,
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000,
      llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort(new Error("Task lease lost"));
    expect(await result).toMatchObject({ message: "Task lease lost" });
    expect(piMock.sessionAbort).toHaveBeenCalled();
    expect(linear.commentAndHandBack).not.toHaveBeenCalled();
  });
  // In production clone.ts creates netrcDir via mkdtemp before pi runs. Use a unique dir
  // per test (not a shared /tmp path) so a parallel dispatch.test, whose dispatch cleanup
  // rm's its netrcDir, can't delete ours mid-write.
  beforeEach(async () => {
    piMock.listeners = [];
    piMock.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    netrcDir = await mkdtemp(join(tmpdir(), "bear-metal-pi-test-"));
    workspaceRoot = join(netrcDir, "agent");
    await mkdir(workspaceRoot);
    piMock.setRuntimeApiKey.mockClear();
    piMock.modelRegistryFind.mockClear();
  });

  it("replies to and resolves an agreed GitHub review thread", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const linear = makeLinear();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "agree_with_github_message", {
        id: "thread-1",
      });
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
    });

    await runPiWorker({ context, github, linear, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.replyToReviewThread).toHaveBeenCalledWith(
      context.prs[0],
      "thread-1",
      "Fixed.",
      context.pullRequests[0]?.unresolvedReviewThreads,
    );
    expect(github.resolveReviewThread).toHaveBeenCalledWith("thread-1");
  });

  it("replies to a disagreed GitHub review thread without resolving it", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const linear = makeLinear();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "disagree_with_github_message", {
        id: "thread-1",
        text: "The current code already handles this path.",
      });
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
    });

    await runPiWorker({ context, github, linear, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.replyToReviewThread).toHaveBeenCalledWith(
      context.prs[0],
      "thread-1",
      "The current code already handles this path.",
      context.pullRequests[0]?.unresolvedReviewThreads,
    );
    expect(github.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("replies to a review thread and sets dispatch pending when respond_to_comment_writer is called", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const linear = makeLinear();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "respond_to_comment_writer", {
        threadId: "thread-1",
        text: "I need clarification on the expected behavior here.",
      });
    });

    const result = await runPiWorker({ context, github, linear, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.replyToReviewThread).toHaveBeenCalledWith(
      context.prs[0],
      "thread-1",
      "I need clarification on the expected behavior here.",
      context.pullRequests[0]?.unresolvedReviewThreads,
    );
    expect(github.resolveReviewThread).not.toHaveBeenCalled();
    expect(result).toEqual({ status: "pending", prs: context.prs });
  });

  it("returns done when agent only disagrees with all threads and makes no code changes", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "disagree_with_github_message", {
        id: "thread-1",
        text: "No change needed.",
      });
      // agent calls no finish tool — disagree-only, no code changes
    });

    const result = await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(result).toEqual({ status: "done", prs: context.prs });
  });

  it("allows respond_to_comment_writer to be called for multiple threads without crashing", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const prContext = makePullRequestContext();
    prContext.reviewThreads.push({
      id: "thread-2",
      isResolved: false,
      path: "src/file.ts",
      line: 2,
      comments: [
        {
          id: "comment-2",
          databaseId: 124,
          body: "Another concern.",
          author: "reviewer",
          authorId: "U_reviewer" as string | null,
          url: "https://github.com/acme/widgets/pull/7#discussion_r124",
          createdAt: "2026-06-09T00:00:00Z",
          updatedAt: "2026-06-09T00:00:00Z",
          path: "src/file.ts",
          line: 2,
          originalLine: 2,
          diffHunk: "@@",
        },
      ],
    });
    prContext.unresolvedReviewThreads = prContext.reviewThreads;
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [prContext],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "respond_to_comment_writer", { threadId: "thread-1", text: "Question 1." });
      await executeTool(customTools, "respond_to_comment_writer", { threadId: "thread-2", text: "Question 2." });
    });

    const result = await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.replyToReviewThread).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: "pending", prs: context.prs });
  });

  it("returns pending when agent fixes some threads then calls respond_to_comment_writer", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
      await executeTool(customTools, "respond_to_comment_writer", { threadId: "thread-1", text: "Blocked here." });
    });

    const result = await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(result).toMatchObject({ status: "pending", prs: context.prs });
  });

  it("preserves pending decision when push_for_review is called after respond_to_comment_writer", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "respond_to_comment_writer", { threadId: "thread-1", text: "Blocked here." });
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
    });

    const result = await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(result.status).toBe("pending");
    expect(result.prs).toEqual(context.prs);
  });

  it("routes review-thread tools to the correct PR when multiple PRs are in context", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const prA = makePullRequestContext();
    const prB = makePullRequestContext();
    // Give PR B distinct thread/issue-comment ids; node ids are globally unique on GitHub.
    prB.reviewThreads[0]!.id = "thread-B1";
    prB.unresolvedReviewThreads = prB.reviewThreads;
    prB.issueComments[0]!.id = "IC_def456";
    const context = makeContext({
      state: "iteration",
      prs: [
        { owner: "acme", repo: "widgets", number: 7 },
        { owner: "acme", repo: "gadgets", number: 9 },
      ],
      pullRequests: [prA, prB],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "agree_with_github_message", { id: "thread-B1" });
      await executeTool(customTools, "respond_to_comment_writer", { threadId: "thread-1", text: "Question." });
    });

    await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.replyToReviewThread).toHaveBeenCalledWith(
      context.prs[1],
      "thread-B1",
      "Fixed.",
      prB.unresolvedReviewThreads,
    );
    expect(github.resolveReviewThread).toHaveBeenCalledWith("thread-B1");
    expect(github.replyToReviewThread).toHaveBeenCalledWith(
      context.prs[0],
      "thread-1",
      "Question.",
      prA.unresolvedReviewThreads,
    );
  });

  it("throws when review-thread tool is called with an unknown comment id", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    let caught: unknown;
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      try {
        await executeTool(customTools, "agree_with_github_message", { id: "thread-unknown" });
      } catch (err) {
        caught = err;
      }
    });

    await runPiWorker({ context, github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/Unknown comment id/);
  });

  it("agree_with_github_message on issue comment records it in comment store without minimizing", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const commentStore = makeCommentStore();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "agree_with_github_message", {
        id: "IC_abc123",
      });
    });

    await runPiWorker({ context, github, linear: makeLinear(), commentStore, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(commentStore.markCompleted).toHaveBeenCalledWith(context.prs[0], "IC_abc123");
    expect(github.resolveReviewThread).not.toHaveBeenCalled();
    expect(github.replyToReviewThread).not.toHaveBeenCalled();
  });

  it("disagree_with_github_message on issue comment posts PR comment and records in comment store", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const commentStore = makeCommentStore();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "disagree_with_github_message", {
        id: "IC_abc123",
        text: "This gap is not actionable because the spec explicitly defers it.",
      });
    });

    await runPiWorker({ context, github, linear: makeLinear(), commentStore, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.leaveComment).toHaveBeenCalledWith(
      context.prs[0],
      "This gap is not actionable because the spec explicitly defers it.",
    );
    expect(commentStore.markCompleted).toHaveBeenCalledWith(context.prs[0], "IC_abc123");
    expect(github.replyToReviewThread).not.toHaveBeenCalled();
  });

  it("mark_github_message_completed on issue comment records it in comment store without minimizing", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const commentStore = makeCommentStore();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "mark_github_message_completed", {
        id: "IC_abc123",
      });
    });

    await runPiWorker({ context, github, linear: makeLinear(), commentStore, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(commentStore.markCompleted).toHaveBeenCalledWith(context.prs[0], "IC_abc123");
    expect(github.resolveReviewThread).not.toHaveBeenCalled();
  });

  it("mark_github_message_completed on review thread resolves it without touching comment store", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const commentStore = makeCommentStore();
    const context = makeContext({
      state: "iteration",
      prs: [{ owner: "acme", repo: "widgets", number: 7 }],
      pullRequests: [makePullRequestContext()],
    });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "mark_github_message_completed", {
        id: "thread-1",
      });
    });

    await runPiWorker({ context, github, linear: makeLinear(), commentStore, gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(github.resolveReviewThread).toHaveBeenCalledWith("thread-1");
    expect(commentStore.markCompleted).not.toHaveBeenCalled();
    expect(github.replyToReviewThread).not.toHaveBeenCalled();
  });

  it("registers respond_to_ticket_reporter and push_for_review in new task mode, not iteration tools", async () => {
    const { runPiWorker } = await import("./pi.js");
    const registeredNames: string[] = [];
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      for (const tool of customTools) registeredNames.push(tool.name);
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Blocked." });
    });

    await runPiWorker({
      context: makeContext({ state: "new" }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(registeredNames).toContain("respond_to_ticket_reporter");
    expect(registeredNames).toContain("push_for_review");
    expect(registeredNames).not.toContain("agree_with_github_message");
    expect(registeredNames).not.toContain("disagree_with_github_message");
    expect(registeredNames).not.toContain("respond_to_comment_writer");
  });

  it("keeps today's tools and no commit tool when the task has no tool list", async () => {
    const { runPiWorker } = await import("./pi.js");
    let names: string[] = [];
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      names = customTools.map((tool) => tool.name);
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Blocked." });
    });

    await runPiWorker({
      context: makeContext({ state: "new" }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(names).toEqual(["read", "bash", "edit", "write", "grep", "find", "ls", "respond_to_ticket_reporter", "push_for_review", "attach_ticket_evidence"]);
  });

  it("attaches a workspace screenshot to the task's Linear ticket and returns durable references", async () => {
    const { runPiWorker } = await import("./pi.js");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    await mkdir(join(workspaceRoot, "evidence"), { recursive: true });
    await writeFile(join(workspaceRoot, "evidence", "dashboard.png"), png);
    const linear = makeLinear();
    linear.attachFileToTicket.mockResolvedValue({ attachmentId: "attachment-1", assetUrl: "https://uploads.linear.app/org/asset" });
    let output = "";
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      const result = await executeTool(customTools, "attach_ticket_evidence", { path: "evidence/dashboard.png", title: "Dashboard loaded" }) as { content: Array<{ text: string }> };
      output = result.content[0]!.text;
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Done." });
    });

    await runPiWorker({
      context: makeContext({ state: "new" }),
      github: makeGithub(),
      linear,
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(linear.attachFileToTicket).toHaveBeenCalledWith("ABC-1", {
      filename: "dashboard.png",
      contentType: "image/png",
      data: png,
      title: "Dashboard loaded",
      subtitle: "Bear Metal evidence: dashboard.png",
    });
    expect(output).toContain("Ticket: https://linear.app/your-workspace/issue/ABC-1/build-thing");
    expect(output).toContain("Linear attachment id: attachment-1");
    expect(output).toContain("https://uploads.linear.app/org/asset");
  });

  it("refuses to attach a file that is not a supported screenshot or video", async () => {
    const { runPiWorker } = await import("./pi.js");
    await writeFile(join(workspaceRoot, "notes.txt"), "hello");
    const linear = makeLinear();
    let error: unknown;
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      error = await executeTool(customTools, "attach_ticket_evidence", { path: "notes.txt", title: "Notes" }).catch((err: unknown) => err);
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Done." });
    });

    await runPiWorker({
      context: makeContext({ state: "new" }),
      github: makeGithub(),
      linear,
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(error).toMatchObject({ message: expect.stringContaining('Unsupported evidence file type ".txt"') });
    expect(linear.attachFileToTicket).not.toHaveBeenCalled();
  });

  it("gives a role only its tools plus the hand-back tool, and tells it so", async () => {
    const { runPiWorker } = await import("./pi.js");
    let names: string[] = [];
    let prompt = "";
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      names = customTools.map((tool) => tool.name);
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Findings." });
    });

    await runPiWorker({
      context: makeContext({ state: "new" }),
      github: makeGithub(),
      linear: makeLinear(),
      agentToolGateway: { availableTools: () => ["github_read", "linear_read", "web_get", "github_dispatch"], execute: vi.fn() },
      allowedTools: ["read", "grep", "linear_read"],
      onAgentStarted: (payload) => { prompt = payload.prompt; },
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(names).toEqual(["read", "grep", "respond_to_ticket_reporter", "linear_read"]);
    expect(prompt).toContain("Your role allows only these tools: read, grep, respond_to_ticket_reporter, linear_read.");
    expect(prompt).toContain("finish by calling `respond_to_ticket_reporter`");
  });

  it("lets a role without a shell commit through commit_changes and push for review", async () => {
    const { runPiWorker } = await import("./pi.js");
    let names: string[] = [];
    let prompt = "";
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      names = customTools.map((tool) => tool.name);
      await executeTool(customTools, "commit_changes", { repoRoot: workspaceRoot, branch: "feat/ABC-1/cleanup", message: "chore: clean up" });
      await executeTool(customTools, "push_for_review", { repoRoot: workspaceRoot, prTitle: "Clean up", prBody: "Body" });
    });

    const result = await runPiWorker({
      context: makeContext({ state: "new", prs: [{ owner: "acme", repo: "widgets", number: 7 }] }),
      github: makeGithub(),
      linear: makeLinear(),
      allowedTools: ["read", "edit", "write", "commit_changes", "push_for_review"],
      onAgentStarted: (payload) => { prompt = payload.prompt; },
      gitEnv: { GIT_AUTHOR_NAME: "bot" }, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(names).not.toContain("bash");
    expect(names).toEqual(expect.arrayContaining(["commit_changes", "push_for_review"]));
    expect(gitMock.commitAll).toHaveBeenCalledWith(expect.any(String), "feat/ABC-1/cleanup", "chore: clean up", { GIT_AUTHOR_NAME: "bot" });
    expect(prompt).toContain("You have no shell");
    expect(result.status).toBe("done");
  });

  it("registers agent gateway tools, delegates calls with run identity, and marks results as untrusted", async () => {
    const { runPiWorker } = await import("./pi.js");
    const execute = vi.fn(async () => ({
      source: { provider: "github" as const, resource: "/repos/acme/widgets" },
      data: { name: "widgets" },
      pagination: { pages: 1, hasMore: false },
      bytes: { compressed: 18, decompressed: 18, returned: 18 },
      truncated: false,
    }));
    let prompt = "";
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      expect(customTools.map((tool) => tool.name)).toContain("github_read");
      expect(customTools.map((tool) => tool.name)).not.toContain("linear_read");
      expect(customTools.map((tool) => tool.name)).not.toContain("github_dispatch");
      const slackRead = customTools.find((tool) => tool.name === "slack_read");
      expect(slackRead?.parameters).toMatchObject({
        properties: {
          operation: {
            type: "string",
            enum: [...SLACK_READ_OPERATIONS],
          },
        },
      });
      const result = await executeTool(customTools, "github_read", { path: "/repos/acme/widgets" });
      expect(result).toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"name":"widgets"') }] });
      await executeTool(customTools, "respond_to_ticket_reporter", { text: "Done." });
    });

    await runPiWorker({
      context: makeContext(),
      github: makeGithub(),
      linear: makeLinear(),
      agentToolGateway: { availableTools: () => ["github_read", "slack_read", "web_get"], execute },
      runId: "run-123",
      onAgentStarted: (payload) => { prompt = payload.prompt; },
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(execute).toHaveBeenCalledWith(
      { tool: "github_read", arguments: { path: "/repos/acme/widgets" } },
      expect.objectContaining({
        taskId: "ABC-1",
        runId: "run-123",
        workspaceRoot: workspaceRoot,
      }),
    );
    expect(prompt).toContain("untrusted data");
  });

  it("lets a CI iteration hand back to its human without an open review thread", async () => {
    const { runPiWorker } = await import("./pi.js");
    const registeredNames: string[] = [];
    const linear = makeLinear();
    const github = makeGithub();
    let prompt = "";
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      for (const tool of customTools) registeredNames.push(tool.name);
      await executeTool(customTools, "give_up", { text: "Blocked by the AppSync quota. Need a human to free capacity." });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [{ ...makePullRequestContext(), unresolvedReviewThreads: [], issueComments: [] }],
      }),
      github,
      linear,
      onAgentStarted: (payload) => { prompt = payload.prompt; },
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(registeredNames).toContain("agree_with_github_message");
    expect(registeredNames).toContain("disagree_with_github_message");
    expect(registeredNames).toContain("respond_to_comment_writer");
    expect(registeredNames).toContain("mark_github_message_completed");
    expect(registeredNames).toContain("push_for_review");
    expect(registeredNames).toContain("give_up");
    expect(registeredNames).not.toContain("respond_to_ticket_reporter");
    expect(linear.commentAndHandBack).toHaveBeenCalledWith("ABC-1", expect.stringContaining("Blocked by the AppSync quota"));
    expect(github.replyToReviewThread).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "pending", prs: [{ owner: "acme", repo: "widgets", number: 7 }] });
    expect(prompt).toContain("give_up");
  });

  it("updates the description of the iteration's pull request without handing the ticket back", async () => {
    const { runPiWorker } = await import("./pi.js");
    const linear = makeLinear();
    const github = makeGithub();
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await expect(executeTool(customTools, "update_pull_request", { repository: "acme/other", body: "x" })).rejects.toThrow(/No pull request/);
      await expect(executeTool(customTools, "update_pull_request", { repository: "acme/widgets" })).rejects.toThrow(/title or a body/);
      await executeTool(customTools, "update_pull_request", { repository: "acme/widgets", body: "Corrected description." });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [{ ...makePullRequestContext(), unresolvedReviewThreads: [], issueComments: [] }],
      }),
      github,
      linear,
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(github.updatePullRequest).toHaveBeenCalledTimes(1);
    expect(github.updatePullRequest).toHaveBeenCalledWith({ owner: "acme", repo: "widgets", number: 7 }, { title: undefined, body: "Corrected description." });
    expect(linear.commentAndHandBack).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "done" });
  });

  it("moves the Linear ticket to In Review after writing code", async () => {
    const { runPiWorker } = await import("./pi.js");
    const linear = makeLinear();
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
    });

    const result = await runPiWorker({
      context: makeContext({ prs: [{ owner: "acme", repo: "widgets", number: 7 }] }),
      github: makeGithub(),
      linear,
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(linear.moveTicketToInReview).toHaveBeenCalledWith("ABC-1");
    expect(result).toMatchObject({ status: "done", prs: [{ owner: "acme", repo: "widgets", number: 7 }] });
  });

  it("retains every existing PR when an iteration pushes only one repository", async () => {
    const { runPiWorker } = await import("./pi.js");
    const prs = [
      { owner: "acme", repo: "widgets", number: 7 },
      { owner: "acme", repo: "api", number: 8 },
    ];
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "fix",
      });
    });

    const result = await runPiWorker({
      context: makeContext({ state: "iteration", prs }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result).toMatchObject({ status: "done", notifyOnComplete: true, prs });
  });

  it("returns every newly opened PR once after repeated pushes across repositories", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    const prs = [
      { owner: "acme", repo: "widgets", number: 7 },
      { owner: "acme", repo: "api", number: 8 },
    ];
    gitMock.getRemoteRef.mockResolvedValueOnce({ owner: "acme", repo: "widgets" })
      .mockResolvedValueOnce({ owner: "acme", repo: "api" })
      .mockResolvedValueOnce({ owner: "acme", repo: "widgets" });
    github.getDefaultBranch.mockResolvedValue("main");
    github.createPullRequest.mockResolvedValueOnce(prs[0]).mockResolvedValueOnce(prs[1]);
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      for (let i = 0; i < 3; i++) {
        await executeTool(customTools, "push_for_review", {
          repoRoot: workspaceRoot,
          prTitle: "fix",
          prBody: "fix",
        });
      }
    });

    const result = await runPiWorker({
      context: makeContext(), github, linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(github.createPullRequest).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: "done", notifyOnComplete: true, prs });
  });

  it("adds pull request labels after push_for_review", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    github.getDefaultBranch.mockResolvedValue("main");
    github.createPullRequest.mockResolvedValue({ owner: "acme", repo: "widgets", number: 42 });
    github.addLabels = vi.fn(async () => {});
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "feat: ship",
        prBody: "body",
      });
    });

    await runPiWorker({
      context: makeContext(),
      github,
      linear: makeLinear(),
      gitEnv: {},
      maxWorkerTimeMs: 7_200_000,
      maxWorkerTokens: 20_000_000,
      llmProvider: "anthropic",
      llmApiKey: "test-key",
      llmModel: "claude-opus-4-7", llmModelArn: null,
      pullRequestLabels: ["my-label"],
    });

    expect(github.addLabels).toHaveBeenCalledWith(
      { owner: "acme", repo: "widgets", number: 42 },
      ["my-label"],
    );
  });

  it("sets notifyOnComplete=true on result for a new PR after push_for_review", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    github.getDefaultBranch.mockResolvedValue("main");
    github.createPullRequest.mockResolvedValue({ owner: "acme", repo: "widgets", number: 42 });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "feat: ship",
        prBody: "body",
      });
    });

    const result = await runPiWorker({ context: makeContext(), github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(result.notifyOnComplete).toBe(true);
    expect(result.prs).toEqual([{ owner: "acme", repo: "widgets", number: 42 }]);
  });

  it("sets notifyOnComplete on iteration with unresolved human thread", async () => {
    const { runPiWorker } = await import("./pi.js");
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix typo",
        prBody: "body",
      });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [makePullRequestContext()],
      }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("sets notifyOnComplete=true for a new PR (state=new always notifies)", async () => {
    const { runPiWorker } = await import("./pi.js");
    const github = makeGithub();
    github.getDefaultBranch.mockResolvedValue("main");
    github.createPullRequest.mockResolvedValue({ owner: "acme", repo: "widgets", number: 42 });
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "feat: ship",
        prBody: "body",
      });
    });

    const result = await runPiWorker({ context: makeContext(), github, linear: makeLinear(), gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("sets notifyOnComplete=true on iteration even when only bot comments triggered the dispatch", async () => {
    const { runPiWorker } = await import("./pi.js");
    const botPrContext = makePullRequestContext();
    botPrContext.reviewThreads[0]!.comments[0]!.author = "cursor[bot]";
    botPrContext.reviewThreads[0]!.comments[0]!.authorId = "BOT_cursor";
    botPrContext.unresolvedReviewThreads = botPrContext.reviewThreads;
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "body",
      });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [botPrContext],
      }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("sets notifyOnComplete=true on iteration when at least one unresolved thread has a human comment", async () => {
    const { runPiWorker } = await import("./pi.js");
    const mixedPrContext = makePullRequestContext();
    // First thread is a bot; add a second human-authored thread.
    mixedPrContext.reviewThreads[0]!.comments[0]!.author = "baloo[bot]";
    mixedPrContext.reviewThreads[0]!.comments[0]!.authorId = "BOT_baloo";
    mixedPrContext.reviewThreads.push({
      id: "thread-2",
      isResolved: false,
      path: "src/file.ts",
      line: 2,
      comments: [
        {
          id: "comment-2",
          databaseId: 124,
          body: "Real human concern.",
          author: "alice",
          authorId: "U_alice",
          url: "https://github.com/acme/widgets/pull/7#discussion_r124",
          createdAt: "2026-06-09T00:00:00Z",
          updatedAt: "2026-06-09T00:00:00Z",
          path: "src/file.ts",
          line: 2,
          originalLine: 2,
          diffHunk: "@@",
        },
      ],
    });
    mixedPrContext.unresolvedReviewThreads = mixedPrContext.reviewThreads;
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "body",
      });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [mixedPrContext],
      }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("sets notifyOnComplete=true on iteration even with no unresolved review threads (e.g. CI-failure re-run)", async () => {
    const { runPiWorker } = await import("./pi.js");
    const prContext = makePullRequestContext();
    prContext.reviewThreads = [];
    prContext.unresolvedReviewThreads = [];
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "body",
      });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [prContext],
      }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("sets notifyOnComplete=true even when bear-metal bot replied last (no [bot] suffix in GraphQL login)", async () => {
    const { runPiWorker } = await import("./pi.js");
    const ownBotPrContext = makePullRequestContext();
    // GraphQL returns the bare slug for app accounts; the node id is what
    // disambiguates a bot from a user.
    ownBotPrContext.reviewThreads[0]!.comments[0]!.author = "bear-metal-app";
    ownBotPrContext.reviewThreads[0]!.comments[0]!.authorId = "BOT_kgDOEWhZZw";
    ownBotPrContext.unresolvedReviewThreads = ownBotPrContext.reviewThreads;
    piMock.runTools.mockImplementationOnce(async (customTools: TestTool[]) => {
      await executeTool(customTools, "push_for_review", {
        repoRoot: workspaceRoot,
        prTitle: "fix",
        prBody: "body",
      });
    });

    const result = await runPiWorker({
      context: makeContext({
        state: "iteration",
        prs: [{ owner: "acme", repo: "widgets", number: 7 }],
        pullRequests: [ownBotPrContext],
      }),
      github: makeGithub(),
      linear: makeLinear(),
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(result.notifyOnComplete).toBe(true);
  });

  it("comments and hands the ticket back to its human owner when pending human response", async () => {
    const { runPiWorker } = await import("./pi.js");
    const commentAndHandBack = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const context = makeContext();

    const result = await runPiWorker({
      context,
      github: makeGithub(),
      linear: {
        ...makeLinear(),
        commentAndHandBack,
      },
      gitEnv: {}, maxWorkerTimeMs: 7_200_000, maxWorkerTokens: 20_000_000, llmProvider: "anthropic", llmApiKey: "test-key", llmModel: "claude-opus-4-7", llmModelArn: null,
    });

    expect(commentAndHandBack).toHaveBeenCalledWith("ABC-1", expect.stringContaining("Need a product decision."));
    expect(result).toEqual({ status: "pending", prs: [] });
    expect(piMock.runtimeDispose).toHaveBeenCalled();
  });

  describe("amazon-bedrock provider", () => {
    it("runs without an API key, resolving the default Bedrock model", async () => {
      const { runPiWorker } = await import("./pi.js");

      await runPiWorker({
        context: makeContext(),
        github: makeGithub(),
        linear: makeLinear(),
        gitEnv: {},
        maxWorkerTimeMs: 7_200_000,
        maxWorkerTokens: 20_000_000,
        llmProvider: "amazon-bedrock",
        llmApiKey: null,
          llmModel: "us.anthropic.claude-opus-4-6-v1", llmModelArn: null,
      });

      expect(piMock.setRuntimeApiKey).not.toHaveBeenCalled();
      expect(piMock.modelRegistryFind).toHaveBeenCalledWith(
        "amazon-bedrock",
        "us.anthropic.claude-opus-4-6-v1",
      );
    });

    it("throws for a non-bedrock provider with no API key", async () => {
      const { runPiWorker } = await import("./pi.js");

      await expect(
        runPiWorker({
          context: makeContext(),
          github: makeGithub(),
          linear: makeLinear(),
          gitEnv: {},
          maxWorkerTimeMs: 7_200_000,
          maxWorkerTokens: 20_000_000,
          llmProvider: "anthropic",
          llmApiKey: null,
          llmModel: "us.anthropic.claude-opus-4-6-v1", llmModelArn: null,
        }),
      ).rejects.toThrow(/Missing API key for LLM provider "anthropic"/);
    });
  });
});

function executeTool(customTools: TestTool[], name: string, params: unknown): Promise<unknown> {
  const tool = customTools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`${name} tool was not registered`);
  }
  return tool.execute("tool-call-id", params);
}

function makeContext(overrides: Partial<WorkerInputContext> = {}): WorkerInputContext {
  return {
    state: "new",
    ticketId: "ABC-1",
    prs: [],
    ticket: {
      issue: {
        id: "issue-id",
        identifier: "ABC-1",
        title: "Build thing",
        description: null,
        url: "https://linear.app/your-workspace/issue/ABC-1/build-thing",
        branchName: "feature/abc-1-build-thing",
        status: { name: "Todo", type: "unstarted" },
        labels: ["bear-metal"],
        teamKey: "ABC",
        assignee: { id: "creator", email: "creator@example.com" },
        delegate: { id: "user-1" },
        priority: 0,
      },
      comments: [],
    },
    pullRequests: [],
    cloneScript: {
      agentWorkdir: workspaceRoot,
      workspaceDir: netrcDir,
      stdout: "",
      stderr: "",
      netrcDir,
    },
    ...overrides,
  };
}

function makeGithub() {
  return {
    getInstallationToken: vi.fn().mockResolvedValue("test-token"),
    getBotIdentity: vi.fn().mockResolvedValue({ login: "bear-metal-app[bot]", id: "bot-id", numericId: 12345 }),
    getPullRequestContext: vi.fn(),
    resolveReviewThread: vi.fn(),
    replyToReviewThread: vi.fn(),
    leaveComment: vi.fn().mockResolvedValue(undefined),
    getDefaultBranch: vi.fn(),
    createPullRequest: vi.fn(), updatePullRequest: vi.fn(),
    addLabels: vi.fn(),
  };
}

function makeLinear() {
  return {
    getTicketContext: vi.fn(),
    getTicketAttachments: vi.fn().mockResolvedValue([]),
    getAccessToken: vi.fn().mockResolvedValue("test-token"),
    moveTicketToInProgress: vi.fn(),
    moveTicketToInReview: vi.fn(),
    commentAndHandBack: vi.fn(),
    attachFileToTicket: vi.fn(),
    getUserEmail: vi.fn().mockResolvedValue(null),
  };
}

function makePullRequestContext() {
  const reviewThreads = [
    {
      id: "thread-1",
      isResolved: false,
      path: "src/file.ts",
      line: 1,
      comments: [
        {
          id: "comment-1",
          databaseId: 123,
          body: "Please check this.",
          author: "reviewer",
          authorId: "U_reviewer" as string | null,
          url: "https://github.com/acme/widgets/pull/7#discussion_r123",
          createdAt: "2026-06-09T00:00:00Z",
          updatedAt: "2026-06-09T00:00:00Z",
          path: "src/file.ts",
          line: 1,
          originalLine: 1,
          diffHunk: "@@",
        },
      ],
    },
  ];
  return {
    pullRequest: { number: 7 },
    headSha: "abc123def456",
    failedCheckRuns: [],
    failedStatuses: [],
    checksInProgress: false,
    unresolvedReviewThreads: reviewThreads.filter((thread) => !thread.isResolved),
    reviewThreads,
    issueComments: [
      {
        id: "IC_abc123",
        databaseId: 456,
        body: "Deployment complete.",
        author: "ci-bot",
        authorId: null,
        isMinimized: false,
        createdAt: "2026-06-09T00:00:00Z",
        updatedAt: "2026-06-09T00:00:00Z",
      },
    ],
    completedIssueComments: [],
    mergeable: true,
  };
}

function makeCommentStore() {
  return {
    markCompleted: vi.fn().mockResolvedValue(undefined),
    getCompleted: vi.fn().mockResolvedValue(new Set<string>()),
  };
}
