import type { ModelInfo } from "./index.ts";

export const MAX_FAVORITE_MODELS = 256;
export interface ModelProviderGroup<T> { providerId: string | null; name: string; models: T[] }
export interface StarredModelGroups<T> { starred: T[]; groups: ModelProviderGroup<T>[] }

/**
 * Protocol 141 (D125). The model picker's two parts: `starred` holds the models whose `id` is in `favorites`, and `groups` holds
 * every model under its provider, providers in first-seen order. A starred model is in both, so the provider list stays complete.
 * Each list keeps the order of `models`, so the result of a search stays ranked. `providerName` labels a group; a model without a
 * `providerId` goes to one group with `providerId: null`.
 */
export function starredModelGroups<T extends Pick<ModelInfo, "id" | "providerId">>(models: readonly T[], favorites: readonly string[] | undefined,
  providerName?: (providerId: string | null, model: T) => string | null | undefined): StarredModelGroups<T> {
  const wanted = new Set(favorites), groups = new Map<string | null, ModelProviderGroup<T>>();
  for (const model of models) {
    const providerId = model.providerId ?? null, group = groups.get(providerId);
    if (group) group.models.push(model);
    else groups.set(providerId, { providerId, name: providerName?.(providerId, model) || providerId || "Other", models: [model] });
  }
  return { starred: models.filter((model) => wanted.has(model.id)), groups: [...groups.values()] };
}
