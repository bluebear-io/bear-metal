import { mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_TOKENS, type BearMetalConfig, type TaskProfile } from "../customization/types.js";
import { buildTask, customizeAndResolve } from "../customization/task.js";
import { filterPullRequestContext } from "../customization/pull-request-filter.js";
import type { AgentToolGatewayLike } from "../agent-tools/types.js";
import { createLogger } from "../shared/index.js";
import { runWorkspaceBuilder, workspaceForTicket } from "./clone.js";
import { downloadTicketAttachments } from "./attachments.js";
import { runPiWorker } from "./pi.js";
import { workspaceGitEnv } from "./pull-request.js";
import type {
  DispatchResult,
  DispatchState,
  DispatchToolCall,
  PullRequestRef,
  WorkerInputContext,
  WorkerIntegrations,
} from "./types.js";
import type { McpServerRuntime } from "../mcp/servers.js";

export type { DispatchResult, DispatchState, PullRequestRef };

const logger = createLogger({
  level: process.env.LOG_LEVEL ?? "info",
  name: "worker:dispatch",
  pretty: process.env.LOG_PRETTY === "true" || process.env.LOG_PRETTY === "1",
});

export interface DispatchInput {
  signal?: AbortSignal;
  state: DispatchState;
  ticketId: string;
  ticketIssueId?: string;
  hasSlackLinkedTicket?: (ticketIssueId: string) => Promise<boolean>;
  runId: string;
  prs: PullRequestRef[];
  integrations: WorkerIntegrations;
  agentToolGateway?: AgentToolGatewayLike;
  mcpServers?: readonly McpServerRuntime[];
  config: BearMetalConfig;
  iteration: number;
  /** Set when the task API delegated the ticket: the profile every run uses, and the request for its first run. */
  api?: {
    profile: TaskProfile;
    firstRun?: { instruction: string; inputs?: Record<string, unknown>; deadline: string; maxTokens: number };
  };
  onToolCallProgress?: (calls: DispatchToolCall[]) => void;
  onTraceEvent?: (kind: string, content: Record<string, unknown>) => void;
  onWorkspaceBuilding?: () => void;
  onWorkspaceBuilt?: (agentWorkdir: string) => void;
  onAgentStarted?: (payload: {
    state: DispatchState;
    ticket: WorkerInputContext["ticket"];
    pullRequests: WorkerInputContext["pullRequests"];
    prs: PullRequestRef[];
    prompt: string;
  }) => void;
}

export async function dispatch(input: DispatchInput): Promise<DispatchResult> {
  const { state, ticketId, integrations, prs } = input;
  validateDispatchInputs(state, ticketId, prs);
  input.signal?.throwIfAborted();

  const { github, linear, commentStore } = integrations;
  const workspaceDir = resolve(workspaceForTicket(ticketId), randomUUID());

  logger.debug({ ticketId, state, prCount: prs.length, workspaceDir }, "dispatch starting");

  const [githubToken, ticket, rawPullRequests, botIdentity] = await Promise.all([
    github.getInstallationToken(),
    linear.getTicketContext(ticketId).then((t) => {
      logger.debug({ ticketId }, "linear ticket fetched");
      return t;
    }),
    Promise.all(
      prs.map((pr) =>
        github.getPullRequestContext(pr).then((p) => {
          logger.debug({ owner: pr.owner, repo: pr.repo, number: pr.number }, "github PR context fetched");
          return filterPullRequestContext(p, input.config.pullRequestFilter);
        }),
      ),
    ),
    github.getBotIdentity().then((identity) => {
      logger.debug({ login: identity.login }, "bot identity fetched");
      return identity;
    }),
  ]);

  const pullRequests = commentStore
    ? await Promise.all(rawPullRequests.map(async (ctx, idx) => {
      if (ctx.issueComments.length === 0) return ctx;
      const completedIds = await commentStore.getCompleted(prs[idx]!);
      if (completedIds.size === 0) return ctx;
      return { ...ctx, issueComments: ctx.issueComments.filter((c) => !completedIds.has(c.id)), completedIssueComments: ctx.issueComments.filter((c) => completedIds.has(c.id)) };
    }))
    : rawPullRequests;
  if (state === "iteration") {
    input.onTraceEvent?.("pull_request_inputs", {
      pullRequests: pullRequests.map((pr, idx) => ({
        pullRequest: `${prs[idx]!.owner}/${prs[idx]!.repo}#${prs[idx]!.number}`,
        failedChecks: [
          ...pr.failedCheckRuns.map((f) => (f.checkRun as { name?: unknown } | null)?.name ?? null),
          ...pr.failedStatuses.map((f) => (f.status as { context?: unknown } | null)?.context ?? null),
        ],
        openReviewThreads: pr.unresolvedReviewThreads.map((t) => ({ id: t.id, lastAuthor: t.comments.at(-1)?.author ?? null })),
        openComments: pr.issueComments.map((c) => ({ id: c.id, author: c.author, excerpt: c.body.slice(0, 200) })),
        ignoredChecks: pr.ignoredChecks ?? [],
        ignoredComments: pr.ignoredComments ?? [],
      })),
    });
  }
  const ticketAttachments = ticket.attachments ?? [];
  const fromSlack = input.ticketIssueId && input.hasSlackLinkedTicket
    ? await input.hasSlackLinkedTicket(input.ticketIssueId)
    : false;
  const task = buildTask({
    state,
    iteration: input.iteration,
    ticket,
    attachments: ticketAttachments,
    prs,
    pullRequests,
    trigger: fromSlack ? "slack" : "linear",
    profile: input.api?.profile,
  });
  const { customization, llm } = await customizeAndResolve(input.config, task);
  const firstRun = input.api?.firstRun;
  let maxWorkerTimeMs = customization.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  let maxWorkerTokens = customization.limits?.maxTokens ?? DEFAULT_MAX_TOKENS;
  if (firstRun) {
    maxWorkerTimeMs = Math.max(0, Math.min(maxWorkerTimeMs, Date.parse(firstRun.deadline) - Date.now()));
    maxWorkerTokens = Math.min(maxWorkerTokens, firstRun.maxTokens);
  }
  input.signal?.throwIfAborted();
  logger.info({ ticketId, provider: llm.provider, model: llm.model, modelArn: llm.modelArn }, "selected task LLM");

  await mkdir(workspaceDir, { recursive: true });
  input.onWorkspaceBuilding?.();
  const cloneScript = await runWorkspaceBuilder({
    workspaceDir,
    githubToken,
    buildWorkspace: customization.buildWorkspace,
    signal: input.signal,
  }).then((r) => {
    logger.debug({ workspaceDir, agentWorkdir: r.agentWorkdir }, "workspace builder completed");
    input.onWorkspaceBuilt?.(r.agentWorkdir);
    return r;
  });

  try {
  input.signal?.throwIfAborted();
  const linearAccessToken = await linear.getAccessToken();
  const evidenceAttachments = await downloadTicketAttachments(
    ticketAttachments.filter((attachment) => URL.canParse(attachment.url) && new URL(attachment.url).hostname === "uploads.linear.app"),
    `${cloneScript.agentWorkdir}/.git/bear-metal-artifacts`,
    linearAccessToken,
  );

  const context: WorkerInputContext = {
    state,
    ticketId,
    prs,
    ticket,
    pullRequests,
    cloneScript,
    evidenceAttachments,
    ...(firstRun ? { request: { instruction: firstRun.instruction, ...(firstRun.inputs ? { inputs: firstRun.inputs } : {}) } } : {}),
  };

  input.signal?.throwIfAborted();
  if (customization.ticketLabels?.length && linear.addLabelsByName) {
    try {
      const missing = await linear.addLabelsByName(ticket.issue.id, customization.ticketLabels);
      if (missing.length) logger.warn({ ticketId, missing }, "ticket labels not found in Linear");
    } catch (err) {
      logger.warn({ err, ticketId }, "failed to apply ticket labels");
    }
  }
  await linear.moveTicketToInProgress(ticketId);
  input.signal?.throwIfAborted();
  logger.debug({ ticketId }, "linear ticket moved to in progress");

  const gitEnv = workspaceGitEnv(cloneScript.netrcDir, botIdentity);

    const result = await runPiWorker({
      context, github, linear, commentStore, gitEnv, agentToolGateway: input.agentToolGateway, mcpServers: input.mcpServers,
      signal: input.signal,
      runId: input.runId,
      systemPrompt: customization.additionalSystemPrompt,
      pullRequestLabels: customization.pullRequestLabels,
      allowedTools: customization.tools,
      onAgentStarted: input.onAgentStarted,
      onToolCallProgress: input.onToolCallProgress,
      onTraceEvent: input.onTraceEvent,
      maxWorkerTimeMs,
      maxWorkerTokens,
      llmProvider: llm.provider,
      llmApiKey: llm.apiKey,
      llmModel: llm.model,
      llmModelArn: llm.modelArn,
      prs,
    });
    logger.info({ ticketId, status: result.status }, "pi worker session completed");
    return result;
  } finally {
    await rm(cloneScript.netrcDir, { recursive: true, force: true });
    try {
      await rm(cloneScript.workspaceDir, { recursive: true, force: true });
      logger.info({ ticketId, workspaceDir: cloneScript.workspaceDir }, "removed task workspace");
    } catch (error) {
      logger.error({ ticketId, workspaceDir: cloneScript.workspaceDir, error }, "failed to remove task workspace");
    }
  }
}

export function validateDispatchInputs(state: DispatchState, ticketId: string, prs: PullRequestRef[]): void {
  if (state !== "new" && state !== "iteration") {
    throw new Error(`Unsupported dispatch state: ${String(state)}`);
  }
  if (!ticketId.trim()) {
    throw new Error("ticketId is required");
  }
  if (state === "new" && prs.length > 0) {
    throw new Error('state "new" must not include any pull requests');
  }
  if (state === "iteration" && prs.length === 0) {
    throw new Error('state "iteration" requires at least one pull request');
  }
}
