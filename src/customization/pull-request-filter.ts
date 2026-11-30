import type { PullRequestContext } from "../shared/integrations/github/types.js";
import type { PullRequestFilter } from "./types.js";

const EXCERPT_CHARS = 200;

interface CheckShape { name?: unknown; app?: { slug?: unknown } | null; conclusion?: unknown }
interface StatusShape { context?: unknown; state?: unknown; creator?: { login?: unknown } | null }

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function decide(value: unknown, hook: string): boolean {
  if (typeof value !== "boolean") throw new Error(`config.pullRequestFilter.${hook} must return a boolean`);
  return value;
}

/**
 * Drops the failed checks and PR conversation comments the filter excludes, and records what it dropped in
 * `ignoredChecks` and `ignoredComments`. Without a filter the context is returned unchanged.
 */
export async function filterPullRequestContext(
  context: PullRequestContext,
  filter: PullRequestFilter | undefined,
): Promise<PullRequestContext> {
  if (!filter) return context;
  const ignoredChecks: string[] = [];
  const failedCheckRuns = [];
  for (const failed of context.failedCheckRuns) {
    const run = (failed.checkRun ?? {}) as CheckShape;
    const check = { name: text(run.name) ?? "", source: text(run.app?.slug), conclusion: text(run.conclusion) };
    if (filter.ignoreCheck && decide(await filter.ignoreCheck(check), "ignoreCheck")) ignoredChecks.push(check.name);
    else failedCheckRuns.push(failed);
  }
  const failedStatuses = [];
  for (const failed of context.failedStatuses) {
    const status = (failed.status ?? {}) as StatusShape;
    const check = { name: text(status.context) ?? "", source: text(status.creator?.login), conclusion: text(status.state) };
    if (filter.ignoreCheck && decide(await filter.ignoreCheck(check), "ignoreCheck")) ignoredChecks.push(check.name);
    else failedStatuses.push(failed);
  }
  const ignoredComments: NonNullable<PullRequestContext["ignoredComments"]> = [];
  const issueComments = [];
  for (const comment of context.issueComments) {
    const view = { author: comment.author, body: comment.body };
    if (filter.ignoreComment && decide(await filter.ignoreComment(view), "ignoreComment")) {
      ignoredComments.push({ id: comment.id, author: comment.author, excerpt: comment.body.slice(0, EXCERPT_CHARS) });
    } else {
      issueComments.push(comment);
    }
  }
  return { ...context, failedCheckRuns, failedStatuses, issueComments, ignoredChecks, ignoredComments };
}
