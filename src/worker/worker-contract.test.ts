import { describe, expect, it } from "vitest";
import { parseGitHubRemote } from "../shared/index.js";
import { buildWorkerPrompt } from "./prompts.js";
import { validateDispatchInputs } from "./dispatch.js";
import type { WorkerInputContext } from "./types.js";

describe("worker contract", () => {
  it("rejects iteration without PR", () => {
    expect(() => validateDispatchInputs("iteration", "ABC-1", [])).toThrow(/requires at least one pull request/);
  });

  it("rejects new state with PR", () => {
    expect(() =>
      validateDispatchInputs("new", "ABC-1", [{ owner: "your-org", repo: "bear-metal", number: 1 }]),
    ).toThrow(/must not include any pull requests/);
  });

  it("accepts ssh and https remotes", () => {
    expect(parseGitHubRemote("git@github.com:your-org/bear-metal.git")).toEqual({
      owner: "your-org",
      repo: "bear-metal",
    });
    expect(parseGitHubRemote("https://github.com/your-org/handler.git")).toEqual({
      owner: "your-org",
      repo: "handler",
    });
  });

  it("builds iteration instructions with ticket-level human handback for blockers", () => {
    const context: WorkerInputContext = {
      state: "iteration",
      ticketId: "ABC-1",
      prs: [{ owner: "your-org", repo: "bear-metal", number: 7 }],
      ticket: {
        issue: {
          id: "issue-id",
          identifier: "ABC-1",
          title: "Fix thing",
          description: null,
          url: "https://linear.app/your-workspace/issue/ABC-1/fix-thing",
          branchName: "feature/abc-1-fix-thing",
          status: { name: "Todo", type: "unstarted" },
          labels: ["bear-metal"],
          teamKey: "ABC",
          assignee: { id: "creator" },
          delegate: { id: "user-1" },
          priority: 0,
        },
        comments: [],
      },
      pullRequests: [
        {
          pullRequest: { number: 7 },
          headSha: "deadbeef",
          failedCheckRuns: [],
          failedStatuses: [],
          checksInProgress: false,
          unresolvedReviewThreads: [],
          reviewThreads: [],
          issueComments: [],
          completedIssueComments: [],
          mergeable: true,
        },
      ],
      cloneScript: {
        agentWorkdir: "/tmp/workspace/agent",
        workspaceDir: "/tmp/workspace",
        stdout: "",
        stderr: "",
        netrcDir: "/tmp/netrc",
      },
    };

    const prompt = buildWorkerPrompt(context);
    expect(prompt).not.toMatch(/## Request/);
    const requested = buildWorkerPrompt({ ...context, request: { instruction: "Keep the API stable", inputs: { area: "billing" } } });
    expect(requested).toMatch(/## Request\n.*\nKeep the API stable\n\nInputs:\n```json\n\{\n  "area": "billing"\n\}/);
    expect(requested.slice(requested.indexOf("## Task Context"))).not.toMatch(/Keep the API stable/);
    expect(prompt).toMatch(/Steps for this PR iteration/);
    expect(prompt).toMatch(/agree_with_github_message/);
    expect(prompt).toMatch(/disagree_with_github_message/);
    expect(prompt).toMatch(/respond_to_comment_writer/);
    expect(prompt).toMatch(/mark_github_message_completed/);
    expect(prompt).toMatch(/openComments/);
    expect(prompt).toMatch(/Never read, write, search, or cd outside the repository root/);
    expect(prompt).toMatch(/ABC-1/);
    // The iteration registers give_up, not respond_to_ticket_reporter: the prompt must not name a tool the agent lacks.
    expect(prompt).toMatch(/`give_up`/);
    expect(prompt).not.toMatch(/respond_to_ticket_reporter/);
    expect(prompt).toMatch(/`update_pull_request`/);
    expect(buildWorkerPrompt(context, { allowedTools: ["read", "give_up", "push_for_review"] })).not.toMatch(/update_pull_request/);
    expect(prompt).not.toMatch(/ignoredChecks/);

    const filtered = buildWorkerPrompt({
      ...context,
      pullRequests: [{
        ...context.pullRequests[0]!,
        ignoredChecks: ["Approval status"],
        ignoredComments: [{ id: "IC_1", author: "vercel", excerpt: "Preview deployed" }],
      }],
    });
    const taskContext = filtered.slice(filtered.indexOf("## Task Context"));
    expect(filtered.slice(0, filtered.indexOf("## Task Context"))).toMatch(/ignoredChecks/);
    expect(taskContext).toMatch(/"ignoredChecks": \[\s*"Approval status"\s*\]/);
    expect(taskContext).not.toMatch(/Preview deployed/);
  });

  it("builds state-specific new task instructions with respond_to_ticket_reporter", () => {
    const context: WorkerInputContext = {
      state: "new",
      ticketId: "ABC-2",
      prs: [],
      ticket: {
        issue: {
          id: "issue-id",
          identifier: "ABC-2",
          title: "New thing",
          description: null,
          url: "https://linear.app/your-workspace/issue/ABC-2/new-thing",
          branchName: "feature/abc-2-new-thing",
          status: { name: "Todo", type: "unstarted" },
          labels: ["bear-metal"],
          teamKey: "ABC",
          assignee: { id: "creator" },
          delegate: { id: "user-1" },
          priority: 0,
        },
        comments: [],
      },
      pullRequests: [],
      cloneScript: {
        agentWorkdir: "/tmp/workspace/agent",
        workspaceDir: "/tmp/workspace",
        stdout: "",
        stderr: "",
        netrcDir: "/tmp/netrc",
      },
    };

    const prompt = buildWorkerPrompt(context);
    expect(prompt).toMatch(/Steps for this new task/);
    expect(prompt).toMatch(/respond_to_ticket_reporter/);
    expect(prompt).toMatch(/push_for_review/);
    expect(prompt).not.toMatch(/respond_to_comment_writer/);
    expect(prompt).not.toMatch(/agree_with_github_message/);
  });

  it("tells an agent with slack_read to answer its questions from the source Slack thread first", () => {
    const rule = "When the ticket names a source Slack thread, read it with `slack_read` before planning or asking anything.";
    expect(buildWorkerPrompt(makeContext("new", "ABC-4"), { hasAgentTools: true, hasSlackRead: true })).toContain(rule);
    expect(buildWorkerPrompt(makeContext("new", "ABC-4"), { hasAgentTools: true })).not.toContain(rule);
    const noSlack = "You cannot read Slack. If the ticket tells you to read a Slack thread, do not attempt it";
    expect(buildWorkerPrompt(makeContext("new", "ABC-4"), { hasAgentTools: true })).toContain(noSlack);
    expect(buildWorkerPrompt(makeContext("new", "ABC-4"), { hasAgentTools: true, hasSlackRead: true })).not.toContain(noSlack);
  });

  it("includes attachment paths without embedding attachment contents", () => {
    const context = makeContext("new", "ABC-3");
    context.evidenceAttachments = [
      { title: "failure.log", path: "/workspace/.linear-artifacts/001-failure.log", size: 2_000_000 },
    ];

    const prompt = buildWorkerPrompt(context);

    expect(prompt).toContain("/workspace/.linear-artifacts/001-failure.log");
    expect(prompt).toContain('"size": 2000000');
    expect(prompt).not.toContain("a".repeat(1_000));
  });
});

function makeContext(state: "new", ticketId: string): WorkerInputContext {
  return {
    state,
    ticketId,
    prs: [],
    ticket: {
      issue: {
        id: "issue-id",
        identifier: ticketId,
        title: "Large evidence task",
        description: "Inspect the attached evidence.",
        url: `https://linear.app/workspace/issue/${ticketId}`,
        branchName: `fix/${ticketId}/evidence`,
        status: { name: "Todo", type: "unstarted" },
        priority: 2,
        labels: [],
        teamKey: "ABC",
        assignee: null,
        delegate: { id: "agent" },
      },
      comments: [],
    },
    pullRequests: [],
    cloneScript: {
      agentWorkdir: "/workspace",
      workspaceDir: "/workspace",
      stdout: "",
      stderr: "",
      netrcDir: "/tmp/netrc",
    },
  };
}
