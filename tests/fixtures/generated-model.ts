import type { Model } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";

/**
 * The model behind generated Copilot fixtures. It is written out here because picking one from pi-ai's catalogue ties the
 * fixtures' prices, limits and thinking support to every catalogue update. It has no published price and no effort control.
 */
export const generatedCopilotModel: Model<"openai-completions"> = {
  type: "chat", id: "gemini-3.5-flash", name: "Gemini 3.5 Flash", api: "openai-completions", provider: "github-copilot",
  baseUrl: "https://api.individual.githubcopilot.com", reasoning: true, input: ["text", "image"],
  cost: { input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 64000,
  compat: { supportsStrictMode: true, supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
};

/** An ID from pi-ai's current Copilot catalogue, for tests of code that recognizes only catalogue models. */
export const catalogueModelId = githubCopilotProvider().getModels()[0]!.id;
