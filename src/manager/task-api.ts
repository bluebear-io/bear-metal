import { rateLimit } from "express-rate-limit";
import { createHash } from "node:crypto";
import { Router, raw, type Request, type Response, type NextFunction } from "express";
import { ApiTaskConflictError, type DbClient } from "../db/client.js";
import { ApiTaskRequestError, parseApiTaskRequest, type ApiTaskRecord, type ApiTaskRequest } from "../task-api/request.js";
import type { Logger } from "../shared/logger.js";
import { verifyRequestSignature } from "./request-signature.js";
import { stopTicketWork, type TicketHandBack } from "./api-task-worker.js";

export const TASK_API_TIMESTAMP_HEADER = "x-bear-metal-request-timestamp";
export const TASK_API_SIGNATURE_HEADER = "x-bear-metal-signature";

/** The Linear operations a coding task needs to hand its ticket to the scheduler. */
export interface TicketDelegation extends TicketHandBack {
  getAgentId(): Promise<string>;
  getTicket(id: string): Promise<{ id: string; delegate: { id: string } | null }>;
  findUserIdByEmail(email: string): Promise<string>;
  assignAndDelegate(ticketIssueId: string, assigneeId: string): Promise<void>;
}

export class IneligibleRecipient extends Error {}

class TicketRequestError extends Error {
  constructor(readonly status: 400 | 409 | 502, message: string) {
    super(message);
  }
}

/**
 * Runs tasks through a signed API. Every request, GETs included, is signed over its method, full path and raw body (empty for GET);
 * mount it before any JSON body parser. Without `tickets`, coding requests are refused.
 */
export function createTaskApiRouter(input: {
  db: DbClient;
  signingSecret: string;
  logger: Logger;
  tickets?: TicketDelegation;
  reviews?: {
    followUpDecision?: string;
    verifyRecipient(issue: string, owner: string): Promise<string>;
    open(issue: string, user: string, brief: string, url: string): Promise<{ workspaceId: string; channelId: string; threadTs: string; user: string }>;
    remind(review: import("../db/review.js").Review): Promise<void>;
  };
  /** Starts a worker poll right away instead of waiting for the next interval. */
  wake: () => void;
}): Router {
  if (!input.signingSecret) throw new Error("The task API requires a signing secret");
  const router = Router();
  router.use(raw({ type: () => true, limit: "1mb" }), (req: Request, res: Response, next: NextFunction) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyRequestSignature(body, req.header(TASK_API_TIMESTAMP_HEADER), req.header(TASK_API_SIGNATURE_HEADER), input.signingSecret, `${req.method} ${req.originalUrl}`)) {
      input.logger.warn({ method: req.method, path: req.originalUrl, ip: req.ip }, "Task API request signature rejected");
      res.sendStatus(401);
      return;
    }
    next();
  });

  router.use("/reviews", (req, res, next) => {
    if (req.method !== "POST") return next();
    try {
      req.body = JSON.parse(req.body.toString("utf8"));
    } catch {
      return res.status(400).json({ error: "Expected JSON" });
    }
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return res.sendStatus(400);
    next();
  });

  router.get("/reviews/:id", async (req, res) => {
    const review = await input.db.reviewById(req.params.id);
    if (!review) return res.sendStatus(await input.db.hasReviewDelivery(req.params.id) ? 409 : 404);
    if (!await input.db.hasSlackThread(review)) await input.db.followSlackThread(review, review.threadTs, true);
    return res.json(review);
  });

  // Both routes use the same signing credential and spend the same Slack and Linear quotas.
  const reviewWrites = rateLimit({
    windowMs: 60_000,
    limit: 60,
    keyGenerator: () => "signed-review-writes",
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });

  router.post("/reviews", reviewWrites, async (req, res) => {
    if (!input.reviews) return res.sendStatus(503);
    const { id, issue, owner, brief, url } = req.body;
    if (![id, issue, owner, brief, url].every(v => typeof v === "string" && v.trim()) ||
        !/^https:\/\/linear\.app\/[^<>|\s]+$/.test(url) || !/^[A-Za-z0-9_-]+-\d+$/.test(issue) || brief.length > 30000) return res.sendStatus(400);
    const user = await input.reviews.verifyRecipient(issue, owner);
    const hash = createHash("sha256").update(JSON.stringify([issue, owner, brief, url])).digest("hex");
    const delivery = await input.db.reserveReviewDelivery(id, hash);
    if (delivery === "conflict") return res.status(409).json({ error: "Conflicting proposal" });
    if (delivery === "existing") {
      const existing = await input.db.reviewById(id);
      if (!existing) return res.status(409).json({ error: "Review delivery unresolved" });
      if (existing.user !== user || existing.owner !== owner) return res.sendStatus(403);
      if (!await input.db.hasSlackThread(existing)) await input.db.followSlackThread(existing, existing.threadTs, true);
      return res.json(existing);
    }
    const key = await input.reviews.open(issue, user, brief, url);
    const review = { ...key, id, owner, issue, brief };
    await input.db.saveReview(review);
    await input.db.followSlackThread(key, key.threadTs, true);
    return res.status(201).json(review);
  });

  router.post("/reviews/:id/remind", reviewWrites, async (req: Request<{ id: string }>, res) => {
    if (!input.reviews) return res.sendStatus(503);
    const review = await input.db.reviewById(req.params.id);
    if (!review) return res.sendStatus(404);
    const { sourceTs } = req.body;
    if (sourceTs !== null && (typeof sourceTs !== "string" || !/^\d+\.\d+$/.test(sourceTs))) return res.sendStatus(400);
    if (await input.reviews.verifyRecipient(review.issue, review.owner) !== review.user) return res.sendStatus(403);
    const current = await input.db.reviewById(review.id);
    if (!current || current.sourceTs !== review.sourceTs || current.decision !== review.decision ||
        (current.decision && current.decision !== input.reviews.followUpDecision)) return res.sendStatus(409);
    if ((review.sourceTs ?? null) !== sourceTs) return res.sendStatus(409);
    await input.reviews.remind(review);
    return res.json({ sent: true });
  });

  router.use("/reviews", (err: unknown, req: Request, res: Response, _next: NextFunction) => {
    input.logger.error({ err, path: req.path }, "Review request failed");
    if (err instanceof IneligibleRecipient) return res.status(403).json({ error: err.message });
    res.status(502).json({ error: "Review operation failed" });
  });

  /** Creates a coding task and delegates its ticket; a retry of a created task returns it without touching Linear. */
  async function createCodingTask(request: ApiTaskRequest & { ticketId: string }): Promise<{ task: ApiTaskRecord; created: boolean }> {
    const tickets = input.tickets;
    if (!tickets) throw new TicketRequestError(400, "Coding tasks need the Linear scheduler, which is off");
    const existing = await input.db.getApiTaskByKey(request.idempotencyKey);
    if (existing) {
      if (JSON.stringify(existing.request) !== JSON.stringify(request)) {
        throw new ApiTaskConflictError(`Idempotency key ${request.idempotencyKey} was used with a different request`);
      }
      return { task: existing, created: false };
    }
    let ticket: { id: string; delegate: { id: string } | null };
    try {
      ticket = await tickets.getTicket(request.ticketId);
    } catch (err) {
      throw new TicketRequestError(400, `Cannot read ticket ${request.ticketId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (ticket.delegate?.id === await tickets.getAgentId() || await input.db.getTrackedSlot(ticket.id)) {
      throw new TicketRequestError(409, `Ticket ${request.ticketId} is already delegated to Bear Metal`);
    }
    let assigneeId: string;
    try {
      assigneeId = await tickets.findUserIdByEmail(request.owner);
    } catch (err) {
      throw new TicketRequestError(400, `Cannot find the owner in Linear: ${err instanceof Error ? err.message : String(err)}`);
    }
    const created = await input.db.createApiTask(request, ticket.id);
    if (!created.created) return created;
    // Started before delegating, so a crash in between leaves a task that cancel and its deadline can still stop.
    try {
      await input.db.startTicketApiTask(created.task.id);
    } catch (err) {
      await input.db.failQueuedApiTask(created.task.id, `Cannot start the coding task: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    try {
      await tickets.assignAndDelegate(ticket.id, assigneeId);
    } catch (err) {
      const error = `Cannot delegate ticket ${request.ticketId}: ${err instanceof Error ? err.message : String(err)}`;
      await stopTicketWork(input.db, tickets, ticket.id, error);
      await input.db.finishApiTask(created.task.id, { status: "failed", result: null, error });
      throw new TicketRequestError(502, error);
    }
    return { task: (await input.db.getApiTask(created.task.id))!, created: true };
  }

  router.post("/tasks", async (req, res, next) => {
    try {
      let body: unknown;
      try {
        body = JSON.parse((req.body as Buffer).toString("utf8"));
      } catch {
        res.status(400).json({ error: "request body must be JSON" });
        return;
      }
      const request = parseApiTaskRequest(body);
      const { task, created } = request.ticketId !== undefined
        ? await createCodingTask(request as ApiTaskRequest & { ticketId: string })
        : await input.db.createApiTask(request);
      if (created) {
        input.logger.info({ taskId: task.id, profile: request.profile.id, ticketId: request.ticketId, repository: request.repository }, "API task accepted");
        if (!request.ticketId) input.wake();
      }
      res.status(202).json({ id: task.id, status: task.status });
    } catch (err) {
      if (err instanceof ApiTaskRequestError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof ApiTaskConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      if (err instanceof TicketRequestError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  router.get("/tasks/:id", async (req, res, next) => {
    try {
      const task = await input.db.getApiTask(req.params.id);
      if (!task) {
        res.sendStatus(404);
        return;
      }
      res.json(view(task));
    } catch (err) {
      next(err);
    }
  });

  router.post("/tasks/:id/cancel", async (req, res, next) => {
    try {
      const task = await input.db.cancelApiTask(req.params.id);
      if (!task) {
        res.sendStatus(404);
        return;
      }
      // Repeated while the task still owns its ticket's slot, so a failed hand-back can be retried.
      if (task.status === "canceled" && task.ticketIssueId && (await input.db.getTicketApiTask(task.ticketIssueId))?.id === task.id) {
        if (!input.tickets) throw new Error(`API task ${task.id} has a ticket, but the Linear scheduler is off`);
        await stopTicketWork(input.db, input.tickets, task.ticketIssueId, "Canceled through the task API");
      }
      input.logger.info({ taskId: task.id, status: task.status }, "API task cancel requested");
      res.json(view(task));
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function view({ request: _request, ticketIssueId: _ticketIssueId, ...task }: ApiTaskRecord) {
  return task;
}
