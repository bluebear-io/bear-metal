import type { PullRequestStatus } from "../shared/integrations/github/types.js";

export const DEFAULT_MAX_DURATION_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_MAX_TOKENS = 20_000_000;
export const DEFAULT_MAX_ITERATIONS = 50;
export const DEFAULT_CI_DEFERRAL_MAX_MS = 60 * 60 * 1000;
export const DEFAULT_DATABASE_URL = "sqlite:./data/bear-metal.sqlite";
export const WORKSPACE_BUILD_TIMEOUT_MS = 10 * 60 * 1000;

export type LlmProvider = "anthropic" | "openai" | "google" | "amazon-bedrock";

export type SecretGetter = () => string | Promise<string>;

type DecisionResponse = (input: { brief?: string; until?: string }) => string;

export interface SlackReviewConfig {
  context: string;
  opening(input: { issueLink: string; brief: string }): string;
  reminder(input: { issue: string }): string;
  decisions: Record<string, DecisionResponse> & { approve: DecisionResponse; revise: DecisionResponse };
  followUpDecision?: string;
}

export interface BearMetalConfig {
  linear: {
    clientId: string;
    oauthScopes?: string;
    getClientSecret: SecretGetter;
  };
  github: {
    appId: number;
    installationId: number;
    getPrivateKey: SecretGetter;
  };
  slack?: {
    notificationChannel: string;
    getBotToken: SecretGetter;
    getSigningSecret?: SecretGetter;
    authorizeUser?: (user: Readonly<SlackUser>, workspaceId: string) => boolean | Promise<boolean>;
    reviews?: SlackReviewConfig;
    reactionTrigger?: { emoji: string; linearTeamId: string; linearProjectId?: string };
  };
  agentIntegrations?: {
    github?: {
      appId: number;
      installationId: number;
      getPrivateKey: SecretGetter;
      /** Omit to keep workflow dispatch disabled while provider reads remain available. */
      dispatch?: {
        targets: {
          repository: string;
          workflow: string;
          /** `*` allows any ref. */
          refs: string[];
          /** Input name to a regular expression its whole value must match. */
          inputs?: Record<string, string>;
        }[];
      };
      /** Omit to keep re-running workflow runs and jobs disabled. */
      rerun?: {
        repositories: string[];
        /** Trigger events of the runs that may be re-run, such as `pull_request`. */
        events: string[];
        /** The highest attempt a re-run may create: 2 allows one re-run of each run. */
        maxRunAttempts: number;
      };
    };
    linear?: {
      clientId: string;
      oauthScopes?: string;
      getClientSecret: SecretGetter;
    };
    slack?: {
      getBotToken: SecretGetter;
    };
    web?: {
      /** Allow anonymous HTTP in addition to the HTTPS default. */
      allowHttp?: boolean;
    };
  };
  database?: {
    getUrl: SecretGetter;
  };
  /**
   * MCP servers Bear Metal connects to over HTTP. A role reaches one by listing `mcp.<name>` in its tool
   * ceiling; a server no role grants is never connected.
   */
  mcpServers?: Readonly<Record<string, McpServerSpec>>;
  /** Enables the `/task-api` endpoints, which run tasks without a Linear ticket. */
  taskApi?: {
    /** HMAC-SHA256 key callers sign each request's method, path and body with (see README "Task API"). */
    getSigningSecret: SecretGetter;
  };
  traceRetentionDays?: number;
  maxIterations?: number;
  /** Maximum time to wait for PR checks before sending a delayed-validation notification. */
  ciDeferralMaxMs?: number;
  /**
   * Excludes failed checks and PR conversation comments: an excluded item never triggers an iteration and is
   * left out of the agent's prompt, which lists the excluded check names. Each run's trace records what was excluded.
   */
  pullRequestFilter?: PullRequestFilter;
  llmProviders: Partial<{
    anthropic: { getApiKey: SecretGetter };
    openai: { getApiKey: SecretGetter };
    google: { getApiKey: SecretGetter };
  }>;
  customizeTask: (task: Task) => TaskCustomization | Promise<TaskCustomization>;
}

/** A failed check run (`source` is its app slug) or commit status (`source` is its creator's login). */
export interface PullRequestCheck {
  readonly name: string;
  readonly source: string | null;
  readonly conclusion: string | null;
}

/** A PR conversation comment. Review threads are not filtered. */
export interface PullRequestComment {
  readonly author: string | null;
  readonly body: string;
}

export interface PullRequestFilter {
  ignoreCheck?: (check: Readonly<PullRequestCheck>) => boolean | Promise<boolean>;
  ignoreComment?: (comment: Readonly<PullRequestComment>) => boolean | Promise<boolean>;
}

export interface SlackUser {
  readonly id: string;
  readonly teamId: string | null;
  readonly isBot: boolean;
  readonly deleted: boolean;
  readonly guest: boolean;
}

export type TaskStatusCategory = "backlog" | "unstarted" | "started" | "completed" | "canceled";
export type TaskPriority = "none" | "urgent" | "high" | "medium" | "low";

export interface Task {
  readonly id: string;
  readonly type: "coding" | "coordinator" | "research" | "api";
  readonly request?: string;
  /** The profile a task API request sent; `customizeTask` decides what it means. Set on every run of a ticket the task API delegated. */
  readonly profile?: TaskProfile;
  readonly slack?: Readonly<{ workspaceId: string; channelId: string; threadTs: string; sourceTs: string }>;
  readonly identifier?: string;
  readonly title?: string;
  readonly description?: string | null;
  readonly url?: string;
  readonly status?: Readonly<{ name: string; category: TaskStatusCategory }>;
  readonly priority?: TaskPriority;
  readonly labels?: readonly string[];
  readonly project?: Readonly<{ id: string; name: string }> | null;
  readonly assignee?: Readonly<{ id: string; name: string | null; email: string | null }> | null;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
  readonly completedAt?: string | null;
  readonly canceledAt?: string | null;
  readonly comments?: readonly TaskComment[];
  readonly attachments?: readonly TaskAttachment[];
  readonly relations?: readonly TaskRelation[];
  readonly repositories?: readonly Repository[];
  readonly run?: Readonly<{ kind: "new" | "iteration"; iteration: number }>;
  readonly pullRequests?: readonly TaskPullRequest[];
  readonly trigger?: "slack" | "linear";
}

/** A role's settings, sent with each task API request. Bear Metal only checks their shape. */
export interface TaskProfile {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  readonly toolCeiling: readonly string[];
  readonly shell: boolean;
  readonly customerData: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface TaskComment {
  readonly id: string;
  readonly body: string;
  readonly url: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly author: Readonly<{ id: string; name: string; email: string }> | null;
}

export interface TaskAttachment { readonly id: string; readonly title: string; readonly url: string }
export interface TaskRelation { readonly type: string; readonly taskIdentifier: string }
export interface Repository { readonly owner: string; readonly name: string }

export interface TaskPullRequest {
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: string;
  readonly draft: boolean;
  readonly merged: boolean;
  readonly headRef: string;
  readonly headSha: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly mergedAt: string | null;
  readonly closedAt: string | null;
  readonly mergeable: boolean | null;
  readonly failedChecks: readonly Readonly<{ name: string; status: string; conclusion: string | null; url: string | null }>[];
  readonly comments: readonly Readonly<{ id: string; body: string; author: string | null; url: string | null; createdAt: string; updatedAt: string }>[];
  readonly reviewThreads: readonly Readonly<{ id: string; resolved: boolean; path: string | null; line: number | null; comments: readonly TaskPullRequest["comments"][number][] }>[];
}

export interface TaskCustomization {
  /** `modelArn` (amazon-bedrock only) calls this ARN, which must resolve to the same model as `model`, for example a tagged inference profile. */
  /** `getApiKey` (key-based providers only) replaces `llmProviders.<provider>.getApiKey` for this task, for example to bill a caller separately. */
  llm: { provider: LlmProvider; model: string; modelArn?: string; getApiKey?: SecretGetter };
  buildWorkspace: (input: Readonly<{ workspacePath: string; signal: AbortSignal }>) => Promise<void>;
  additionalSystemPrompt?: string | null;
  limits?: { maxDurationMs?: number; maxTokens?: number };
  ticketLabels?: readonly string[];
  pullRequestLabels?: readonly string[];
  /**
   * The agent tools this task may use; omitted keeps the default set. It only narrows: a tool the
   * task type does not offer stays unavailable. The tools that end or hand back a task are always kept.
   */
  tools?: readonly AgentToolChoice[];
}

export const AGENT_TOOL_CHOICES = [
  "read", "grep", "find", "ls", "edit", "write", "bash",
  "commit_changes", "push_for_review", "update_pull_request", "attach_ticket_evidence",
  "github_read", "linear_read", "slack_read", "web_get", "github_dispatch", "github_rerun",
] as const;
/** `mcp.<server>` grants every tool of one configured MCP server. */
export type AgentToolChoice = (typeof AGENT_TOOL_CHOICES)[number] | `mcp.${string}`;

/**
 * An HTTP MCP server authenticated with an OAuth client-credentials grant. The token endpoint and
 * scopes come from the identity provider that issued the client.
 */
export interface McpServerSpec {
  url: string;
  auth: {
    tokenEndpoint: string;
    clientId: string;
    scopes: string;
    getClientSecret: SecretGetter;
  };
}

export interface ResolvedLlm {
  provider: LlmProvider;
  model: string;
  apiKey: string | null;
  modelArn: string | null;
}
