import { describe, expect, it, vi } from "vitest";

import { createLogger } from "../shared/index.js";
import type { DbClient, DispatchTaskInput, TaskRecord } from "../db/client.js";
import { TaskWorker } from "./task-worker.js";
import type { DispatchInput, DispatchResult } from "./dispatch.js";
import type { BearMetalConfig } from "../customization/types.js";
import type { ApiTaskRecord } from "../task-api/request.js";

const logger = createLogger({ level: "silent", name: "test" });
const config = { llmProviders: {}, customizeTask: vi.fn() } as unknown as BearMetalConfig;
const agentToolGateway = { availableTools: () => [], execute: vi.fn() };

describe("TaskWorker", () => {
  it("aborts dispatch and discards its result after losing the lease", async () => {
    const db = new FakeDb(taskRecord({}));
    vi.spyOn(db, "heartbeat").mockImplementation(async (taskId, workerId) => {
      db.heartbeats.push({ taskId, workerId });
      return false;
    });
    let captured: (DispatchInput & { signal?: AbortSignal }) | undefined;
    let finish!: (result: DispatchResult) => void;
    const done = new Promise<DispatchResult>((resolve) => { finish = resolve; });
    const worker = new TaskWorker({
      logger, db: db as unknown as DbClient, integrations: makeIntegrations(),
      concurrency: 1, pollIntervalMs: 60_000, workerId: "old-worker",
      runDispatch: async (input) => { captured = input; return done; },
      heartbeatIntervalMs: 10, maxReclaims: 3, agentId: undefined, config,
    });
    await worker.tick();
    try {
      await vi.waitFor(() => expect(db.heartbeats.length).toBeGreaterThan(0));
      expect(captured?.signal?.aborted).toBe(true);
    } finally {
      finish({ status: "done", prs: [] });
      await worker.stop();
    }
    expect(db.completed).toEqual([]);
    expect(db.upsertRunSucceededCalls).toEqual([]);
    expect(db.upsertRunCrashedCalls).toEqual([]);
    expect(db.markCrashedCalls).toEqual([]);
  });

  it("runs a ticket the task API delegated as its profile, with the request on the first run only", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const profile = { id: "developer", name: "Developer", instructions: "Write code.", toolCeiling: [], shell: true, customerData: false };
    const deadline = new Date(Date.now() + 60_000).toISOString();
    const apiTask = {
      id: "api-1", status: "running", ticketIssueId: "lin_1", startedAt: new Date().toISOString(),
      request: { profile, instruction: "Fix it", inputs: { area: "billing" }, deadline, maxTokens: 500 },
    } as unknown as ApiTaskRecord;
    const seen: DispatchInput["api"][] = [];
    const runWith = async (db: FakeDb) => {
      const worker = new TaskWorker({
        logger, db: db as unknown as DbClient, integrations: makeIntegrations(), concurrency: 1, pollIntervalMs: 60_000,
        runDispatch: async (dispatchInput) => { seen.push(dispatchInput.api); return { status: "done", prs: [] }; },
        heartbeatIntervalMs: 30_000, maxReclaims: 3, agentId: undefined, config,
      });
      await worker.tick();
      await worker.stop();
    };
    const first = new FakeDb(taskRecord({ input }));
    first.apiTask = apiTask;
    first.firstRunId = "task-1";
    await runWith(first);
    const later = new FakeDb(taskRecord({ input }));
    later.apiTask = { ...apiTask, status: "succeeded" };
    later.firstRunId = "task-0";
    await runWith(later);
    await runWith(new FakeDb(taskRecord({ input })));
    expect(seen).toEqual([
      { profile, firstRun: { instruction: "Fix it", inputs: { area: "billing" }, deadline, maxTokens: 500 } },
      { profile },
      undefined,
    ]);
  });

  it("acquires a task with its worker id and writes the dispatch result", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const db = new FakeDb(taskRecord({ input }));
    const runDispatch = vi.fn(async (_input: DispatchInput): Promise<DispatchResult> => ({
      status: "done",
      prs: [{ owner: "your-org", repo: "bear-metal", number: 7 }],
    }));
    const worker = new TaskWorker({
      logger,
      db: db as unknown as DbClient,
      integrations: makeIntegrations(),
      agentToolGateway,
      concurrency: 1,
      pollIntervalMs: 60_000,
      workerId: "worker-1",
      runDispatch,
      heartbeatIntervalMs: 30_000,
      maxReclaims: 3,
      agentId: undefined,
      config,
    });

    await worker.tick();
    await worker.stop();

    expect(db.acquiredBy).toEqual(["worker-1"]);
    expect(runDispatch).toHaveBeenCalledWith(expect.objectContaining({
      ...input,
      integrations: expect.any(Object),
    }));
    expect(db.completed).toEqual([
      {
        taskId: "task-1",
        result: {
          status: "done",
          prs: [{ owner: "your-org", repo: "bear-metal", number: 7 }],
        },
      },
    ]);
  });

  it("records run lifecycle events in the db", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const db = new FakeDb(taskRecord({ id: "task-1", attemptNumber: 2, input }));
    const runDispatch = vi.fn(async (_input: DispatchInput): Promise<DispatchResult> => ({
      status: "done",
      prs: [],
    }));
    const worker = new TaskWorker({
      logger,
      db: db as unknown as DbClient,
      integrations: makeIntegrations(),
      agentToolGateway,
      concurrency: 1,
      pollIntervalMs: 60_000,
      workerId: "worker-1",
      runDispatch,
      heartbeatIntervalMs: 30_000,
      maxReclaims: 3,
      agentId: undefined,
      config,
    });

    await worker.tick();
    await worker.stop();
    // Allow fire-and-forget db calls to settle.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(db.upsertRunStartedCalls).toEqual([
      expect.objectContaining({ taskId: "task-1", workerId: "worker-1" }),
    ]);
    expect(db.upsertRunSucceededCalls).toEqual([{ taskId: "task-1", usage: null }]);
    expect(db.upsertRunCrashedCalls).toHaveLength(0);
  });

  it("records a token-limit stop as an interrupted run with its usage", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const db = new FakeDb(taskRecord({ id: "task-1", input }));
    const usage = { promptTokens: 1015, completionTokens: 5, modelName: "test", provider: "anthropic" };
    const runDispatch = vi.fn(async (_input: DispatchInput): Promise<DispatchResult> => ({
      status: "pending", prs: [], stopReason: "token_limit", usage,
    }));
    const worker = new TaskWorker({
      logger, db: db as unknown as DbClient, integrations: makeIntegrations(), agentToolGateway,
      concurrency: 1, pollIntervalMs: 60_000, workerId: "worker-1", runDispatch,
      heartbeatIntervalMs: 30_000, maxReclaims: 3, agentId: undefined, config,
    });

    await worker.tick();
    await worker.stop();
    await new Promise((r) => setImmediate(r));

    expect(db.upsertRunInterruptedCalls).toEqual([{ taskId: "task-1", stopReason: "token_limit", usage }]);
    expect(db.upsertRunSucceededCalls).toEqual([]);
  });

  it("marks the row crashed when runDispatch throws so the task isn't left acquired forever", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const db = new FakeDb(taskRecord({ input }));
    const runDispatch = vi.fn(async (_input: DispatchInput): Promise<DispatchResult> => {
      throw new Error("boom");
    });
    const worker = new TaskWorker({
      logger,
      db: db as unknown as DbClient,
      integrations: makeIntegrations(),
      agentToolGateway,
      concurrency: 1,
      pollIntervalMs: 60_000,
      workerId: "worker-1",
      maxReclaims: 5,
      runDispatch,
      heartbeatIntervalMs: 30_000,
      agentId: undefined,
      config,
    });

    await worker.tick();
    await worker.stop();
    // Let the .catch() microtask + markCrashed promise settle.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // upsertRunCrashed fires from both runTask's catch and tick()'s outer catch.
    expect(db.upsertRunCrashedCalls.length).toBeGreaterThanOrEqual(1);
    expect(db.upsertRunCrashedCalls[0]).toEqual(expect.objectContaining({ taskId: "task-1" }));
    expect(db.upsertRunCrashedCalls[0]).toEqual(expect.objectContaining({ lease: { workerId: "worker-1", reclaimCount: 0 } }));
    expect(db.markCrashedCalls).toEqual([{ taskId: "task-1", workerId: "worker-1", maxReclaims: 5 }]);
  });

  it("heartbeats the in-flight task on the configured interval and stops once dispatch returns", async () => {
    const input = { state: "new" as const, ticketId: "ABC-1", prs: [], trigger: "new" as const, ticketIssueId: "lin_1" };
    const db = new FakeDb(taskRecord({ id: "task-1", input }));

    // Hold dispatch open so we can observe heartbeats firing while the task is in flight.
    let resolveDispatch!: (result: DispatchResult) => void;
    const dispatchDone = new Promise<DispatchResult>((resolve) => {
      resolveDispatch = resolve;
    });
    const runDispatch = vi.fn(() => dispatchDone);

    const worker = new TaskWorker({
      logger,
      db: db as unknown as DbClient,
      integrations: makeIntegrations(),
      agentToolGateway,
      concurrency: 1,
      pollIntervalMs: 60_000,
      workerId: "worker-1",
      runDispatch,
      heartbeatIntervalMs: 10,
      maxReclaims: 3,
      agentId: undefined,
      config,
    });

    await worker.tick();
    // Give the heartbeat timer time to fire at least twice (~3 intervals).
    await new Promise((r) => setTimeout(r, 35));
    expect(db.heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(db.heartbeats[0]).toEqual({ taskId: "task-1", workerId: "worker-1" });

    resolveDispatch({ status: "done", prs: [] });
    await worker.stop();

    const finalCount = db.heartbeats.length;
    await new Promise((r) => setTimeout(r, 25));
    // Once dispatch resolves, the heartbeat interval must be cleared.
    expect(db.heartbeats.length).toBe(finalCount);
  });
});

function taskRecord(overrides: Partial<TaskRecord>): TaskRecord {
  return {
    id: "task-1",
    ticketId: "lin_1",
    dispatchState: "new",
    attemptNumber: 1,
    input: { state: "new", ticketId: "ABC-1", prs: [], trigger: "new", ticketIssueId: "lin_1" },
    workerId: null,
    resultStatus: null,
    result: null,
    slotStatus: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
    releasedAt: null,
    iterationNumber: 1,
    workerHeartbeatAt: null,
    reclaimCount: 0,
    ...overrides,
  } as TaskRecord;
}

class FakeDb {
  acquiredBy: string[] = [];
  completed: Array<{ taskId: string; result: DispatchResult }> = [];
  heartbeats: Array<{ taskId: string; workerId: string }> = [];
  upsertRunStartedCalls: object[] = [];
  upsertRunSucceededCalls: Array<{ taskId: string; usage: object | null }> = [];
  upsertRunInterruptedCalls: Array<{ taskId: string; stopReason: string; usage: object | null }> = [];
  upsertRunCrashedCalls: object[] = [];
  markCrashedCalls: Array<{ taskId: string; workerId: string; maxReclaims: number }> = [];
  private task: TaskRecord | null;

  constructor(task: TaskRecord | null) {
    this.task = task;
  }

  apiTask: ApiTaskRecord | null = null;
  firstRunId: string | null = null;

  async getTicketApiTask(_ticketIssueId: string): Promise<ApiTaskRecord | null> {
    return this.apiTask;
  }

  async getFirstTicketRun(_ticketIssueId: string, _since: string): Promise<{ record: { id: string } } | null> {
    return this.firstRunId ? { record: { id: this.firstRunId } } : null;
  }

  async enqueue(_input: DispatchTaskInput): Promise<TaskRecord> {
    throw new Error("FakeDb.enqueue is not used by TaskWorker tests");
  }

  async acquireNext(workerId: string): Promise<TaskRecord | null> {
    this.acquiredBy.push(workerId);
    if (!this.task) {
      return null;
    }
    const task = { ...this.task, workerId };
    this.task = null;
    return task;
  }

  async complete(taskId: string, result: DispatchResult): Promise<void> {
    this.completed.push({ taskId, result });
  }

  async listTracked() {
    return [];
  }

  async countTracked(): Promise<number> {
    return 0;
  }

  async setSlotStatus(): Promise<TaskRecord> {
    throw new Error("FakeDb.setSlotStatus is not used by TaskWorker tests");
  }

  async getIterationCount(): Promise<number> {
    return 0;
  }

  async heartbeat(taskId: string, workerId: string): Promise<boolean> {
    this.heartbeats.push({ taskId, workerId });
    return true;
  }

  async reclaimStaleTasks() {
    return [];
  }

  async upsertRunStarted(taskId: string, workerId: string, workerStartedAt: string): Promise<void> {
    this.upsertRunStartedCalls.push({ taskId, workerId, workerStartedAt });
  }

  async upsertRunSucceeded(taskId: string, usage?: object | null): Promise<void> {
    this.upsertRunSucceededCalls.push({ taskId, usage: usage ?? null });
  }

  async upsertRunInterrupted(taskId: string, stopReason: string, usage: object | null): Promise<void> {
    this.upsertRunInterruptedCalls.push({ taskId, stopReason, usage });
  }

  async upsertRunCrashed(taskId: string, error: string, lease: { workerId: string | null; reclaimCount: number }): Promise<boolean> {
    this.upsertRunCrashedCalls.push({ taskId, error, lease });
    return true;
  }

  async upsertToolCalls(): Promise<void> {}

  async recordEvent(): Promise<void> {}

  async setTicketStatus(): Promise<void> {}

  async tryTransitionToWaitingForHuman(): Promise<boolean> { return false; }

  markCrashedCalls_: Array<{ taskId: string; workerId: string; maxReclaims: number }> = [];

  async markCrashed(taskId: string, workerId: string, maxReclaims: number) {
    this.markCrashedCalls.push({ taskId, workerId, maxReclaims });
    return null;
  }

  async close(): Promise<void> {}
}

function makeIntegrations() {
  return {
    github: {
      getInstallationToken: vi.fn().mockResolvedValue("test-token"),
      getBotIdentity: vi.fn().mockResolvedValue({ login: "bear-metal-app[bot]", id: "bot-id", numericId: 12345 }),
      getPullRequestContext: vi.fn(),
      resolveReviewThread: vi.fn(),
      replyToReviewThread: vi.fn(),
      leaveComment: vi.fn().mockResolvedValue(undefined),
      getDefaultBranch: vi.fn(),
      createPullRequest: vi.fn(), updatePullRequest: vi.fn(),
    },
    linear: {
      getTicketContext: vi.fn(),
      getTicketAttachments: vi.fn().mockResolvedValue([]),
      getAccessToken: vi.fn().mockResolvedValue("test-token"),
      moveTicketToInProgress: vi.fn(),
      moveTicketToInReview: vi.fn(),
      commentAndHandBack: vi.fn(),
      attachFileToTicket: vi.fn(),
      getUserEmail: vi.fn().mockResolvedValue(null),
    },
  };
}
