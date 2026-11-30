import { describe, expect, it } from "vitest";
import type { PullRequestContext } from "../shared/integrations/github/types.js";
import { filterPullRequestContext } from "./pull-request-filter.js";

function context(): PullRequestContext {
  const comment = (id: string, author: string, body: string) =>
    ({ id, databaseId: 1, body, author, authorId: null, isMinimized: false, createdAt: "", updatedAt: "" });
  return {
    pullRequest: {},
    headSha: "abc",
    failedCheckRuns: [
      { checkRun: { name: "Approval status", app: { slug: "gatekeeper" }, conclusion: "failure" }, annotations: [] },
      { checkRun: { name: "Approval status", app: { slug: "other-app" }, conclusion: "failure" }, annotations: [] },
      { checkRun: { name: "unit-tests", app: { slug: "github-actions" }, conclusion: "failure" }, annotations: [] },
    ],
    failedStatuses: [{ status: { context: "deploy/preview", state: "failure", creator: { login: "deployer" } } }],
    checksInProgress: false,
    unresolvedReviewThreads: [],
    reviewThreads: [],
    issueComments: [comment("IC_1", "deploy-bot", "Preview deployed"), comment("IC_2", "reviewer", "Rename this")],
    completedIssueComments: [],
    mergeable: true,
  };
}

describe("filterPullRequestContext", () => {
  it("drops only the checks, statuses and comments the filter excludes and records them", async () => {
    const filtered = await filterPullRequestContext(context(), {
      ignoreCheck: (check) =>
        (check.name === "Approval status" && check.source === "gatekeeper") || (check.name === "deploy/preview" && check.source === "deployer"),
      ignoreComment: async (comment) => comment.author === "deploy-bot" && comment.body.startsWith("Preview"),
    });

    expect(filtered.failedCheckRuns.map(({ checkRun }) => (checkRun as { app: { slug: string } }).app.slug)).toEqual(["other-app", "github-actions"]);
    expect(filtered.failedStatuses).toEqual([]);
    expect(filtered.issueComments.map((c) => c.id)).toEqual(["IC_2"]);
    expect(filtered.ignoredChecks).toEqual(["Approval status", "deploy/preview"]);
    expect(filtered.ignoredComments).toEqual([{ id: "IC_1", author: "deploy-bot", excerpt: "Preview deployed" }]);
  });

  it("returns the context unchanged without a filter", async () => {
    const original = context();
    expect(await filterPullRequestContext(original, undefined)).toBe(original);
  });

  it("rejects a hook that does not return a boolean", async () => {
    await expect(filterPullRequestContext(context(), { ignoreComment: () => "yes" as unknown as boolean }))
      .rejects.toThrow("config.pullRequestFilter.ignoreComment must return a boolean");
  });
});
