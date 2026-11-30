import { afterEach, describe, expect, it } from "vitest";

import {
  createLogger,
  type JsonValue,
  type PullRequest,
  type PullRequestRef,
  type PullRequestStatus,
  type RunTrigger,
  type Ticket,
  type TicketContext,
  type WorkOutcome,
} from "../shared/index.js";

import { SqlDbClient, type DbClient, type DispatchTaskInput } from "../db/client.js";
import { Scheduler, type GitHubSource, type LinearSource, type TicketHandler } from "./scheduler.js";
import { makeTicket } from "./test-helpers.js";
import type { PullRequestFilter } from "../customization/types.js";
import type { IssueComment } from "../shared/integrations/github/types.js";
import { LinearIssueNotFoundError } from "../shared/integrations/linear/client.js";
import type { SlackIntegration } from "../shared/index.js";

const logger = createLogger({ level: "silent", name: "test" });
const dbs: DbClient[] = [];

function openPr(number = 7, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    owner: "acme",
    repo: "widgets",
    number,
    title: "PR",
    headRef: "feature/a",
    headSha: `sha-${number}`,
    state: "open",
    draft: false,
    merged: false,
    url: `https://github.com/acme/widgets/pull/${number}`,
    ...overrides,
  };
}

function issueComment(id: string, author: string, body: string): IssueComment {
  return { id, databaseId: 1, body, author, authorId: null, isMinimized: false, createdAt: "2026-11-26T00:00:00Z", updatedAt: "2026-11-26T00:00:00Z" };
}

function prRef(number = 7): PullRequestRef {
  return { owner: "acme", repo: "widgets", number };
}

function status(
  pr: PullRequest,
  testsFailed = false,
  hasActionableUnresolvedComments = false,
  humanTookOver = false,
  hasMergeConflicts = false,
  hasActionableIssueComments = false,
  checksInProgress = false,
): PullRequestStatus {
  return {
    pr,
    testsFailed,
    checksInProgress,
    hasActionableUnresolvedComments,
    hasActionableIssueComments,
    hasMergeConflicts,
    humanTookOver,
    context: {
      pullRequest: { head: { sha: "deadbeef" } } as unknown as JsonValue,
      headSha: "deadbeef",
      failedCheckRuns: [],
      failedStatuses: [],
      checksInProgress,
      unresolvedReviewThreads: [],
      reviewThreads: [],
      issueComments: [],
      completedIssueComments: [],
      mergeable: hasMergeConflicts ? false : true,
    },
  };
}

async function makeDb(): Promise<DbClient> {
  const db = new SqlDbClient("sqlite::memory:", 50);
  await db.initSchema();
  dbs.push(db);
  return db;
}

async function seedCompletedTask(
  db: DbClient,
  input: Pick<DispatchTaskInput, "state" | "ticketId" | "prs">,
  result: { status: "pending" | "done"; prs: PullRequestRef[] },
): Promise<void> {
  const task = await db.enqueue({ ...input, trigger: "new", ticketIssueId: input.ticketId.toLowerCase() });
  const acquired = await db.acquireNext("worker-1");
  expect(acquired?.id).toBe(task.id);
  await db.complete(task.id, result);
}

afterEach(async () => {
  await Promise.all(dbs.splice(0).map((db) => db.close()));
});

class FakeLinear implements LinearSource {
  handBackCalls: string[] = [];
  getTicketCalls: string[] = [];
  constructor(
    private readonly todo: Ticket[],
    /** Override what getTicket returns per id or identifier. */
    private readonly refreshed: Record<string, Ticket> = {},
  ) {}
  async getAgentId(): Promise<string> {
    return "user-1";
  }
  async findDelegatedTickets(_agentId: string): Promise<Ticket[]> {
    return this.todo;
  }
  /** getTicket rejects with this error for the given id. */
  readonly getTicketErrors = new Map<string, Error>();
  async getTicket(id: string): Promise<Ticket> {
    this.getTicketCalls.push(id);
    const error = this.getTicketErrors.get(id);
    if (error) throw error;
    return (
      this.refreshed[id] ??
      this.refreshed[id.toLowerCase()] ??
      this.refreshed[id.toUpperCase()] ??
      this.todo.find((ticket) => ticket.id === id || ticket.identifier === id) ??
      makeTicket(id.toLowerCase())
    );
  }
  async handBack(ticketId: string): Promise<void> {
    this.handBackCalls.push(ticketId);
  }
  commentAndHandBackCalls: Array<{ ticketId: string; body: string }> = [];
  async commentAndHandBack(ticketId: string, body: string): Promise<void> {
    this.commentAndHandBackCalls.push({ ticketId, body });
  }
  async getUserEmail(_userId: string): Promise<string | null> {
    return null;
  }
  async getTicketAssignees(_ticketIds: string[]): Promise<Map<string, string | null>> {
    return new Map();
  }
  async getPullRequestRefs(_ticketId: string): Promise<{ owner: string; repo: string; number: number }[]> {
    return [];
  }
}

class FakeGitHub implements GitHubSource {
  statusCalls: number[] = [];
  prCommentCalls: Array<{ ref: PullRequestRef; body: string }> = [];
  constructor(
    private readonly opts: {
      status?: PullRequestStatus;
      statusByNumber?: Record<number, PullRequestStatus>;
    } = {},
  ) {}
  async getPullRequestStatus(ref: PullRequestRef): Promise<PullRequestStatus> {
    this.statusCalls.push(ref.number);
    const perPr = this.opts.statusByNumber?.[ref.number];
    if (perPr) return perPr;
    return this.opts.status ?? status(openPr(ref.number));
  }
  async leaveComment(ref: PullRequestRef, body: string): Promise<void> {
    this.prCommentCalls.push({ ref, body });
  }
  existingMarkers: Set<string> = new Set();
  hasMarkerCalls: Array<{ ref: PullRequestRef; marker: string }> = [];
  async hasIssueCommentWithMarker(ref: PullRequestRef, marker: string): Promise<boolean> {
    this.hasMarkerCalls.push({ ref, marker });
    return this.existingMarkers.has(`${ref.number}:${marker}`);
  }
}

class RecordingHandler implements TicketHandler {
  handled: TicketContext[] = [];
  triggers: RunTrigger[] = [];
  constructor(private readonly db: DbClient) {}
  async handle(ctx: TicketContext, trigger: RunTrigger): Promise<WorkOutcome> {
    this.handled.push(ctx);
    this.triggers.push(trigger);
    const task = await this.db.enqueue({
      state: ctx.prs.length === 0 ? "new" : "iteration",
      ticketId: ctx.ticket.identifier,
      prs: ctx.prs.map((pr) => ({ owner: pr.owner, repo: pr.repo, number: pr.number })),
      trigger,
      ticketIssueId: ctx.ticket.id,
    });
    return { status: "pending", taskId: task.id };
  }
}

function buildScheduler(deps: {
  linear: LinearSource;
  github: GitHubSource;
  db: DbClient;
  handler: TicketHandler;
  concurrency: number;
  taskStaleAfterMs?: number;
  taskMaxReclaims?: number;
  maxIterations?: number;
  slack?: SlackIntegration;
  ciDeferralMaxMs?: number;
  shouldRetryCi?: (status: Readonly<PullRequestStatus>) => boolean | Promise<boolean>;
  pullRequestFilter?: PullRequestFilter;
}): Scheduler {
  return new Scheduler({
    logger,
    linear: deps.linear,
    github: deps.github,
    db: deps.db,
    handler: deps.handler,
    concurrency: deps.concurrency,
    pollIntervalMs: 60_000,
    taskStaleAfterMs: deps.taskStaleAfterMs ?? 60_000,
    taskMaxReclaims: deps.taskMaxReclaims ?? 3,
    maxIterations: deps.maxIterations ?? 50,
    slack: deps.slack,
    ciDeferralMaxMs: deps.ciDeferralMaxMs,
    shouldRetryCi: deps.shouldRetryCi,
    pullRequestFilter: deps.pullRequestFilter,
  });
}

type MaxIterationsSpy = Parameters<SlackIntegration["notifyMaxIterationsReached"]>[0];

class FakeSlack {
  needsInputCalls: Array<Parameters<SlackIntegration["notifyNeedsInput"]>[0]> = [];
  pullRequestCalls: Array<Parameters<SlackIntegration["notifyPullRequest"]>[0]> = [];
  maxIterationsCalls: Array<MaxIterationsSpy> = [];
  pullRequestError: Error | null = null;
  pullRequestErrorForKind: Set<"opened" | "updated" | "validation_delayed"> = new Set();
  maxIterationsError: Error | null = null;
  async notifyPullRequest(n: Parameters<SlackIntegration["notifyPullRequest"]>[0]): Promise<void> {
    this.pullRequestCalls.push(n);
    if (this.pullRequestErrorForKind.has(n.kind)) {
      throw new Error(`slack chat.postMessage failed for kind ${n.kind}`);
    }
    if (this.pullRequestError) throw this.pullRequestError;
  }
  async notifyNeedsInput(n: Parameters<SlackIntegration["notifyNeedsInput"]>[0]): Promise<void> {
    this.needsInputCalls.push(n);
  }
  async notifyMaxIterationsReached(n: MaxIterationsSpy): Promise<void> {
    this.maxIterationsCalls.push(n);
    if (this.maxIterationsError) throw this.maxIterationsError;
  }
  asIntegration(): SlackIntegration {
    return this as unknown as SlackIntegration;
  }
}

describe("Scheduler.tick stale-task recovery", () => {
  it("finalizes a stale abandoned run and records its crash", async () => {
    const db = await makeDb();
    const ticket = makeTicket("a");
    const task = await db.enqueue({ state: "new", ticketId: ticket.identifier, prs: [], trigger: "new", ticketIssueId: ticket.id });
    await db.acquireNext("dead-worker");
    await db.upsertRunStarted(task.id, "dead-worker", new Date().toISOString());
    await new Promise((resolve) => setTimeout(resolve, 5));
    const scheduler = buildScheduler({
      db, linear: new FakeLinear([], { [ticket.id]: ticket }), github: new FakeGitHub(), handler: new RecordingHandler(db),
      concurrency: 1, taskStaleAfterMs: 1, taskMaxReclaims: 1,
    });
    await scheduler.tick();
    await scheduler.stop();
    await new Promise((resolve) => setImmediate(resolve));
    const detail = await db.getAgentRunDetail(task.id);
    expect(detail?.run.status).toBe("crashed");
    expect(detail?.run.endedAt).not.toBeNull();
    expect(detail?.run.error).toContain("dead-worker heartbeat stale");
    expect((await db.getTicketDetail(ticket.id))?.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: task.id, workerId: "dead-worker", source: "manager", type: "worker_crashed" }),
    ]));
    expect(await db.countTracked()).toBe(0);
  });

  it("reclaims an acquired task whose worker stopped heartbeating so the slot doesn't stay stuck", async () => {
    const db = await makeDb();
    // Simulate a worker that crashed mid-run: row has worker_id IS NOT NULL, result_status IS NULL,
    // and worker_heartbeat_at older than the stale threshold.
    const ticket = makeTicket("a");
    await db.enqueue({ state: "new", ticketId: ticket.identifier, prs: [], trigger: "new", ticketIssueId: ticket.id });
    await db.acquireNext("dead-worker");
    // Before recovery the row is unrecoverable through acquireNext().
    expect(await db.acquireNext("other-worker")).toBeNull();

    await new Promise((r) => setTimeout(r, 5));

    const linear = new FakeLinear([], { [ticket.id]: ticket });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear,
      github: new FakeGitHub(),
      db,
      handler,
      concurrency: 1,
      taskStaleAfterMs: 1,
      taskMaxReclaims: 3,
    });

    await scheduler.tick();
    await scheduler.stop();

    // After tick, the stuck row is released and re-acquirable by a live worker.
    const reAcquired = await db.acquireNext("live-worker");
    expect(reAcquired?.workerId).toBe("live-worker");
    expect(reAcquired?.reclaimCount).toBe(1);
  });
});

describe("Scheduler.tick", () => {
  it("admits at most `concurrency` tickets and dispatches new ones into SQL tasks", async () => {
    const db = await makeDb();
    const linear = new FakeLinear([makeTicket("a"), makeTicket("b"), makeTicket("c")]);
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler, concurrency: 2 });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(2);
    expect(handler.handled).toHaveLength(2);
  });

  it("refuses an unassigned delegated ticket once: comments, undelegates and never dispatches it", async () => {
    const db = await makeDb();
    const delegated = [makeTicket("unassigned", { assignee: null }), makeTicket("assigned")];
    const linear = new FakeLinear(delegated);
    const recordRefusal = linear.commentAndHandBack.bind(linear);
    linear.commentAndHandBack = async (ticketId, body) => {
      await recordRefusal(ticketId, body);
      delegated.splice(delegated.findIndex((ticket) => ticket.id === ticketId), 1);
    };
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler, concurrency: 2 });

    await scheduler.tick();
    await scheduler.tick();
    await scheduler.stop();

    expect(linear.commentAndHandBackCalls).toEqual([
      { ticketId: "unassigned", body: expect.stringContaining("Bear Metal needs an assignee on this ticket") },
    ]);
    expect(handler.handled.map((ctx) => ctx.ticket.id)).toEqual(["assigned"]);
    expect(await db.countTracked()).toBe(1);
  });

  it("fails a task API coding task at once when its ticket is refused before any run", async () => {
    const db = await makeDb();
    const { task } = await db.createApiTask({
      idempotencyKey: "refused", profile: { id: "developer", name: "Developer", instructions: "Do it.", toolCeiling: [], shell: false, customerData: false },
      owner: "owner@example.com", ticketId: "DEN-1", instruction: "Do it", deadline: new Date(Date.now() + 60_000).toISOString(), maxTokens: 1_000,
    }, "unassigned");
    await db.startTicketApiTask(task.id);
    const linear = new FakeLinear([makeTicket("unassigned", { assignee: null })]);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler: new RecordingHandler(db), concurrency: 2 });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.getApiTask(task.id)).toMatchObject({ status: "failed", error: expect.stringContaining("Bear Metal needs an assignee on this ticket") });
    expect(await db.getTicketApiTask("unassigned")).toBeNull();
  });

  it("refuses a delegated ticket whose assignee has no readable email", async () => {
    const db = await makeDb();
    const delegated = [makeTicket("noemail", { assignee: { id: "u-2" } }), makeTicket("assigned")];
    const linear = new FakeLinear(delegated);
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler, concurrency: 2 });

    await scheduler.tick();
    await scheduler.stop();

    expect(linear.commentAndHandBackCalls).toEqual([
      { ticketId: "noemail", body: expect.stringContaining("could not read the assignee's email") },
    ]);
    expect(handler.handled.map((ctx) => ctx.ticket.id)).toEqual(["assigned"]);
  });

  it("fails a task API coding task at once when its tracked ticket loses its owner", async () => {
    const db = await makeDb();
    const { task } = await db.createApiTask({
      idempotencyKey: "tracked", profile: { id: "developer", name: "Developer", instructions: "Do it.", toolCeiling: [], shell: false, customerData: false },
      owner: "owner@example.com", ticketId: "A", instruction: "Do it", deadline: new Date(Date.now() + 60_000).toISOString(), maxTokens: 1_000,
    }, "a");
    await db.startTicketApiTask(task.id);
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const unassigned = makeTicket("a", { assignee: null });
    const linear = new FakeLinear([unassigned], { A: unassigned });
    const scheduler = buildScheduler({ linear, github: new FakeGitHub({ status: status(openPr(), true, false) }), db, handler: new RecordingHandler(db), concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.getApiTask(task.id)).toMatchObject({ status: "failed", error: expect.stringContaining("Bear Metal needs an assignee on this ticket") });
  });

  it("refuses a tracked ticket that lost its assignee before re-dispatching it; admission retries a failed hand-back", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const unassigned = makeTicket("a", { assignee: null });
    const linear = new FakeLinear([unassigned], { A: unassigned });
    const recordRefusal = linear.commentAndHandBack.bind(linear);
    let failNext = true;
    linear.commentAndHandBack = async (ticketId, body) => {
      if (failNext) {
        failNext = false;
        throw new Error("linear down");
      }
      await recordRefusal(ticketId, body);
    };
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear,
      github: new FakeGitHub({ status: status(openPr(), true, false) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(failNext).toBe(false);
    expect(linear.commentAndHandBackCalls).toEqual([
      { ticketId: "a", body: expect.stringContaining("Bear Metal needs an assignee on this ticket") },
    ]);
    expect(handler.handled).toEqual([]);
    expect(await db.countTracked()).toBe(0);
    expect((await db.readTicketStatus("a"))?.status).toBe("waiting_for_human");
  });

  it("admits higher-priority tickets first when concurrency is limited", async () => {
    const db = await makeDb();
    // Linear may return tickets in any order; prove the scheduler reorders by priority
    // before applying the concurrency cap. Urgent (1) and High (2) must win the two slots
    // over Low (4) and No Priority (0).
    const linear = new FakeLinear([
      makeTicket("low", { priority: 4 }),
      makeTicket("none", { priority: 0 }),
      makeTicket("urgent", { priority: 1 }),
      makeTicket("high", { priority: 2 }),
    ]);
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler, concurrency: 2 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled.map((c) => c.ticket.id)).toEqual(["urgent", "high"]);
    expect(await db.countTracked()).toBe(2);
  });

  it("uses the worker-returned PR as the only known PR source for later iterations", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub({ status: status(openPr(7), true, false) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(handler.handled[0]?.prs).toEqual([prRef(7)]);
    const [slot] = await db.listTracked();
    expect(slot?.latestTask.input).toEqual({
      state: "iteration",
      ticketId: "A",
      prs: [prRef(7)],
      trigger: "ci_failure",
      ticketIssueId: "a",
    });
  });

  it("re-dispatches a PR with merge conflicts using the merge_conflict trigger", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      // testsFailed=false, hasActionableUnresolvedComments=false, humanTookOver=false,
      // hasMergeConflicts=true — conflicts alone must trigger a re-dispatch with the new trigger.
      github: new FakeGitHub({ status: status(openPr(7), false, false, false, true) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(handler.triggers).toEqual(["merge_conflict"]);
  });

  it("admits nothing new when SQL slots are full", async () => {
    const db = await makeDb();
    const linear = new FakeLinear([makeTicket("a"), makeTicket("b"), makeTicket("c")]);
    const scheduler = buildScheduler({
      linear,
      github: new FakeGitHub(),
      db,
      handler: new RecordingHandler(db),
      concurrency: 2,
    });

    await scheduler.tick();
    await scheduler.stop();
    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(2);
  });

  it("does not query GitHub for no-PR tickets after admission", async () => {
    const db = await makeDb();
    const linear = new FakeLinear([makeTicket("a")], { A: makeTicket("a") });
    const github = new FakeGitHub();
    const scheduler = buildScheduler({ linear, github, db, handler: new RecordingHandler(db), concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();
    await scheduler.tick();
    await scheduler.stop();

    expect(github.statusCalls).toHaveLength(0);
  });

  it("releases a ticket when its known PR is merged and hands it back to the assignee", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const github = new FakeGitHub({ status: status(openPr(7, { merged: true, state: "closed" })) });
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const scheduler = buildScheduler({
      linear,
      github,
      db,
      handler: new RecordingHandler(db),
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(0);
    expect(linear.handBackCalls).toEqual(["a"]);
  });

  it("releases a ticket when its known PR is closed unmerged without handing it back", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const github = new FakeGitHub({ status: status(openPr(7, { state: "closed" })) });
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const scheduler = buildScheduler({
      linear,
      github,
      db,
      handler: new RecordingHandler(db),
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(0);
    expect(linear.handBackCalls).toEqual([]);
  });

  it("hands back a ticket when a human pushed a commit after bear-metal on an open PR", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({
      // testsFailed=true and hasActionableUnresolvedComments=true would normally re-dispatch —
      // humanTookOver must short-circuit that and release the slot instead.
      status: status(openPr(7), true, true, true),
    });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(await db.countTracked()).toBe(0);
    expect(linear.handBackCalls).toEqual([]);
    expect(linear.commentAndHandBackCalls).toHaveLength(1);
    expect(linear.commentAndHandBackCalls[0]?.ticketId).toBe("a");
    expect(linear.commentAndHandBackCalls[0]?.body).toMatch(/human takeover/i);
    expect(github.prCommentCalls).toHaveLength(1);
    expect(github.prCommentCalls[0]?.ref).toEqual(prRef(7));
    expect(github.prCommentCalls[0]?.body).toContain("bear-metal:human-takeover");
  });

  it("skips re-posting the human-takeover comment when the marker is already on the PR", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7), false, false, true) });
    github.existingMarkers.add("7:<!-- bear-metal:human-takeover -->");
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(github.prCommentCalls).toHaveLength(0);
    // Linear handoff still runs so the ticket gets released even if the PR comment was already posted on a prior attempt.
    expect(linear.commentAndHandBackCalls).toHaveLength(1);
    expect(await db.countTracked()).toBe(0);
  });

  it("re-dispatches an iteration whose known PR has failed tests", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub({ status: status(openPr(), true, false) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(1);
    expect(handler.handled.at(-1)?.ticket.id).toBe("a");
    expect(handler.handled.at(-1)?.prs[0]?.number).toBe(7);
  });

  it("does not iterate on failed checks and PR comments the pull-request filter excludes, but still does on the rest", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const prStatus = status(openPr(7), true, false, false, false, true);
    prStatus.context.failedCheckRuns.push({ checkRun: { name: "Approval status", app: { slug: "gatekeeper" } }, annotations: [] });
    prStatus.context.issueComments.push(issueComment("IC_bot", "deploy-bot", "Preview deployed"));
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }), github: new FakeGitHub({ status: prStatus }), db, handler, concurrency: 1,
      pullRequestFilter: {
        ignoreCheck: (check) => check.name === "Approval status" && check.source === "gatekeeper",
        ignoreComment: (comment) => comment.author === "deploy-bot",
      },
    });

    await scheduler.tick();
    expect(handler.handled).toHaveLength(0);

    prStatus.context.issueComments.push(issueComment("IC_human", "reviewer", "Please rename this"));
    await scheduler.tick();
    await scheduler.stop();
    expect(handler.triggers).toEqual(["delegated_back"]);
  });

  it("lets a CI policy ignore a non-actionable check without suppressing other failures", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const ciStatus = status(openPr(7), true);
    ciStatus.context.failedCheckRuns.push({ checkRun: { name: "manual-gate" }, annotations: [] });
    const github = new FakeGitHub({ status: ciStatus });
    const handler = new RecordingHandler(db);
    const seen: string[] = [];
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }), github, db, handler, concurrency: 1,
      shouldRetryCi: async (result) => {
        seen.push(result.pr.url);
        return result.context.failedStatuses.length > 0 || result.context.failedCheckRuns.some(({ checkRun }) => (checkRun as { name: string }).name !== "manual-gate");
      },
    });

    await scheduler.tick();
    expect(handler.handled).toHaveLength(0);
    expect(seen).toEqual([ciStatus.pr.url]);

    ciStatus.context.failedCheckRuns.push({ checkRun: { name: "unit-tests" }, annotations: [] });
    await scheduler.tick();
    await scheduler.stop();
    expect(handler.triggers).toEqual(["ci_failure"]);
  });

  it("re-dispatches an iteration with actionable unresolved review comments", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub({ status: status(openPr(), false, true) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
  });

  it("does not re-dispatch an iteration whose unresolved threads are all from bear-metal (waiting on human)", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      // hasActionableUnresolvedComments: false — latest comment is from bear-metal, waiting on human
      github: new FakeGitHub({ status: status(openPr(), false, false) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
  });

  it("notifies once and stops retrying failed CI after an iteration hands back to the human", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "iteration", ticketId: "A", prs: [prRef(7)] }, { status: "pending", prs: [prRef(7)] });
    const reassigned = makeTicket("a", { delegate: null });
    const github = new FakeGitHub({ status: status(openPr(7), true, false) });
    const handler = new RecordingHandler(db);
    const slack = new FakeSlack();
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: reassigned }),
      github,
      db,
      handler,
      concurrency: 1,
      slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(await db.countTracked()).toBe(0);
    expect(github.statusCalls).toHaveLength(0);
    expect(slack.needsInputCalls).toHaveLength(1);
  });

  it("keys on delegate, not assignee: releases a pending ticket assigned to the agent but delegated elsewhere", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "pending", prs: [] });
    const refreshed = makeTicket("a", { assignee: { id: "user-1" }, delegate: { id: "someone-else" } });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: refreshed }),
      github: new FakeGitHub(),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(await db.countTracked()).toBe(0);
  });

  it("does not re-dispatch a no-PR active ticket on refresh", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "pending", prs: [] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub(),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    const [slot] = await db.listTracked();
    expect(handler.handled).toHaveLength(0);
    expect(await db.countTracked()).toBe(1);
    expect(slot?.slotStatus).toBe("active");
  });

  it("does not re-dispatch a clean, open, unmerged iteration", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub({ status: status(openPr(), false, false) }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(1);
    expect(handler.handled).toHaveLength(0);
  });

  it("releases terminal Linear tickets even when no PR is known", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "pending", prs: [] });
    const terminal = makeTicket("a", { status: { name: "Done", type: "completed" } });
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: terminal }),
      github: new FakeGitHub(),
      db,
      handler: new RecordingHandler(db),
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(0);
  });

  it("releases a tracked ticket whose Linear issue no longer exists and marks it failed", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await seedCompletedTask(db, { state: "new", ticketId: "B", prs: [] }, { status: "done", prs: [prRef(8)] });
    const linear = new FakeLinear([], { B: makeTicket("b") });
    linear.getTicketErrors.set("a", new LinearIssueNotFoundError("a"));
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear,
      github: new FakeGitHub({ status: status(openPr(8), true, false) }),
      db,
      handler,
      concurrency: 2,
    });

    await scheduler.tick();
    await scheduler.tick();
    await scheduler.stop();

    expect(linear.getTicketCalls.filter((id) => id === "a")).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toMatchObject({ status: "failed" });
    expect(await db.countTracked()).toBe(1);
    expect(handler.handled.map((ctx) => ctx.ticket.identifier)).toEqual(["B"]);
  });

  it("keeps a tracked ticket when reading it from Linear fails for another reason", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    const linear = new FakeLinear([]);
    linear.getTicketErrors.set("a", new Error("Linear rate limit exceeded"));
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler: new RecordingHandler(db), concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(1);
    expect(linear.getTicketCalls).toContain("a");
    expect((await db.readTicketStatus("a"))?.status).not.toBe("failed");
  });

  it("hands back and releases tickets that have reached the iteration limit", async () => {
    const db = await makeDb();
    for (let i = 0; i < 20; i++) {
      await seedCompletedTask(
        db,
        { state: "new", ticketId: "A", prs: [] },
        { status: "done", prs: [prRef(7)] },
      );
    }
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7), true, false) });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1, maxIterations: 20 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(linear.commentAndHandBackCalls).toHaveLength(1);
    expect(linear.commentAndHandBackCalls[0]?.ticketId).toBe("a");
    expect(linear.commentAndHandBackCalls[0]?.body).toContain("maximum iteration limit of 20");
    expect(await db.readTicketStatus("a")).toEqual({ status: "failed", notify: 0 });
    expect(await db.countTracked()).toBe(0);
  });

  it("dispatches normally for tickets below the iteration limit", async () => {
    const db = await makeDb();
    for (let i = 0; i < 5; i++) {
      await seedCompletedTask(
        db,
        { state: "new", ticketId: "A", prs: [] },
        { status: "done", prs: [prRef(7)] },
      );
    }
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7), true, false) });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(linear.commentAndHandBackCalls).toEqual([]);
  });

  it("logs and skips a completed done task with no PR while continuing other tracked slots", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [] });
    await seedCompletedTask(db, { state: "new", ticketId: "B", prs: [] }, { status: "done", prs: [prRef(7)] });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a"), B: makeTicket("b") }),
      github: new FakeGitHub({ status: status(openPr(7), true, false) }),
      db,
      handler,
      concurrency: 2,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled.map((ctx) => ctx.ticket.identifier)).toEqual(["B"]);
    expect(await db.countTracked()).toBe(2);
  });

  it("re-dispatches a ticket with multiple known PRs when any has failing tests", async () => {
    const db = await makeDb();
    await seedCompletedTask(
      db,
      { state: "new", ticketId: "A", prs: [] },
      { status: "done", prs: [prRef(7), prRef(8)] },
    );
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }),
      github: new FakeGitHub({
        statusByNumber: {
          7: status(openPr(7), true, false),
          8: status(openPr(8), false, false),
        },
      }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(handler.handled[0]?.prs).toEqual([prRef(7), prRef(8)]);
    expect(await db.countTracked()).toBe(1);
  });

  it("releases a ticket with multiple known PRs only when all are merged or closed", async () => {
    const db = await makeDb();
    await seedCompletedTask(
      db,
      { state: "new", ticketId: "A", prs: [] },
      { status: "done", prs: [prRef(7), prRef(8)] },
    );
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear,
      github: new FakeGitHub({
        statusByNumber: {
          7: status(openPr(7, { merged: true, state: "closed" })),
          // PR 8 still open — ticket must NOT be released yet.
          8: status(openPr(8)),
        },
      }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.countTracked()).toBe(1);
    expect(linear.handBackCalls).toEqual([]);

    // Now both PRs are merged — ticket should be released and handed back.
    const scheduler2 = buildScheduler({
      linear,
      github: new FakeGitHub({
        statusByNumber: {
          7: status(openPr(7, { merged: true, state: "closed" })),
          8: status(openPr(8, { merged: true, state: "closed" })),
        },
      }),
      db,
      handler,
      concurrency: 1,
    });

    await scheduler2.tick();
    await scheduler2.stop();

    expect(await db.countTracked()).toBe(0);
    expect(linear.handBackCalls).toEqual(["a"]);
  });
});

describe("Scheduler.tick waiting_for_human admission", () => {
  async function seedStaleWaitingForHuman(
    db: DbClient,
    ticketId: string,
    prs: PullRequestRef[],
  ): Promise<void> {
    await seedCompletedTask(db, { state: "new", ticketId, prs: [] }, { status: "done", prs });
    const issueId = ticketId.toLowerCase();
    await db.setTicketStatus(issueId, "waiting_for_human");
    await db.setSlotStatus(issueId, "released");
  }

  it("re-admits and dispatches a waiting_for_human ticket when re-delegated to bear-metal", async () => {
    const db = await makeDb();
    await seedStaleWaitingForHuman(db, "A", []);
    const reDelegated = makeTicket("a");
    const linear = new FakeLinear([reDelegated], { a: reDelegated });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github: new FakeGitHub(), db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(await db.countTracked()).toBe(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "in_progress", notify: 0 });
  });

  it("does not re-admit a waiting_for_human ticket that is not re-delegated", async () => {
    const db = await makeDb();
    await seedStaleWaitingForHuman(db, "A", [prRef(7)]);
    const ticket = makeTicket("a");
    const linear = new FakeLinear([], { a: ticket });
    const github = new FakeGitHub({ status: status(openPr(7, { merged: true, state: "closed" })) });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(linear.getTicketCalls).toEqual([]);
    expect(github.statusCalls).toEqual([]);
    expect(await db.countTracked()).toBe(0);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });

  it("re-admits a delegated waiting_for_human ticket even when an open PR exists", async () => {
    const db = await makeDb();
    await seedStaleWaitingForHuman(db, "A", [prRef(7)]);
    const stillDelegated = makeTicket("a");
    const linear = new FakeLinear([stillDelegated], { a: stillDelegated });
    const github = new FakeGitHub({ status: status(openPr(7)) });
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1 });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(1);
    expect(await db.countTracked()).toBe(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "in_progress", notify: 0 });
  });
});

describe("Scheduler.tick CI-in-progress deferral", () => {
  async function seedValidatingSlot(db: DbClient, ticketId: string, pr: PullRequestRef): Promise<void> {
    await seedCompletedTask(db, { state: "new", ticketId, prs: [] }, { status: "done", prs: [pr] });
    // Simulate the worker having transitioned the ticket to `validating` with a pending notify.
    await db.setTicketStatus(ticketId.toLowerCase(), "validating", true);
  }

  it("keeps the ticket in validating and skips the Slack DM while CI is still in progress", async () => {
    const db = await makeDb();
    await seedValidatingSlot(db, "A", prRef(7));
    const linear = new FakeLinear([], { A: makeTicket("a") });
    // testsFailed=false, checksInProgress=true — the PR has a check_run still queued/in_progress.
    const github = new FakeGitHub({
      status: status(openPr(7), false, false, false, false, false, true),
    });
    const slack = new FakeSlack();
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({ linear, github, db, handler, concurrency: 1, slack: slack.asIntegration() });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "validating", notify: 1 });
    expect(await db.countTracked()).toBe(1);
  });

  it("clears the deferral timer on re-dispatch so the watchdog does not count worker execution time", async () => {
    const db = await makeDb();
    await seedValidatingSlot(db, "A", prRef(7));
    const linear = new FakeLinear([], { A: makeTicket("a") });
    // Mutable holder so we can flip the PR status across ticks against a single Scheduler instance.
    let currentStatus: PullRequestStatus = status(openPr(7), false, false, false, false, false, true);
    class MutableGitHub extends FakeGitHub {
      override async getPullRequestStatus(ref: PullRequestRef): Promise<PullRequestStatus> {
        this.statusCalls.push(ref.number);
        return currentStatus;
      }
    }
    const github = new MutableGitHub();
    const slack = new FakeSlack();
    const handler = new RecordingHandler(db);
    // Tiny watchdog: any stale timer surviving into the next deferral would fire the DM.
    const scheduler = buildScheduler({
      linear, github, db, handler, concurrency: 1, slack: slack.asIntegration(), ciDeferralMaxMs: 10,
    });

    // Tick 1: CI in progress → deferred, timer T0 recorded.
    await scheduler.tick();
    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "validating", notify: 1 });

    // Simulate wall-clock elapsing past the watchdog window.
    await new Promise((r) => setTimeout(r, 25));

    // Tick 2: CI failed → scheduler re-dispatches the ticket. The deferral timer must be cleared here.
    currentStatus = status(openPr(7), true, false, false, false, false, false);
    await scheduler.tick();
    expect(handler.handled).toHaveLength(1);
    // Complete the re-dispatched worker run so the slot is done again with the same PR.
    const inFlight = await db.listTracked();
    const runId = inFlight[0]?.latestTask.id;
    expect(runId).toBeDefined();
    const acquired = await db.acquireNext("test-worker");
    expect(acquired?.id).toBe(runId);
    await db.complete(runId!, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);

    // Tick 3: CI back in progress on the fresh commit. If the timer had not been cleared on
    // tick 2, ageMs would exceed ciDeferralMaxMs and the watchdog would fire the Slack DM.
    currentStatus = status(openPr(7), false, false, false, false, false, true);
    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "validating", notify: 1 });
  });

  it("fires the Slack DM exactly once on the next tick after CI settles green", async () => {
    const db = await makeDb();
    await seedValidatingSlot(db, "A", prRef(7));
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({
      status: status(openPr(7), false, false, false, false, false, true),
    });
    const slack = new FakeSlack();
    const handler = new RecordingHandler(db);
    const scheduler1 = buildScheduler({ linear, github, db, handler, concurrency: 1, slack: slack.asIntegration() });
    await scheduler1.tick();
    await scheduler1.stop();

    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "validating", notify: 1 });

    const githubSettled = new FakeGitHub({
      status: status(openPr(7), false, false, false, false, false, false),
    });
    const scheduler2 = buildScheduler({ linear, github: githubSettled, db, handler, concurrency: 1, slack: slack.asIntegration() });
    await scheduler2.tick();
    await scheduler2.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(slack.pullRequestCalls[0]?.kind).toBe("opened");
    expect(slack.pullRequestCalls[0]?.ticketId).toBe("A");
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });

  it("does not mark a PR as notified or record user_notified when notifyPullRequest throws", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    // Mark the slot as validating with a pending notify so refreshTrackedTickets attempts the DM.
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    // CI is settled and no checks in progress — scheduler will attempt the "opened" DM.
    const github = new FakeGitHub({ status: status(openPr(7), false, false, false, false, false, false) });
    const slack = new FakeSlack();
    slack.pullRequestError = new Error("slack chat.postMessage HTTP error 500");
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(slack.pullRequestCalls[0]?.kind).toBe("opened");
    // Failure path: no PR notified_at, no user_notified event.
    expect(await db.getPrNotifiedAt("acme/widgets#7")).toBeNull();
    const detail = await db.getTicketDetail("a");
    expect(detail?.events.some((e) => e.type === "user_notified")).toBe(false);
    // The transition to waiting_for_human still succeeded, but the failed send keeps the notification pending.
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 1 });
  });

  it('a Slack failure on "opened" does not skip "updated" notifications for other PRs on the same ticket', async () => {
    const db = await makeDb();
    // Seed a slot whose completed task produced two PRs: #7 and #8.
    await seedCompletedTask(
      db,
      { state: "new", ticketId: "A", prs: [] },
      { status: "done", prs: [prRef(7), prRef(8)] },
    );
    // #8 has already been notified previously → will be classified as "updated".
    // #7 has never been notified → will be classified as "opened".
    // markPrNotified is an UPDATE, so the pull_requests row must exist first.
    for (const n of [7, 8]) {
      await db.upsertPullRequest(`acme/widgets#${n}`, "a", {
        number: n,
        title: `PR #${n}`,
        headRef: `feature/pr-${n}`,
        state: "open",
        draft: false,
        merged: false,
        url: `https://github.com/acme/widgets/pull/${n}`,
        lastRunId: null,
        reviewThreadsJson: "[]",
      });
    }
    await db.markPrNotified("acme/widgets#8");
    await db.setTicketStatus("a", "validating", true);

    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({
      statusByNumber: {
        7: status(openPr(7), false, false, false, false, false, false),
        8: status(openPr(8), false, false, false, false, false, false),
      },
    });
    const slack = new FakeSlack();
    // Only the "opened" kind throws; "updated" must still be attempted and its side-effects must run.
    slack.pullRequestErrorForKind.add("opened");
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.stop();

    // Both kinds must have been attempted despite "opened" throwing.
    const kinds = slack.pullRequestCalls.map((c) => c.kind).sort();
    expect(kinds).toEqual(["opened", "updated"]);
    // #7 (opened kind, threw) must NOT be marked notified and must NOT record user_notified.
    expect(await db.getPrNotifiedAt("acme/widgets#7")).toBeNull();
    // #8 (updated kind, succeeded) retains its existing notified_at timestamp.
    expect(await db.getPrNotifiedAt("acme/widgets#8")).not.toBeNull();
    const detail = await db.getTicketDetail("a");
    const notifiedEvents = detail?.events.filter((e) => e.type === "user_notified") ?? [];
    // Exactly one user_notified event — for the successful "updated" send on PR #8.
    expect(notifiedEvents).toHaveLength(1);
    expect(notifiedEvents[0]?.summary).toContain("#8");
  });

  it("sends a validation-delayed notification when the CI deferral threshold expires", async () => {
    const db = await makeDb();
    await seedValidatingSlot(db, "A", prRef(7));
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({
      status: status(openPr(7), false, false, false, false, false, true),
    });
    const slack = new FakeSlack();
    const scheduler = buildScheduler({
      linear,
      github,
      db,
      handler: new RecordingHandler(db),
      concurrency: 1,
      slack: slack.asIntegration(),
      ciDeferralMaxMs: 10,
    });

    await scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(slack.pullRequestCalls[0]?.kind).toBe("validation_delayed");
    expect(slack.pullRequestCalls[0]?.validationWaitMinutes).toBe(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });
});

describe("Scheduler.tick max-iteration notification", () => {
  it("does not record a user_notified event when the max-iterations Slack post fails", async () => {
    const db = await makeDb();
    for (let i = 0; i < 5; i++) {
      await seedCompletedTask(
        db,
        { state: "new", ticketId: "A", prs: [] },
        { status: "done", prs: [prRef(7)] },
      );
    }
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7), true, false) });
    const slack = new FakeSlack();
    slack.maxIterationsError = new Error("slack chat.postMessage HTTP error 500");
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, maxIterations: 5, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(slack.maxIterationsCalls).toHaveLength(1);
    // notifyMaxIterationsReached rejected — no user_notified event must exist for this ticket.
    const detail = await db.getTicketDetail("a");
    expect(detail?.events.some((e) => e.type === "user_notified")).toBe(false);
    // Ticket status still moves to failed and slot still released — the failure is only about the notify side-effects.
    expect(await db.readTicketStatus("a")).toEqual({ status: "failed", notify: 0 });
  });

  it("sends a Slack notification when a ticket hits the iteration cap", async () => {
    const db = await makeDb();
    for (let i = 0; i < 5; i++) {
      await seedCompletedTask(
        db,
        { state: "new", ticketId: "A", prs: [] },
        { status: "done", prs: [prRef(7)] },
      );
    }
    const linear = new FakeLinear([], { A: makeTicket("a", { title: "Ticket A" }) });
    const github = new FakeGitHub({ status: status(openPr(7), true, false) });
    const slack = new FakeSlack();
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear, github, db, handler, concurrency: 1, maxIterations: 5, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(handler.handled).toHaveLength(0);
    expect(linear.commentAndHandBackCalls).toHaveLength(1);
    expect(slack.maxIterationsCalls).toHaveLength(1);
    expect(slack.maxIterationsCalls[0]?.ticketId).toBe("A");
    expect(slack.maxIterationsCalls[0]?.maxIterations).toBe(5);
    expect(await db.readTicketStatus("a")).toEqual({ status: "failed", notify: 0 });
  });
});

describe("Scheduler.tick pending PR notification intent", () => {
  async function seedPrRow(db: DbClient, ticketId: string, n: number): Promise<void> {
    await db.upsertPullRequest(`acme/widgets#${n}`, ticketId, {
      number: n,
      title: `PR #${n}`,
      headRef: `feature/pr-${n}`,
      state: "open",
      draft: false,
      merged: false,
      url: openPr(n).url,
      lastRunId: null,
      reviewThreadsJson: "[]",
    });
  }

  async function userNotifiedSummaries(db: DbClient, ticketId: string): Promise<string[]> {
    const detail = await db.getTicketDetail(ticketId);
    return (detail?.events ?? []).filter((e) => e.type === "user_notified").map((e) => e.summary);
  }

  it("delivers the PR notification when the worker completes during the awaited Linear lookup", async () => {
    const db = await makeDb();
    const task = await db.enqueue({ state: "new", ticketId: "A", prs: [], trigger: "new", ticketIssueId: "a" });
    expect((await db.acquireNext("worker-1"))?.id).toBe(task.id);
    await db.setTicketStatus("a", "in_progress");

    let completedDuringLookup = false;
    class RacingLinear extends FakeLinear {
      override async getTicket(id: string): Promise<Ticket> {
        if (!completedDuringLookup) {
          completedDuringLookup = true;
          await db.complete(task.id, { status: "done", prs: [prRef(7)], notifyOnComplete: true });
          await db.setTicketStatus("a", "validating", true);
        }
        return super.getTicket(id);
      }
    }
    const linear = new RacingLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7)) });
    const slack = new FakeSlack();
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();

    expect(completedDuringLookup).toBe(true);
    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(slack.pullRequestCalls[0]?.kind).toBe("opened");
    expect(slack.pullRequestCalls[0]?.prs.map((p) => p.pr.number)).toEqual([7]);
    expect(await db.getPrNotifiedAt("acme/widgets#7")).not.toBeNull();
    expect(await userNotifiedSummaries(db, "a")).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });

    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(await userNotifiedSummaries(db, "a")).toHaveLength(1);
  });

  it("does not transition or consume the intent while the latest task is still running", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);
    // A newer iteration task was acquired, but its worker has not yet flipped the status.
    const next = await db.enqueue({ state: "iteration", ticketId: "A", prs: [prRef(7)], trigger: "delegated_back", ticketIssueId: "a" });
    expect((await db.acquireNext("worker-1"))?.id).toBe(next.id);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const slack = new FakeSlack();
    const scheduler = buildScheduler({
      linear, github: new FakeGitHub({ status: status(openPr(7)) }), db,
      handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "validating", notify: 1 });
  });

  it("keeps the intent pending after a failed send and delivers it on a later poll", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ status: status(openPr(7)) });
    const slack = new FakeSlack();
    slack.pullRequestError = new Error("slack chat.postMessage HTTP error 500");
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(await db.getPrNotifiedAt("acme/widgets#7")).toBeNull();
    expect(await userNotifiedSummaries(db, "a")).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 1 });

    slack.pullRequestError = null;
    await scheduler.tick();
    expect(slack.pullRequestCalls).toHaveLength(2);
    expect(slack.pullRequestCalls[1]?.kind).toBe("opened");
    expect(await db.getPrNotifiedAt("acme/widgets#7")).not.toBeNull();
    expect(await userNotifiedSummaries(db, "a")).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });

    await scheduler.tick();
    await scheduler.stop();
    expect(slack.pullRequestCalls).toHaveLength(2);
  });

  it("retries only the PR group that failed after a partial multi-PR send failure", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7), prRef(8)] });
    for (const n of [7, 8]) await seedPrRow(db, "a", n);
    await db.markPrNotified("acme/widgets#8");
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ statusByNumber: { 7: status(openPr(7)), 8: status(openPr(8)) } });
    const slack = new FakeSlack();
    slack.pullRequestErrorForKind.add("opened");
    const scheduler = buildScheduler({
      linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    expect(slack.pullRequestCalls.map((c) => c.kind).sort()).toEqual(["opened", "updated"]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 1 });

    slack.pullRequestErrorForKind.clear();
    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(3);
    expect(slack.pullRequestCalls[2]?.kind).toBe("opened");
    expect(slack.pullRequestCalls[2]?.prs.map((p) => p.pr.number)).toEqual([7]);
    expect(await db.getPrNotifiedAt("acme/widgets#7")).not.toBeNull();
    const summaries = await userNotifiedSummaries(db, "a");
    expect(summaries).toHaveLength(2);
    expect(summaries.filter((s) => s.includes("#7"))).toHaveLength(1);
    expect(summaries.filter((s) => s.includes("#8"))).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });

  it("sends a pending notification once when a second poll overlaps a slow send", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);
    let releaseFirstSend!: () => void;
    const firstSendHeld = new Promise<void>((resolve) => { releaseFirstSend = resolve; });
    let firstSendStarted!: () => void;
    const firstSendEntered = new Promise<void>((resolve) => { firstSendStarted = resolve; });
    class SlowSlack extends FakeSlack {
      override async notifyPullRequest(n: Parameters<SlackIntegration["notifyPullRequest"]>[0]): Promise<void> {
        await super.notifyPullRequest(n);
        if (this.pullRequestCalls.length === 1) {
          firstSendStarted();
          await firstSendHeld;
        }
      }
    }
    const slack = new SlowSlack();
    const scheduler = buildScheduler({
      linear: new FakeLinear([], { A: makeTicket("a") }), github: new FakeGitHub({ status: status(openPr(7)) }), db,
      handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration(),
    });

    const firstTick = scheduler.tick();
    await firstSendEntered;
    await scheduler.tick();
    releaseFirstSend();
    await firstTick;
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(await userNotifiedSummaries(db, "a")).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });

  it("does not resend an accepted group after a restart following a partial multi-PR failure", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7), prRef(8)] });
    for (const n of [7, 8]) await seedPrRow(db, "a", n);
    await db.markPrNotified("acme/widgets#8");
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const github = new FakeGitHub({ statusByNumber: { 7: status(openPr(7)), 8: status(openPr(8)) } });
    const slack = new FakeSlack();
    slack.pullRequestErrorForKind.add("opened");
    const first = buildScheduler({ linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration() });

    await first.tick();
    await first.stop();
    expect(slack.pullRequestCalls.map((c) => c.kind).sort()).toEqual(["opened", "updated"]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 1 });

    slack.pullRequestErrorForKind.clear();
    const restarted = buildScheduler({ linear, github, db, handler: new RecordingHandler(db), concurrency: 1, slack: slack.asIntegration() });
    await restarted.tick();
    await restarted.tick();

    expect(slack.pullRequestCalls).toHaveLength(3);
    expect(slack.pullRequestCalls[2]?.kind).toBe("opened");
    expect(slack.pullRequestCalls[2]?.prs.map((p) => p.pr.number)).toEqual([7]);
    const summaries = await userNotifiedSummaries(db, "a");
    expect(summaries.filter((s) => s.includes("#7"))).toHaveLength(1);
    expect(summaries.filter((s) => s.includes("#8"))).toHaveLength(1);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });

    const next = await db.enqueue({ state: "iteration", ticketId: "A", prs: [prRef(7), prRef(8)], trigger: "delegated_back", ticketIssueId: "a" });
    expect((await db.acquireNext("worker-1"))?.id).toBe(next.id);
    await db.complete(next.id, { status: "done", prs: [prRef(7), prRef(8)], notifyOnComplete: true });
    await db.setTicketStatus("a", "validating", true);
    await restarted.tick();
    await restarted.stop();

    expect(slack.pullRequestCalls).toHaveLength(4);
    expect(slack.pullRequestCalls[3]?.kind).toBe("updated");
    expect(slack.pullRequestCalls[3]?.prs.map((p) => p.pr.number).sort()).toEqual([7, 8]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });

  it("keeps the intent pending when Slack is not configured", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    const scheduler = buildScheduler({
      linear, github: new FakeGitHub({ status: status(openPr(7)) }), db, handler: new RecordingHandler(db), concurrency: 1,
    });

    await scheduler.tick();
    await scheduler.stop();

    expect(await db.getPrNotifiedAt("acme/widgets#7")).toBeNull();
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 1 });
  });

  it("preserves the intent across a bot-review iteration and delivers it once the iteration completes", async () => {
    const db = await makeDb();
    await seedCompletedTask(db, { state: "new", ticketId: "A", prs: [] }, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", true);
    const linear = new FakeLinear([], { A: makeTicket("a") });
    let currentStatus = status(openPr(7), false, true);
    class MutableGitHub extends FakeGitHub {
      override async getPullRequestStatus(ref: PullRequestRef): Promise<PullRequestStatus> {
        this.statusCalls.push(ref.number);
        return currentStatus;
      }
    }
    const slack = new FakeSlack();
    const handler = new RecordingHandler(db);
    const scheduler = buildScheduler({
      linear, github: new MutableGitHub(), db, handler, concurrency: 1, slack: slack.asIntegration(),
    });

    await scheduler.tick();
    expect(handler.handled).toHaveLength(1);
    expect(slack.pullRequestCalls).toEqual([]);
    expect(await db.readTicketStatus("a")).toEqual({ status: "in_progress", notify: 1 });

    const [slot] = await db.listTracked();
    expect((await db.acquireNext("worker-1"))?.id).toBe(slot?.latestTask.id);
    await db.complete(slot!.latestTask.id, { status: "done", prs: [prRef(7)] });
    await db.setTicketStatus("a", "validating", false);

    currentStatus = status(openPr(7));
    await scheduler.tick();
    await scheduler.tick();
    await scheduler.stop();

    expect(slack.pullRequestCalls).toHaveLength(1);
    expect(slack.pullRequestCalls[0]?.kind).toBe("opened");
    expect(await db.readTicketStatus("a")).toEqual({ status: "waiting_for_human", notify: 0 });
  });
});
