import { AgentToolError, type AgentToolHandler, type AgentToolResponse } from "./types.js";

const API_ORIGIN = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface GitHubRerunTokenProvider {
  getInstallationToken(): Promise<string>;
}

export type GitHubRerunPolicy = {
  repositories: readonly string[];
  /** Workflow-run trigger events that may be re-run, such as `pull_request`. */
  events: readonly string[];
  /** The highest `run_attempt` a re-run may create; 2 allows one re-run of a run. */
  maxRunAttempts: number;
};

export type GitHubRerunOptions = {
  tokenProvider: GitHubRerunTokenProvider;
  policy: GitHubRerunPolicy;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

export const GITHUB_RERUN_TARGETS = ["run", "failed_jobs", "job"] as const;
type RerunTarget = (typeof GITHUB_RERUN_TARGETS)[number];

type RerunInput =
  | { repository: string; target: "run" | "failed_jobs"; runId: number }
  | { repository: string; target: "job"; jobId: number };

type Request = (method: "GET" | "POST", resource: string) => Promise<{ body: Buffer; contentType: string | null }>;

export function createGitHubRerunHandler(options: GitHubRerunOptions): AgentToolHandler {
  validatePolicy(options.policy);
  const fetch = options.fetch ?? globalThis.fetch;

  return async (rawArgs, context) => {
    const input = parseInput(rawArgs);
    if (!options.policy.repositories.includes(input.repository)) {
      throw githubError("rerun_repository_denied", `Repository ${input.repository} is not allowed`);
    }
    const token = await options.tokenProvider.getInstallationToken();
    const request: Request = (method, resource) =>
      githubRequest(fetch, token, method, resource, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, context.signal);

    const runId = input.target === "job" ? await jobRunId(request, input.repository, input.jobId) : input.runId;
    const run = await workflowRun(request, input.repository, runId);
    if (!options.policy.events.includes(run.event)) {
      throw githubError("rerun_event_denied", `Workflow run ${runId} was triggered by ${run.event}, which may not be re-run`);
    }
    if (run.runAttempt >= options.policy.maxRunAttempts) {
      throw githubError(
        "rerun_attempts_exhausted",
        `Workflow run ${runId} is already on attempt ${run.runAttempt}; at most ${options.policy.maxRunAttempts} attempts are allowed`,
      );
    }

    const resource = rerunResource(input);
    const { body } = await request("POST", resource);
    const data = {
      accepted: true,
      repository: input.repository,
      target: input.target,
      runId,
      ...(input.target === "job" ? { jobId: input.jobId } : {}),
      previousAttempt: run.runAttempt,
      followWith: `/repos/${input.repository}/actions/runs/${runId}`,
      ...(run.htmlUrl ? { runUrl: run.htmlUrl } : {}),
    };
    const response: AgentToolResponse = {
      source: { provider: "github", resource },
      data,
      pagination: { pages: 1, hasMore: false },
      bytes: { compressed: body.byteLength, decompressed: body.byteLength, returned: Buffer.byteLength(JSON.stringify(data)) },
      truncated: false,
    };
    return response;
  };
}

function rerunResource(input: RerunInput): string {
  switch (input.target) {
    case "run":
      return `/repos/${input.repository}/actions/runs/${input.runId}/rerun`;
    case "failed_jobs":
      return `/repos/${input.repository}/actions/runs/${input.runId}/rerun-failed-jobs`;
    case "job":
      return `/repos/${input.repository}/actions/jobs/${input.jobId}/rerun`;
  }
}

async function jobRunId(request: Request, repository: string, jobId: number): Promise<number> {
  const job = jsonObject(await request("GET", `/repos/${repository}/actions/jobs/${jobId}`));
  if (!Number.isSafeInteger(job.run_id) || (job.run_id as number) <= 0) {
    throw githubError("github_rerun_unexpected_response", `GitHub job ${jobId} has no run_id`);
  }
  return job.run_id as number;
}

async function workflowRun(request: Request, repository: string, runId: number): Promise<{ event: string; runAttempt: number; htmlUrl?: string }> {
  const run = jsonObject(await request("GET", `/repos/${repository}/actions/runs/${runId}`));
  if (typeof run.event !== "string" || !Number.isSafeInteger(run.run_attempt) || (run.run_attempt as number) < 1) {
    throw githubError("github_rerun_unexpected_response", `GitHub workflow run ${runId} has no event or run_attempt`);
  }
  const htmlUrl = typeof run.html_url === "string" && URL.canParse(run.html_url) && new URL(run.html_url).origin === "https://github.com"
    ? run.html_url
    : undefined;
  return { event: run.event, runAttempt: run.run_attempt as number, htmlUrl };
}

async function githubRequest(
  fetch: typeof globalThis.fetch,
  token: string,
  method: "GET" | "POST",
  resource: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ body: Buffer; contentType: string | null }> {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  let response: Response;
  try {
    response = await fetch(`${API_ORIGIN}${resource}`, {
      method,
      redirect: "error",
      signal: requestSignal,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (error) {
    throw githubError(
      requestSignal.aborted ? (signal?.aborted ? "cancelled" : "timeout") : "transport_error",
      requestSignal.aborted ? `GitHub ${method} ${resource} was cancelled or timed out` : `GitHub ${method} ${resource} failed`,
      undefined,
      error,
    );
  }
  const body = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type");
  if (!response.ok) {
    const message = providerMessage(body, contentType);
    throw githubError(
      errorCode(response.status, message),
      `GitHub ${method} ${resource} returned HTTP ${response.status}${message ? `: ${message}` : ""}`,
      response.status,
    );
  }
  return { body, contentType };
}

/** GitHub also answers 403 when a run cannot be re-run yet (still in progress, too old), which is not a permission problem. */
function errorCode(status: number, message: string | undefined): string {
  if (status === 401) return "github_rerun_permission_denied";
  if (status === 403) {
    return message && /not accessible by integration|permission/i.test(message) ? "github_rerun_permission_denied" : "github_rerun_rejected";
  }
  return "github_rerun_failed";
}

function jsonObject({ body, contentType }: { body: Buffer; contentType: string | null }): Record<string, unknown> {
  if (contentType?.toLowerCase().includes("json")) {
    try {
      const data: unknown = JSON.parse(body.toString("utf8"));
      if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
    } catch {
      // A malformed body is reported by the error below.
    }
  }
  throw githubError("github_rerun_unexpected_response", "GitHub returned a response that is not a JSON object");
}

function parseInput(args: Record<string, unknown>): RerunInput {
  if (typeof args.repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(args.repository)) {
    throw githubError("invalid_rerun_repository", "repository must use owner/name form");
  }
  const repository = args.repository;
  const target = args.target;
  if (!GITHUB_RERUN_TARGETS.includes(target as RerunTarget)) {
    throw githubError("invalid_rerun_target", `target must be one of ${GITHUB_RERUN_TARGETS.join(", ")}`);
  }
  if (target === "job") {
    if (args.runId !== undefined) throw githubError("invalid_rerun_target", "target job takes jobId, not runId");
    return { repository, target, jobId: positiveId(args.jobId, "jobId") };
  }
  if (args.jobId !== undefined) throw githubError("invalid_rerun_target", `target ${String(target)} takes runId, not jobId`);
  return { repository, target: target as "run" | "failed_jobs", runId: positiveId(args.runId, "runId") };
}

function positiveId(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw githubError(`invalid_rerun_${field}`, `${field} must be a positive integer`);
  return value as number;
}

function validatePolicy(policy: GitHubRerunPolicy): void {
  if (!policy || policy.repositories.length === 0 || policy.events.length === 0) {
    throw new Error("GitHub rerun policy requires non-empty repositories and events");
  }
  if (!Number.isSafeInteger(policy.maxRunAttempts) || policy.maxRunAttempts < 2) {
    throw new Error("GitHub rerun policy maxRunAttempts must be an integer of at least 2");
  }
}

function providerMessage(body: Buffer, contentType: string | null): string | undefined {
  if (!contentType?.toLowerCase().includes("json")) return undefined;
  try {
    const data = JSON.parse(body.toString("utf8")) as { message?: unknown };
    return typeof data.message === "string" ? data.message : undefined;
  } catch {
    return undefined;
  }
}

function githubError(code: string, message: string, status?: number, cause?: unknown): AgentToolError {
  return new AgentToolError({ code, message, provider: "github", status, cause });
}
