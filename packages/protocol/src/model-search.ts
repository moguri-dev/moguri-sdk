import { agentHarnessName, agentHarnessProduct } from "./agent-harness.ts";
import { hostedProvider } from "./hosted-providers.ts";
import { modelLab } from "./model-labs.ts";
import { foldSearchText, searchWords } from "./search.ts";
import type { ModelInfo } from "./index.ts";

/** What a model picker searches besides the display name: model and API IDs, provider, source and AI lab. */
function modelSearchFields(model: ModelInfo, providerName: string | null): string {
  const source = model.source ?? "copilot", lab = modelLab(model);
  return foldSearchText([
    model.id, model.apiModelId, model.providerId, providerName,
    model.synthetic ? null : source === "copilot" ? "GitHub Copilot" : source === "hosted" ? hostedProvider(model.providerId ?? "")?.name : source === "local" ? "local" :
      `${agentHarnessName(source)} ${agentHarnessProduct(source)}`,
    lab.known ? lab.name : null,
  ].filter(Boolean).join("\n"));
}

/**
 * The models that contain every query word, in any order, in their name, IDs, provider, source or AI lab. A name that starts with a
 * word comes first, then a word inside the name, then the other fields; equal matches keep the list's order. A blank query returns
 * the list unchanged. `providerName` adds the label a client shows for the model's provider, such as a local endpoint's own name.
 */
export function searchModels<T extends ModelInfo>(models: readonly T[], query: string, providerName?: (model: T) => string | null | undefined): T[] {
  const words = searchWords(query);
  if (!words.length) return [...models];
  const ranked: Array<{ model: T; rank: number }> = [];
  for (const model of models) {
    const name = foldSearchText(model.name), tokens = name.split(/[^\p{L}\p{N}]+/u), fields = modelSearchFields(model, providerName?.(model) ?? null);
    let rank = 0;
    for (const word of words) {
      const score = name.startsWith(word) ? 0 : tokens.some((token) => token.startsWith(word)) ? 1 : name.includes(word) ? 2 : fields.includes(word) ? 3 : -1;
      if (score < 0) { rank = -1; break; }
      rank += score;
    }
    if (rank >= 0) ranked.push({ model, rank });
  }
  // Array.prototype.sort is stable, so equal ranks keep the caller's order.
  return ranked.sort((a, b) => a.rank - b.rank).map((entry) => entry.model);
}
