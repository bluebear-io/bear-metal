import { access } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isAgentToolChoice } from "./tools.js";
import type { BearMetalConfig, LlmProvider, SecretGetter, TaskCustomization } from "./types.js";

const ALLOWED_EXTENSIONS = [".js", ".mjs", ".ts", ".mts"] as const;
const PROVIDERS = new Set<LlmProvider>(["anthropic", "openai", "google", "amazon-bedrock"]);
// The workspace is deleted when a task ends, so changes survive only through push_for_review.
const WORKSPACE_CHANGING_TOOLS = ["edit", "write", "commit_changes"];
const KEY_BASED_PROVIDERS = new Set(["anthropic", "openai", "google"]);

export async function loadBearMetalConfig(env: NodeJS.ProcessEnv = process.env): Promise<Readonly<BearMetalConfig>> {
  const configuredPath = env.BEAR_METAL_CONFIG_FILE?.trim();
  if (!configuredPath) throw new Error("Missing required environment variable: BEAR_METAL_CONFIG_FILE");
  const path = isAbsolute(configuredPath) ? configuredPath : resolve(configuredPath);
  if (!ALLOWED_EXTENSIONS.some((extension) => path.endsWith(extension))) {
    throw new Error(`BEAR_METAL_CONFIG_FILE must end in ${ALLOWED_EXTENSIONS.join(", ")}: ${path}`);
  }
  await access(path).catch((cause) => { throw new Error(`Cannot read BEAR_METAL_CONFIG_FILE at ${path}`, { cause }); });
  const imported = await import(pathToFileURL(path).href).catch((cause) => {
    throw new Error(`Failed to import BEAR_METAL_CONFIG_FILE at ${path}`, { cause });
  });
  return validateBearMetalConfig(imported.default);
}

export function validateBearMetalConfig(value: unknown): Readonly<BearMetalConfig> {
  const config = object(value, "config default export");
  const linear = object(config.linear, "config.linear");
  nonEmptyString(linear.clientId, "config.linear.clientId");
  if (linear.oauthScopes !== undefined) nonEmptyString(linear.oauthScopes, "config.linear.oauthScopes");
  callable(linear.getClientSecret, "config.linear.getClientSecret");
  const github = object(config.github, "config.github");
  positiveInteger(github.appId, "config.github.appId");
  positiveInteger(github.installationId, "config.github.installationId");
  callable(github.getPrivateKey, "config.github.getPrivateKey");
  if (config.slack !== undefined) {
    const slack = object(config.slack, "config.slack");
    nonEmptyString(slack.notificationChannel, "config.slack.notificationChannel");
    callable(slack.getBotToken, "config.slack.getBotToken");
    if (slack.getSigningSecret !== undefined) callable(slack.getSigningSecret, "config.slack.getSigningSecret");
    if (slack.authorizeUser !== undefined) callable(slack.authorizeUser, "config.slack.authorizeUser");
    if (slack.reviews !== undefined) {
      const reviews = object(slack.reviews, "config.slack.reviews");
      nonEmptyString(reviews.context, "config.slack.reviews.context");
      for (const name of ["opening", "reminder"]) callable(reviews[name], `config.slack.reviews.${name}`);
      const decisions = object(reviews.decisions, "config.slack.reviews.decisions");
      const names = Object.keys(decisions);
      if (!names.includes("approve") || !names.includes("revise")) {
        throw new Error("config.slack.reviews.decisions requires approve and revise");
      }
      for (const name of names) {
        if (!/^[a-z][a-z0-9_]*$/.test(name) || name === "pending" || name === "discuss") {
          throw new Error(`Invalid review decision: ${name}`);
        }
        callable(decisions[name], `config.slack.reviews.decisions.${name}`);
      }
      const followUp = reviews.followUpDecision;
      if (followUp !== undefined && (!names.includes(followUp) || followUp === "approve" || followUp === "revise")) {
        throw new Error("config.slack.reviews.followUpDecision must name a configured follow-up action");
      }
    }
    if (slack.reactionTrigger !== undefined) {
      const trigger = object(slack.reactionTrigger, "config.slack.reactionTrigger");
      if (!/^[a-z0-9_+'-]+$/.test(nonEmptyString(trigger.emoji, "config.slack.reactionTrigger.emoji"))) {
        throw new Error("config.slack.reactionTrigger.emoji must be an emoji name without colons");
      }
      nonEmptyString(trigger.linearTeamId, "config.slack.reactionTrigger.linearTeamId");
      if (trigger.linearProjectId !== undefined) nonEmptyString(trigger.linearProjectId, "config.slack.reactionTrigger.linearProjectId");
    }
  }
  if (config.taskApi !== undefined) {
    const taskApi = object(config.taskApi, "config.taskApi");
    callable(taskApi.getSigningSecret, "config.taskApi.getSigningSecret");
  }
  if (config.agentIntegrations !== undefined) {
    const agentIntegrations = object(config.agentIntegrations, "config.agentIntegrations");
    if (agentIntegrations.github !== undefined) {
      const agentGithub = object(agentIntegrations.github, "config.agentIntegrations.github");
      positiveInteger(agentGithub.appId, "config.agentIntegrations.github.appId");
      positiveInteger(agentGithub.installationId, "config.agentIntegrations.github.installationId");
      callable(agentGithub.getPrivateKey, "config.agentIntegrations.github.getPrivateKey");
      if (agentGithub.dispatch !== undefined) {
        const dispatch = object(agentGithub.dispatch, "config.agentIntegrations.github.dispatch");
        if (!Array.isArray(dispatch.targets) || dispatch.targets.length === 0) {
          throw new Error("config.agentIntegrations.github.dispatch.targets must be a non-empty array");
        }
        dispatch.targets.forEach((value: unknown, index: number) => {
          const field = `config.agentIntegrations.github.dispatch.targets[${index}]`;
          const target = object(value, field);
          nonEmptyString(target.repository, `${field}.repository`);
          nonEmptyString(target.workflow, `${field}.workflow`);
          nonEmptyStringArray(target.refs, `${field}.refs`);
          if (target.inputs !== undefined) {
            for (const [key, value] of Object.entries(object(target.inputs, `${field}.inputs`))) {
              const pattern = nonEmptyString(value, `${field}.inputs.${key}`);
              try {
                new RegExp(pattern);
              } catch (error) {
                throw new Error(`${field}.inputs.${key} must be a valid regular expression`, { cause: error });
              }
            }
          }
        });
      }
      if (agentGithub.rerun !== undefined) {
        const rerun = object(agentGithub.rerun, "config.agentIntegrations.github.rerun");
        nonEmptyStringArray(rerun.repositories, "config.agentIntegrations.github.rerun.repositories");
        nonEmptyStringArray(rerun.events, "config.agentIntegrations.github.rerun.events");
        if (positiveInteger(rerun.maxRunAttempts, "config.agentIntegrations.github.rerun.maxRunAttempts") < 2) {
          throw new Error("config.agentIntegrations.github.rerun.maxRunAttempts must be at least 2");
        }
      }
    }
    if (agentIntegrations.linear !== undefined) {
      const agentLinear = object(agentIntegrations.linear, "config.agentIntegrations.linear");
      nonEmptyString(agentLinear.clientId, "config.agentIntegrations.linear.clientId");
      if (agentLinear.oauthScopes !== undefined) nonEmptyString(agentLinear.oauthScopes, "config.agentIntegrations.linear.oauthScopes");
      callable(agentLinear.getClientSecret, "config.agentIntegrations.linear.getClientSecret");
    }
    if (agentIntegrations.slack !== undefined) {
      const agentSlack = object(agentIntegrations.slack, "config.agentIntegrations.slack");
      callable(agentSlack.getBotToken, "config.agentIntegrations.slack.getBotToken");
    }
    if (agentIntegrations.web !== undefined) {
      const agentWeb = object(agentIntegrations.web, "config.agentIntegrations.web");
      if (agentWeb.allowHttp !== undefined && typeof agentWeb.allowHttp !== "boolean") {
        throw new Error("config.agentIntegrations.web.allowHttp must be a boolean");
      }
    }
  }
  if (config.database !== undefined) callable(object(config.database, "config.database").getUrl, "config.database.getUrl");
  if (config.maxIterations !== undefined) positiveInteger(config.maxIterations, "config.maxIterations");
  if (config.traceRetentionDays !== undefined) positiveInteger(config.traceRetentionDays, "config.traceRetentionDays");
  if (config.ciDeferralMaxMs !== undefined) positiveInteger(config.ciDeferralMaxMs, "config.ciDeferralMaxMs");
  if ("shouldRetryCi" in config) throw new Error("config.shouldRetryCi was removed: exclude checks with config.pullRequestFilter.ignoreCheck");
  if (config.pullRequestFilter !== undefined) {
    const filter = object(config.pullRequestFilter, "config.pullRequestFilter");
    if (filter.ignoreCheck !== undefined) callable(filter.ignoreCheck, "config.pullRequestFilter.ignoreCheck");
    if (filter.ignoreComment !== undefined) callable(filter.ignoreComment, "config.pullRequestFilter.ignoreComment");
  }
  const registry = object(config.llmProviders, "config.llmProviders");
  for (const [provider, definition] of Object.entries(registry)) {
    if (!KEY_BASED_PROVIDERS.has(provider)) throw new Error(`config.llmProviders.${provider}: unsupported provider`);
    const entry = object(definition, `config.llmProviders.${provider}`);
    callable(entry.getApiKey, `config.llmProviders.${provider}.getApiKey`);
  }
  callable(config.customizeTask, "config.customizeTask");
  return Object.freeze(value as BearMetalConfig);
}

export function validateTaskCustomization(value: unknown): TaskCustomization {
  const customization = object(value, "customizeTask result");
  const llm = object(customization.llm, "customizeTask result.llm");
  nonEmptyString(llm.provider, "customizeTask result.llm.provider");
  if (!PROVIDERS.has(llm.provider as LlmProvider)) throw new Error(`customizeTask result.llm.provider: unsupported provider ${llm.provider}`);
  nonEmptyString(llm.model, "customizeTask result.llm.model");
  if (llm.modelArn !== undefined) {
    if (llm.provider !== "amazon-bedrock") throw new Error("customizeTask result.llm.modelArn is only supported for amazon-bedrock");
    if (!nonEmptyString(llm.modelArn, "customizeTask result.llm.modelArn").startsWith("arn:")) {
      throw new Error("customizeTask result.llm.modelArn must be an ARN");
    }
  }
  if (llm.getApiKey !== undefined) {
    if (llm.provider === "amazon-bedrock") throw new Error("customizeTask result.llm.getApiKey is not supported for amazon-bedrock");
    callable(llm.getApiKey, "customizeTask result.llm.getApiKey");
  }
  callable(customization.buildWorkspace, "customizeTask result.buildWorkspace");
  if (customization.additionalSystemPrompt !== undefined && customization.additionalSystemPrompt !== null && typeof customization.additionalSystemPrompt !== "string") {
    throw new Error("customizeTask result.additionalSystemPrompt must be a string or null");
  }
  if (customization.limits !== undefined) {
    const limits = object(customization.limits, "customizeTask result.limits");
    if (limits.maxDurationMs !== undefined) positiveInteger(limits.maxDurationMs, "customizeTask result.limits.maxDurationMs");
    if (limits.maxTokens !== undefined) positiveInteger(limits.maxTokens, "customizeTask result.limits.maxTokens");
  }
  if (customization.ticketLabels !== undefined) stringArray(customization.ticketLabels, "customizeTask result.ticketLabels");
  if (customization.pullRequestLabels !== undefined) stringArray(customization.pullRequestLabels, "customizeTask result.pullRequestLabels");
  if (customization.tools !== undefined) {
    const tools = stringArray(customization.tools, "customizeTask result.tools");
    const unknown = tools.find((tool) => !isAgentToolChoice(tool));
    if (unknown !== undefined) throw new Error(`customizeTask result.tools: unknown tool ${unknown}`);
    const changing = tools.find((tool) => WORKSPACE_CHANGING_TOOLS.includes(tool));
    if (changing !== undefined && !tools.includes("push_for_review")) {
      throw new Error(`customizeTask result.tools: ${changing} needs push_for_review, or the workspace is deleted with the changes`);
    }
    const editing = tools.find((tool) => tool === "edit" || tool === "write");
    if (editing !== undefined && !tools.includes("bash") && !tools.includes("commit_changes")) {
      throw new Error(`customizeTask result.tools: ${editing} needs bash or commit_changes to commit the changes`);
    }
  }
  return value as TaskCustomization;
}

export async function resolveSecret(getter: SecretGetter, field: string): Promise<string> {
  const value = await getter();
  return nonEmptyString(value, field);
}

function object(value: unknown, field: string): Record<string, any> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, any>;
}
function callable(value: unknown, field: string): asserts value is (...args: any[]) => any {
  if (typeof value !== "function") throw new Error(`${field} must be a function`);
}
function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${field} must be a non-empty string`);
  return value;
}
function positiveInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) <= 0) throw new Error(`${field} must be a positive integer`);
  return value as number;
}
function nonEmptyStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${field} must be a non-empty array`);
  for (const [index, entry] of value.entries()) nonEmptyString(entry, `${field}[${index}]`);
  return value as string[];
}
function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  for (const [index, entry] of value.entries()) nonEmptyString(entry, `${field}[${index}]`);
  return value as string[];
}
