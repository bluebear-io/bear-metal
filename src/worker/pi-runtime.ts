import {
  type AgentSessionRuntime,
  type CreateAgentSessionFromServicesOptions,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionFactory,
  getAgentDir,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { untilStopped } from "./until-stopped.js";

export const SESSION_SHUTDOWN_GRACE_MS = 30_000;

/** BlueBear's Pi extension reads this session entry and reports its email as the session's owner. */
export const BLUEBEAR_OWNER_ENTRY_TYPE = "bluebear-owner";

/**
 * End the returned runtime with `runtime.dispose()`, not `runtime.session.dispose()`: only the runtime
 * emits `session_shutdown` to extensions, which BlueBear's Pi extension reports as the session end.
 */
export async function createPiSessionRuntime(options: {
  cwd: string;
  modelRuntime: ModelRuntime;
  model: NonNullable<CreateAgentSessionFromServicesOptions["model"]>;
  customTools: NonNullable<CreateAgentSessionFromServicesOptions["customTools"]>;
  ownerEmail?: string | null;
  extensions?: readonly ExtensionFactory[];
}): Promise<AgentSessionRuntime> {
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: options.modelRuntime,
      settingsManager: SettingsManager.inMemory({ defaultTools: [] }),
      resourceLoaderOptions: { extensionFactories: [...(options.extensions ?? [])] },
    });
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: options.model,
        customTools: options.customTools,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };
  const sessionManager = SessionManager.inMemory(options.cwd);
  if (options.ownerEmail) sessionManager.appendCustomEntry(BLUEBEAR_OWNER_ENTRY_TYPE, { email: options.ownerEmail });
  return createAgentSessionRuntime(createRuntime, {
    cwd: options.cwd,
    agentDir: getAgentDir(),
    sessionManager,
  });
}

/**
 * Ends the runtime and never rejects. `session.abort()` cannot interrupt an extension `session_shutdown`
 * handler, so after `graceMs` the session is disposed without waiting for the handlers.
 */
export async function disposePiSessionRuntime(
  runtime: AgentSessionRuntime,
  onFailure: (failure: { error: unknown; settledAfterGrace: boolean }) => void,
  graceMs = SESSION_SHUTDOWN_GRACE_MS,
): Promise<void> {
  const grace = new AbortController();
  const timer = setTimeout(
    () => grace.abort(new Error(`extension session_shutdown handlers did not finish within ${graceMs} ms`)),
    graceMs,
  );
  try {
    await untilStopped(runtime.dispose(), grace.signal, (outcome) => {
      if (outcome.status === "rejected") onFailure({ error: outcome.reason, settledAfterGrace: true });
    });
  } catch (error) {
    onFailure({ error, settledAfterGrace: false });
    try {
      runtime.session.dispose();
    } catch (disposeError) {
      onFailure({ error: disposeError, settledAfterGrace: false });
    }
  } finally {
    clearTimeout(timer);
  }
}
