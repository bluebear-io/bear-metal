import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

type SessionModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export function resolveSessionModel(
  runtime: ModelRuntime,
  llm: Readonly<{ provider: string; model: string; modelArn: string | null }>,
): SessionModel {
  let model = runtime.getModel(llm.provider, llm.model);
  // The bundled Pi catalog provides the shared Messages API capabilities for each family.
  if (!model && llm.provider === "anthropic" && (llm.model === "claude-opus-5-6" || llm.model === "claude-sonnet-5-6")) {
    const opus = llm.model === "claude-opus-5-6";
    const family = runtime.getModel("anthropic", opus ? "claude-opus-5-5" : "claude-sonnet-5-5");
    if (!family) throw new Error(`Missing Anthropic model capabilities for ${llm.model}`);
    model = {
      ...family,
      id: llm.model,
      name: opus ? "Claude Opus 5.6" : "Claude Sonnet 5.6",
      cost: { ...family.cost, cacheRead: opus ? 0.2 : 0.1 },
    };
  }
  if (!model) throw new Error(`No model found for provider "${llm.provider}" / model "${llm.model}"`);
  // Bedrock bills and meters the call under the ARN (e.g. a tagged profile); Pi reads the model's
  // capabilities (prompt caching, thinking) from the catalog entry, which an ARN may not name.
  return llm.modelArn ? { ...model, id: llm.modelArn } : model;
}
