import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBearMetalConfig, resolveSecret, validateBearMetalConfig, validateTaskCustomization } from "./load.js";

const paths: string[] = [];
afterEach(async () => { await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const valid = () => ({
  linear: { clientId: "linear", getClientSecret: vi.fn(() => "secret") },
  github: { appId: 1, installationId: 2, getPrivateKey: vi.fn(() => "private") },
  agentIntegrations: {
    linear: { clientId: "agent-linear", getClientSecret: vi.fn(() => "agent-secret") },
    github: { appId: 3, installationId: 4, getPrivateKey: vi.fn(() => "agent-private") },
    slack: { getBotToken: vi.fn(() => "agent-slack") },
    web: {} as { allowHttp?: boolean },
  },
  llmProviders: {},
  customizeTask: vi.fn(),
});

describe("configuration validation", () => {
  it("requires the bootstrap variable", async () => await expect(loadBearMetalConfig({})).rejects.toThrow("BEAR_METAL_CONFIG_FILE"));
  it("loads JavaScript and native TypeScript modules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bear-metal-config-test-")); paths.push(dir);
    await writeFile(join(dir, "package.json"), `{ "type": "module" }`);
    for (const extension of ["js", "mjs", "ts", "mts"]) {
      const path = join(dir, `config.${extension}`);
      await writeFile(path, `export default { linear: { clientId: "id", getClientSecret: () => "secret" }, github: { appId: 1, installationId: 2, getPrivateKey: () => "key" }, agentIntegrations: { linear: { clientId: "agent-id", getClientSecret: () => "secret" }, github: { appId: 3, installationId: 4, getPrivateKey: () => "key" }, slack: { getBotToken: () => "token" } }, llmProviders: {}, customizeTask: (task${extension === "mts" ? ": unknown" : ""}) => task }`);
      await expect(loadBearMetalConfig({ BEAR_METAL_CONFIG_FILE: path })).resolves.toMatchObject({ llmProviders: {} });
    }
  });
  it("does not invoke getters while validating structure", () => {
    const config = valid(); validateBearMetalConfig(config);
    expect(config.linear.getClientSecret).not.toHaveBeenCalled(); expect(config.github.getPrivateKey).not.toHaveBeenCalled();
    expect(config.agentIntegrations.linear.getClientSecret).not.toHaveBeenCalled();
    expect(config.agentIntegrations.github.getPrivateKey).not.toHaveBeenCalled();
    expect(config.agentIntegrations.slack.getBotToken).not.toHaveBeenCalled();
  });
  it("accepts omitted and independently configured agent integrations", () => {
    const config = valid();
    expect(validateBearMetalConfig({ ...config, agentIntegrations: undefined }).agentIntegrations).toBeUndefined();
    expect(validateBearMetalConfig({ ...config, agentIntegrations: { github: config.agentIntegrations.github } }).agentIntegrations?.github).toBeDefined();
    expect(validateBearMetalConfig({ ...config, agentIntegrations: { linear: config.agentIntegrations.linear } }).agentIntegrations?.linear).toBeDefined();
    expect(validateBearMetalConfig({ ...config, agentIntegrations: { slack: config.agentIntegrations.slack } }).agentIntegrations?.slack).toBeDefined();
  });
  it("validates credentials for each configured agent integration", () => {
    const config = valid();
    expect(() => validateBearMetalConfig({ ...config, agentIntegrations: { ...config.agentIntegrations, slack: {} } })).toThrow("config.agentIntegrations.slack.getBotToken");
  });
  it("validates the optional Slack user authorization hook", () => {
    const config = valid();
    const slack = { notificationChannel: "C1", getBotToken: () => "token" };
    expect(validateBearMetalConfig({ ...config, slack }).slack?.authorizeUser).toBeUndefined();
    expect(validateBearMetalConfig({ ...config, slack: { ...slack, authorizeUser: () => true } }).slack?.authorizeUser).toBeDefined();
    expect(() => validateBearMetalConfig({ ...config, slack: { ...slack, authorizeUser: true } })).toThrow("config.slack.authorizeUser");
  });
  it("rejects incomplete review customization before enabling Slack reviews", () => {
    const slack = { notificationChannel: "C1", getBotToken: () => "token",
      reviews: { context: "Review this proposal", opening: () => "Proposal", reminder: () => "Reminder" } };
    expect(() => validateBearMetalConfig({ ...valid(), slack })).toThrow("config.slack.reviews.decisions");
  });
  it.each(["approve", "revise", "pending", "unknown"])("rejects unsafe follow-up decision %s", followUpDecision => {
    const slack = { notificationChannel: "C1", getBotToken: () => "token",
      reviews: { context: "Review", opening: () => "Proposal", reminder: () => "Reminder",
        decisions: { approve: () => "Approved", revise: () => "Revised" }, followUpDecision } };
    expect(() => validateBearMetalConfig({ ...valid(), slack })).toThrow("followUpDecision");
  });
  it("validates the optional task API settings", () => {
    const config = valid();
    expect(validateBearMetalConfig({ ...config, taskApi: { getSigningSecret: () => "secret" } }).taskApi).toBeDefined();
    expect(() => validateBearMetalConfig({ ...config, taskApi: { getSigningSecret: "secret" } })).toThrow("config.taskApi.getSigningSecret");
  });
  it("validates the optional Slack reaction trigger", () => {
    const config = valid();
    const slack = { notificationChannel: "C1", getBotToken: () => "token" };
    const trigger = { emoji: "bear_paw_seen", linearTeamId: "team-1" };
    expect(validateBearMetalConfig({ ...config, slack: { ...slack, reactionTrigger: trigger } }).slack?.reactionTrigger).toEqual(trigger);
    expect(() => validateBearMetalConfig({ ...config, slack: { ...slack, reactionTrigger: { ...trigger, emoji: ":bear_paw_seen:" } } })).toThrow("without colons");
    expect(() => validateBearMetalConfig({ ...config, slack: { ...slack, reactionTrigger: { emoji: "bear_paw_seen" } } })).toThrow("config.slack.reactionTrigger.linearTeamId");
    expect(() => validateBearMetalConfig({ ...config, slack: { ...slack, reactionTrigger: { ...trigger, linearProjectId: "" } } })).toThrow("config.slack.reactionTrigger.linearProjectId");
  });
  it("accepts a frozen agent Linear config without mutating it", () => {
    const config = valid();
    config.agentIntegrations!.linear = Object.freeze(config.agentIntegrations!.linear!);
    expect(validateBearMetalConfig(config).agentIntegrations!.linear!.oauthScopes).toBeUndefined();
  });
  it("validates the optional GitHub workflow dispatch policy", () => {
    const config = valid();
    const github = config.agentIntegrations!.github as NonNullable<typeof config.agentIntegrations>["github"] & { dispatch?: unknown };
    github.dispatch = { targets: [{ repository: "acme/widgets", workflow: "e2e.yml", refs: ["*"], inputs: { stage: "dev|pr-[0-9]+" } }] };
    expect(validateBearMetalConfig(config).agentIntegrations!.github!.dispatch).toEqual(github.dispatch);
    github.dispatch = { targets: [] };
    expect(() => validateBearMetalConfig(config)).toThrow("config.agentIntegrations.github.dispatch.targets");
    github.dispatch = { targets: [{ repository: "acme/widgets", workflow: "e2e.yml", refs: [] }] };
    expect(() => validateBearMetalConfig(config)).toThrow("config.agentIntegrations.github.dispatch.targets[0].refs");
    github.dispatch = { targets: [{ repository: "acme/widgets", workflow: "e2e.yml", refs: ["*"], inputs: { stage: "pr-(" } }] };
    expect(() => validateBearMetalConfig(config)).toThrow("config.agentIntegrations.github.dispatch.targets[0].inputs.stage must be a valid regular expression");
  });
  it("validates the optional CI deferral timeout", () => {
    expect(validateBearMetalConfig({ ...valid(), ciDeferralMaxMs: 7_200_000 }).ciDeferralMaxMs).toBe(7_200_000);
    expect(() => validateBearMetalConfig({ ...valid(), ciDeferralMaxMs: 0 })).toThrow("config.ciDeferralMaxMs");
  });
  it("validates trace retention overrides", () => {
    expect(validateBearMetalConfig({ ...valid(), traceRetentionDays: 30 }).traceRetentionDays).toBe(30);
    expect(() => validateBearMetalConfig({ ...valid(), traceRetentionDays: 0 })).toThrow("config.traceRetentionDays");
  });
  it("rejects the removed CI retry policy so a deployment cannot silently lose its check exclusions", () => {
    expect(() => validateBearMetalConfig({ ...valid(), shouldRetryCi: vi.fn(() => false) })).toThrow("config.pullRequestFilter.ignoreCheck");
  });
  it("accepts only callable pull-request filter hooks", () => {
    const ignoreCheck = vi.fn(() => false);
    expect(validateBearMetalConfig({ ...valid(), pullRequestFilter: { ignoreCheck } }).pullRequestFilter?.ignoreCheck).toBe(ignoreCheck);
    expect(() => validateBearMetalConfig({ ...valid(), pullRequestFilter: { ignoreComment: true } })).toThrow("config.pullRequestFilter.ignoreComment");
  });

  it("validates the optional anonymous web transport configuration", () => {
    const config = valid();
    config.agentIntegrations!.web = { allowHttp: true };
    expect(validateBearMetalConfig(config).agentIntegrations!.web).toEqual({ allowHttp: true });
    (config.agentIntegrations!.web as { allowHttp?: unknown }).allowHttp = "yes";
    expect(() => validateBearMetalConfig(config)).toThrow("config.agentIntegrations.web.allowHttp");
  });
  it("keeps ambient Bedrock out of the key-based provider registry", () => {
    expect(() => validateBearMetalConfig({ ...valid(), llmProviders: { "amazon-bedrock": {} } })).toThrow("config.llmProviders.amazon-bedrock: unsupported provider");
  });
  it("requires an explicit supported customization shape", () => {
    expect(() => validateTaskCustomization({ llm: { provider: "anthropic", model: "model" }, buildWorkspace() {}, limits: { maxTokens: 0 } })).toThrow("maxTokens");
  });
  it("accepts only known agent tool names", () => {
    const customization = (tools: unknown) => ({ llm: { provider: "anthropic", model: "model" }, buildWorkspace() {}, tools });
    expect(validateTaskCustomization(customization(["read", "commit_changes", "push_for_review"])).tools).toEqual(["read", "commit_changes", "push_for_review"]);
    expect(validateTaskCustomization(customization([])).tools).toEqual([]);
    expect(() => validateTaskCustomization(customization(["read", "rm_rf"]))).toThrow("customizeTask result.tools: unknown tool rm_rf");
    expect(validateTaskCustomization(customization(["read", "mcp.bluebear"])).tools).toEqual(["read", "mcp.bluebear"]);
    expect(() => validateTaskCustomization(customization(["mcp.bad name"]))).toThrow("customizeTask result.tools: unknown tool mcp.bad name");
    expect(() => validateTaskCustomization(customization("read"))).toThrow("customizeTask result.tools must be an array");
    for (const tool of ["edit", "write", "commit_changes"]) {
      expect(() => validateTaskCustomization(customization(["read", tool]))).toThrow(`customizeTask result.tools: ${tool} needs push_for_review, or the workspace is deleted with the changes`);
    }
    for (const tool of ["edit", "write"]) {
      expect(() => validateTaskCustomization(customization(["read", tool, "push_for_review"]))).toThrow(`customizeTask result.tools: ${tool} needs bash or commit_changes to commit the changes`);
      expect(validateTaskCustomization(customization(["read", tool, "bash", "push_for_review"])).tools).toContain(tool);
      expect(validateTaskCustomization(customization(["read", tool, "commit_changes", "push_for_review"])).tools).toContain(tool);
    }
  });
  it("accepts any Bedrock ARN as modelArn and rejects any other use of it", () => {
    const customization = (llm: Record<string, unknown>) => ({ llm, buildWorkspace() {} });
    const model = "us.anthropic.claude-sonnet-5-5";
    for (const arn of [
      "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123def456",
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5",
      "arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/anthropic.claude-sonnet-5-5",
    ]) {
      expect(validateTaskCustomization(customization({ provider: "amazon-bedrock", model, modelArn: arn })).llm.modelArn).toBe(arn);
    }
    expect(() => validateTaskCustomization(customization({ provider: "anthropic", model: "claude-opus-5-5", modelArn: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc" }))).toThrow("customizeTask result.llm.modelArn");
    for (const invalid of ["", "us.anthropic.claude-sonnet-5-5", 7]) {
      expect(() => validateTaskCustomization(customization({ provider: "amazon-bedrock", model, modelArn: invalid }))).toThrow("customizeTask result.llm.modelArn");
    }
  });
  it("rejects empty resolved secrets", async () => await expect(resolveSecret(async () => "", "secret getter")).rejects.toThrow("non-empty"));
});
