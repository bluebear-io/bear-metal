import { rm } from "node:fs/promises";
import { ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentToolGatewayLike } from "../agent-tools/types.js";
import { customizeAndResolve } from "../customization/task.js";
import { narrowTools } from "../customization/tools.js";
import { DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_TOKENS, type BearMetalConfig, type Task } from "../customization/types.js";
import type { DbClient } from "../db/client.js";
import { createLogger } from "../shared/index.js";
import { runWorkspaceBuilder, workspaceForResearchTask } from "./clone.js";
import { CoordinatorWorkspaceCache } from "./coordinator-workspace.js";
import { resolveSessionModel } from "./model.js";
import { createAgentGatewayTools } from "./pi.js";
import { createPiSessionRuntime, disposePiSessionRuntime } from "./pi-runtime.js";
import { AgentTraceWriter, redactTraceText, traceJson } from "./trace.js";
import { untilStopped } from "./until-stopped.js";
import { createWorkspaceGuardedTools } from "./workspace-guard.js";
import { excludedBuiltinTools } from "./pi-builtin-tools.js";

const logger = createLogger({
  level: process.env.LOG_LEVEL ?? "info",
  name: "worker:slack-agent",
  pretty: process.env.LOG_PRETTY === "true" || process.env.LOG_PRETTY === "1",
});

const coordinatorWorkspaces = new WeakMap<BearMetalConfig, CoordinatorWorkspaceCache>();

function coordinatorWorkspaceFor(config: BearMetalConfig): CoordinatorWorkspaceCache {
  let cache = coordinatorWorkspaces.get(config);
  if (!cache) {
    cache = new CoordinatorWorkspaceCache();
    coordinatorWorkspaces.set(config, cache);
  }
  return cache;
}

export interface SlackUserDirectory {
  findUserEmail(userId: string): Promise<string | null>;
}

export async function runSlackAgent(input: {
  task: Task;
  /** The Slack user whose message the session answers; BlueBear reports their email as its owner. */
  owner?: { slackUserId: string | null; directory: SlackUserDirectory };
  prompt: string;
  config: BearMetalConfig;
  db: DbClient;
  tools: ToolDefinition[];
  validateOutcome?: () => Promise<void>;
  output?: () => unknown;
  stopRequested?: () => boolean;
  gateway?: AgentToolGatewayLike;
  githubToken?: string;
  getGithubToken?: () => Promise<string>;
}): Promise<void> {
  if (input.task.type === "coding" || input.task.type === "api") throw new Error(`Slack agent cannot execute a ${input.task.type} task`);
  const workspaceDir = input.task.type === "research"
    ? workspaceForResearchTask(input.task.id)
    : undefined;
  const traceWriter = new AgentTraceWriter(input.db, input.task.id);
  let netrcDir: string | undefined;
  let coordinatorLease: Awaited<ReturnType<CoordinatorWorkspaceCache["acquire"]>> | undefined;
  let agentWorkdir = workspaceDir ?? "";
  let runError: string | null = null;
  let runStarted = false;
  let outputJson: string | undefined;
  try {
    await input.db.startAgentRun(input.task, null, null);
    runStarted = true;
    const ownerEmail = await resolveOwnerEmail(input.owner);
    const { customization, llm } = await customizeAndResolve(input.config, input.task);
    await input.db.setAgentRunModel(input.task.id, llm.provider, llm.model);
    if (input.task.type === "research") {
      if (!input.githubToken) throw new Error("Research task requires a GitHub installation token for buildWorkspace");
      if (!workspaceDir) throw new Error("Research workspace path is missing");
      const built = await runWorkspaceBuilder({
        workspaceDir,
        githubToken: input.githubToken,
        buildWorkspace: customization.buildWorkspace,
      });
      agentWorkdir = built.agentWorkdir;
      netrcDir = built.netrcDir;
    } else {
      if (!input.getGithubToken) throw new Error("Coordinator requires a GitHub installation token provider");
      coordinatorLease = await coordinatorWorkspaceFor(input.config).acquire(customization.buildWorkspace, input.getGithubToken);
      agentWorkdir = coordinatorLease.agentWorkdir;
    }
    const repositoryContext = coordinatorLease
      ? `Repository root: ${agentWorkdir}\nRead the relevant source before identifying components or grouping requests. The read, ls, grep, and find tools can access the checkout; no file writes are allowed.\n\n## AGENTS.md\n${coordinatorLease.agentsMd}\n\n`
      : "";
    const prompt = `${customization.additionalSystemPrompt ?? ""}\n\n${repositoryContext}${input.prompt}`;
    traceWriter.record("prompt", { text: redactTraceText(prompt) });
    const modelRuntime = await ModelRuntime.create();
    if (llm.apiKey) await modelRuntime.setRuntimeApiKey(llm.provider, llm.apiKey);
    const model = resolveSessionModel(modelRuntime, llm);
    const gatewayTools = input.gateway
      ? narrowTools(createAgentGatewayTools(input.gateway, { taskId: input.task.id, runId: input.task.id, workspaceRoot: agentWorkdir })
        .filter((tool) => ["github_read", "linear_read", "slack_read", "web_get"].includes(tool.name)), customization.tools)
      : [];
    const allowedWorkspaceTools = input.task.type === "research"
      ? ["read", "bash", "grep", "find", "ls"]
      : ["read", "grep", "find", "ls"];
    const fileTools = narrowTools(
      createWorkspaceGuardedTools(agentWorkdir).filter((tool) => allowedWorkspaceTools.includes(tool.name)),
      customization.tools,
    );
    const customTools = [...input.tools, ...gatewayTools, ...fileTools];
    const runtime = await createPiSessionRuntime({
      cwd: agentWorkdir,
      modelRuntime,
      model,
      excludeTools: excludedBuiltinTools(customTools.map((tool) => tool.name)),
      customTools,
      ownerEmail,
    });
    const session = runtime.session;
    let limitError: Error | null = null;
    let stopPromise: Promise<void> | undefined;
    let stopError: Error | null = null;
    const pendingArgs = new Map<string, unknown>();
    const sessionStop = new AbortController();
    const abort = (reason: string) => {
      if (limitError) return;
      limitError = new Error(reason);
      sessionStop.abort(limitError);
      void session.abort().catch((err) => { limitError = new Error(`Slack agent abort failed: ${String(err)}`); });
    };
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        pendingArgs.set(event.toolCallId, event.args);
      } else if (event.type === "tool_execution_end") {
        traceWriter.record("tool_call", {
          toolCallId: event.toolCallId, toolName: event.toolName,
          argsJson: traceJson(pendingArgs.get(event.toolCallId)),
          resultText: traceJson(event.result), resultStatus: event.isError ? "error" : "ok",
        });
        pendingArgs.delete(event.toolCallId);
        if (input.stopRequested?.() && !stopPromise) {
          stopPromise = session.abort().catch((err) => { stopError = new Error(`Slack agent deferral abort failed: ${String(err)}`); });
        }
      } else if (event.type === "turn_end" && event.message.role === "assistant") {
        for (const block of event.message.content) {
          if (block.type === "text" && block.text) traceWriter.record("assistant_text", { text: redactTraceText(block.text) });
          if (block.type === "thinking" && block.thinking) traceWriter.record("thinking", { text: redactTraceText(block.thinking), redacted: block.redacted === true });
        }
      }
      if (event.type !== "turn_end") return;
      try {
        const stats = session.getSessionStats();
        const used = stats.tokens.input + stats.tokens.output + stats.tokens.cacheRead + stats.tokens.cacheWrite;
        if (used >= (customization.limits?.maxTokens ?? DEFAULT_MAX_TOKENS)) abort("Slack agent token limit reached");
      } catch (err) {
        abort(`Cannot read Slack agent token usage: ${String(err)}`);
      }
    });
    const timeout = setTimeout(() => abort("Slack agent time limit reached"), customization.limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
    try {
      // SDK sessions emit session_start to extensions only from bindExtensions; the Pi CLI calls it itself.
      // session.abort() cannot interrupt an extension handler, so a stuck one is cut off by the time or token limit.
      await untilStopped(
        session.bindExtensions({
          onError: (error) => {
            logger.error({ ...error, taskId: input.task.id }, "pi extension error");
          },
        }),
        sessionStop.signal,
        (outcome) => {
          if (outcome.status === "rejected") {
            logger.error({ error: outcome.reason, taskId: input.task.id }, "pi extension binding rejected after stop");
          } else {
            logger.warn({ taskId: input.task.id }, "pi extension binding settled after stop");
          }
        },
      );
      await session.prompt(prompt);
      await stopPromise;
      if (stopError) throw stopError;
      const stats = session.getSessionStats();
      await input.db.setAgentRunUsage(input.task.id, stats.tokens.input, stats.tokens.output);
      if (limitError) throw limitError;
      await input.validateOutcome?.();
      if (input.task.type === "coordinator" && input.output) outputJson = JSON.stringify(await input.output());
    } finally {
      clearTimeout(timeout);
      unsubscribe();
      await disposePiSessionRuntime(runtime, ({ error, settledAfterGrace }) => {
        logger.error({ error, settledAfterGrace, taskId: input.task.id }, "pi runtime dispose failed");
      });
    }
  } catch (err) {
    runError = String(err);
    throw err;
  } finally {
    try {
      await traceWriter.flush();
    } catch (err) {
      runError = String(err);
      throw err;
    } finally {
      try {
        if (runStarted) await input.db.finishAgentRun(input.task.id, runError, runError === null && input.stopRequested?.() ? "deferred" : undefined, outputJson);
      } finally {
        if (netrcDir) await rm(netrcDir, { recursive: true, force: true });
        if (coordinatorLease) await coordinatorLease.release();
        if (workspaceDir) await rm(workspaceDir, { recursive: true, force: true });
      }
    }
  }
}

// A bot sender or no sender has no owner; a failed lookup fails the run.
async function resolveOwnerEmail(owner: { slackUserId: string | null; directory: SlackUserDirectory } | undefined): Promise<string | null> {
  if (!owner?.slackUserId) return null;
  return await owner.directory.findUserEmail(owner.slackUserId);
}
