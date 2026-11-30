import type {
  LinearTicketContext,
  PullRequestContext,
  PullRequestRef,
  PullRequestNotification,
  ReviewThread,
  BotIdentity,
  UploadedTicketFile,
} from "../shared/index.js";
import type { AgentToolAuditRecord } from "../agent-tools/types.js";

export type DispatchState = "new" | "iteration";

/** LLM usage stats from the pi agent session, surfaced for cost/efficacy analytics. */
export interface DispatchUsage {
  promptTokens: number;
  completionTokens: number;
  modelName: string;
  provider: string;
  /** The session's token categories; absent on results recorded before they were kept. */
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/**
 * One step of the agent's tool-call timeline. Captured from the pi session
 * transcript at run end so the dashboard can render a thought-process tree.
 */
export interface DispatchToolCall {
  /** Stable id matching the assistant `tool_use` block id when available, otherwise synthesized. */
  id: string;
  /** 0-based position within the run. */
  sequence: number;
  toolName: string;
  /** JSON-stringified tool input. */
  argsJson: string;
  /** JSON-stringified or plain-text tool result body. Null if the run aborted before a result arrived. */
  resultText: string | null;
  resultStatus: "ok" | "error" | "unknown" | null;
  /** Character length of the untruncated `resultText`. */
  outputSize: number | null;
  /** Assistant text that preceded the tool_use block in the same turn. */
  thoughtText: string | null;
  /** ms-since-epoch when this step was recorded from the transcript. */
  createdAt: number;
  agentToolAudit?: AgentToolAuditRecord;
}

export type DispatchResult = {
  status: "pending" | "done";
  prs: PullRequestRef[];
  stopReason?: "token_limit" | "time_limit";
  usage?: DispatchUsage;
  /** Ordered tool-call timeline for the run; empty when no tool calls were captured. */
  toolCalls?: DispatchToolCall[];
  /** When true, fire a Slack DM once the ticket reaches waiting_for_human (set by push_for_review). */
  notifyOnComplete?: boolean;
};

export type { PullRequestRef };

export interface WorkerGitHub {
  getInstallationToken(): Promise<string>;
  getBotIdentity(): Promise<BotIdentity>;
  getPullRequestContext(pr: PullRequestRef): Promise<PullRequestContext>;
  resolveReviewThread(threadId: string): Promise<void>;
  replyToReviewThread(pr: PullRequestRef, threadId: string, body: string, threads: ReviewThread[]): Promise<void>;
  leaveComment(pr: PullRequestRef, body: string): Promise<void>;
  getDefaultBranch(owner: string, repo: string): Promise<string>;
  createPullRequest(input: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body: string;
  }): Promise<PullRequestRef>;
  updatePullRequest(ref: PullRequestRef, update: { title?: string; body?: string }): Promise<void>;
  addLabels?(ref: PullRequestRef, labels: readonly string[]): Promise<void>;
}

export interface WorkerCommentStore {
  markCompleted(pr: PullRequestRef, commentId: string): Promise<void>;
  getCompleted(pr: PullRequestRef): Promise<Set<string>>;
}

export interface WorkerSlack {
  notifyPullRequest(notification: PullRequestNotification): Promise<void>;
}

export interface WorkerLinear {
  getTicketContext(ticketId: string): Promise<LinearTicketContext>;
  getAccessToken(): Promise<string>;
  moveTicketToInProgress(ticketId: string): Promise<void>;
  moveTicketToInReview(ticketId: string): Promise<void>;
  commentAndHandBack(ticketId: string, body: string): Promise<void>;
  attachFileToTicket(
    ticketId: string,
    file: { filename: string; contentType: string; data: Uint8Array; title: string; subtitle?: string },
  ): Promise<UploadedTicketFile>;
  getUserEmail(userId: string): Promise<string | null>;
  addLabelsByName?(ticketId: string, names: readonly string[]): Promise<string[]>;
}

export type WorkerIntegrations = {
  github: WorkerGitHub;
  linear: WorkerLinear;
  /** Optional — when unset, PR notifications are skipped. */
  slack?: WorkerSlack;
  /** Optional — when unset, completed issue comment filtering is skipped. */
  commentStore?: WorkerCommentStore;
};

export type CloneScriptResult = {
  /** Absolute path where the agent runs — populated by the workspace builder. */
  agentWorkdir: string;
  workspaceDir: string;
  stdout: string;
  stderr: string;
  /** Absolute path to a private temp dir containing .netrc with GitHub token.
   *  Caller is responsible for deleting it after the dispatch completes. */
  netrcDir: string;
};

export type WorkerInputContext = {
  state: DispatchState;
  ticketId: string;
  prs: PullRequestRef[];
  ticket: LinearTicketContext;
  pullRequests: PullRequestContext[];
  cloneScript: CloneScriptResult;
  evidenceAttachments?: import("./attachments.js").DownloadedTicketAttachment[];
  /** The task API request that delegated the ticket; only its first run gets it. */
  request?: { instruction: string; inputs?: Record<string, unknown> };
};
