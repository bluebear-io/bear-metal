import { describe, expect, it, vi } from "vitest";
import { createGitHubRerunHandler } from "./github-rerun.js";

const policy = { repositories: ["acme/widgets"], events: ["pull_request"], maxRunAttempts: 2 };
const context = { taskId: "DEN-5238", runId: "run-1", workspaceRoot: "/tmp/workspace" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A fake GitHub API serving one job of run 7 and recording every POST. */
function github(run: { event: string; run_attempt: number }) {
  const posts: string[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "POST") {
      posts.push(path);
      return new Response(null, { status: 201 });
    }
    if (path === "/repos/acme/widgets/actions/jobs/70") return json({ id: 70, run_id: 7 });
    if (path === "/repos/acme/widgets/actions/runs/7") return json({ id: 7, html_url: "https://github.com/acme/widgets/actions/runs/7", ...run });
    return json({ message: "Not Found" }, 404);
  });
  return { fetch, posts };
}

describe("github_rerun", () => {
  it.each([
    ["run", { runId: 7 }, "/repos/acme/widgets/actions/runs/7/rerun"],
    ["failed_jobs", { runId: 7 }, "/repos/acme/widgets/actions/runs/7/rerun-failed-jobs"],
    ["job", { jobId: 70 }, "/repos/acme/widgets/actions/jobs/70/rerun"],
  ])("re-runs target %s of a pull request run and returns the run to follow", async (target, ids, endpoint) => {
    const { fetch, posts } = github({ event: "pull_request", run_attempt: 1 });
    const handler = createGitHubRerunHandler({ tokenProvider: { getInstallationToken: async () => "token" }, policy, fetch });

    const result = await handler({ repository: "acme/widgets", target, ...ids }, context);

    expect(posts).toEqual([endpoint]);
    expect(result.data).toMatchObject({
      accepted: true,
      runId: 7,
      previousAttempt: 1,
      followWith: "/repos/acme/widgets/actions/runs/7",
      runUrl: "https://github.com/acme/widgets/actions/runs/7",
    });
  });

  it("refuses a repository outside the policy before minting a write token", async () => {
    const getInstallationToken = vi.fn(async () => "token");
    const handler = createGitHubRerunHandler({ tokenProvider: { getInstallationToken }, policy, fetch: vi.fn() });

    await expect(handler({ repository: "other/repo", target: "failed_jobs", runId: 7 }, context)).rejects.toMatchObject({ code: "rerun_repository_denied" });
    expect(getInstallationToken).not.toHaveBeenCalled();
  });

  it("refuses a job whose run was triggered by an event outside the policy", async () => {
    const { fetch, posts } = github({ event: "release", run_attempt: 1 });
    const handler = createGitHubRerunHandler({ tokenProvider: { getInstallationToken: async () => "token" }, policy, fetch });

    await expect(handler({ repository: "acme/widgets", target: "job", jobId: 70 }, context)).rejects.toMatchObject({ code: "rerun_event_denied" });
    expect(posts).toEqual([]);
  });

  it("refuses a run that already reached the attempt limit", async () => {
    const { fetch, posts } = github({ event: "pull_request", run_attempt: 2 });
    const handler = createGitHubRerunHandler({ tokenProvider: { getInstallationToken: async () => "token" }, policy, fetch });

    await expect(handler({ repository: "acme/widgets", target: "failed_jobs", runId: 7 }, context)).rejects.toMatchObject({ code: "rerun_attempts_exhausted" });
    expect(posts).toEqual([]);
  });

  it.each([
    ["This workflow run is not completed", "github_rerun_rejected"],
    ["Resource not accessible by integration", "github_rerun_permission_denied"],
  ])("tells a 403 saying %s apart as %s", async (message, code) => {
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => init?.method === "POST"
      ? json({ message }, 403)
      : json({ event: "pull_request", run_attempt: 1 }));
    const handler = createGitHubRerunHandler({ tokenProvider: { getInstallationToken: async () => "token" }, policy, fetch });

    await expect(handler({ repository: "acme/widgets", target: "run", runId: 7 }, context)).rejects.toMatchObject({
      code,
      message: expect.stringContaining(message),
    });
  });
});
