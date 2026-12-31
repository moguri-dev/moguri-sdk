import { Type, type Static } from "typebox";
import type { ModelInfo, ProviderState } from "./index.ts";
import { MoguriError } from "./core.ts";
import { LocalRuntimeConfigurationSchema, ModelRequirementsSchema } from "./model-readiness.ts";
import type { HostedAccountState } from "./hosted-providers.ts";
import type { ClaudeInstallation } from "./claude-agent.ts";
import { KUPO_MODEL_ID, type ModelPrice } from "@moguri-dev/decision/shared";
export type { ModelPrice };

const providerId = Type.String({ minLength: 1, maxLength: 128 });
const modelKey = Type.String({ minLength: 1, maxLength: 200 });
export const ModelPreferencesSchema = Type.Object({
  disabledProviders: Type.Array(providerId, { maxItems: 32, uniqueItems: true }),
  disabledModels: Type.Array(modelKey, { maxItems: 1024, uniqueItems: true }),
  /** Protocol 141 (D125): single offerings (`ModelInfo.id`) turned off while the upstream model stays on for its other providers. */
  disabledOfferings: Type.Optional(Type.Array(providerId, { maxItems: 1024, uniqueItems: true })),
  /** Protocol 141 (D125): the preferred source of an upstream model for uses that name no provider. Every enabled offering stays selectable. */
  sources: Type.Array(Type.Object({ apiModelId: modelKey, modelId: providerId }, { additionalProperties: false }), { maxItems: 1024 }),
}, { additionalProperties: false });
export type ModelPreferences = Static<typeof ModelPreferencesSchema>;
export const defaultModelPreferences = (): ModelPreferences => ({ disabledProviders: [], disabledModels: [], sources: [] });
export const ModelPreferenceCommandSchema = Type.Union([
  Type.Object({ type: Type.Literal("models.provider.set"), providerId, enabled: Type.Boolean(), expectedRevision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  /** With `modelId` (protocol 141, D125) only that one offering of the upstream model is turned on or off. */
  Type.Object({ type: Type.Literal("models.model.set"), apiModelId: modelKey, modelId: Type.Optional(providerId), enabled: Type.Boolean(), expectedRevision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("models.source.select"), apiModelId: modelKey, modelId: providerId, expectedRevision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  /** Protocol 141 (D125): star or unstar one `ModelInfo.id` in `settings.favoriteModels`. */
  Type.Object({ type: Type.Literal("models.favorite.set"), modelId: providerId, favorite: Type.Boolean(), expectedRevision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
]);

export const LocalEndpointSchema = Type.Object({
  id: Type.String({ pattern: "^[a-z][a-z0-9-]{0,47}$" }),
  name: Type.String({ minLength: 1, maxLength: 100 }),
  enabled: Type.Boolean(),
  baseUrl: Type.String({ minLength: 1, maxLength: 2048 }),
  /** `header` sends the stored key in `authHeader` (for example `x-api-key` or `api-key`) instead of `Authorization: Bearer`. */
  auth: Type.Union([Type.Literal("none"), Type.Literal("bearer"), Type.Literal("header")]),
  authHeader: Type.Optional(Type.String({ pattern: "^[A-Za-z][A-Za-z0-9-]{0,63}$" })),
  /** Plain, non-secret request headers a gateway requires. Credentials always use `auth` and the secret backend. */
  headers: Type.Optional(Type.Record(Type.String({ pattern: "^[A-Za-z][A-Za-z0-9-]{0,63}$" }), Type.String({ maxLength: 1024, pattern: "^[\\x20-\\x7e]*$" }), { maxProperties: 16, additionalProperties: false })),
  /** False skips `GET /models` for endpoints that only serve explicitly configured model IDs. */
  discovery: Type.Optional(Type.Boolean()),
  runtime: Type.Optional(LocalRuntimeConfigurationSchema),
  models: Type.Array(Type.Object({
    id: Type.String({ minLength: 1, maxLength: 200 }),
    name: Type.String({ minLength: 1, maxLength: 160 }),
    contextWindow: Type.Integer({ minimum: 8192, maximum: 10_000_000 }),
    maxTokens: Type.Integer({ minimum: 64, maximum: 262144 }),
    imageInput: Type.Boolean(),
    toolInput: Type.Optional(Type.Boolean()),
    requirements: Type.Optional(ModelRequirementsSchema),
  }, { additionalProperties: false }), { minItems: 1, maxItems: 32 }),
}, { additionalProperties: false });
export type LocalEndpoint = Static<typeof LocalEndpointSchema>;
export interface ProviderConnection {
  id: string; name: string; source: "copilot" | "local" | "hosted" | "claude-agent" | "codex-agent" | "antigravity-agent" | "gemini-agent";
  status: "disconnected" | "connecting" | "connected" | "error";
  diagnostic: string | null;
}
export interface ModelProvider extends ProviderConnection {
  enabled: boolean; scope: "copilot" | "local" | "remote" | "agent" | "hosted"; endpointId: string | null;
  account?: HostedAccountState;
  /** Protocol 145 (D130): the installed Claude Code, on the Claude Agent provider once it was checked. */
  installation?: ClaudeInstallation;
}
export interface ModelOffering {
  model: ModelInfo; available: boolean; price?: ModelPrice;
  /** Protocol 141 (D125): this one offering is turned off in the profile (`modelPreferences.disabledOfferings`). */
  disabled?: boolean;
}
export interface ModelCatalogueEntry {
  apiModelId: string; name: string; enabled: boolean;
  /**
   * Protocol 141 (D125): the preferred source, used when something names this upstream model without a provider. It is the
   * stored `modelPreferences.sources` choice while that offering is usable, else the first usable offering in catalogue
   * order, else null. Every usable offering is selectable by its own ID whichever one is preferred.
   */
  sourceModelId: string | null;
  offerings: ModelOffering[];
  /** Why no offering is usable, or null. */
  diagnostic: string | null;
}
export interface ModelCatalogue { providers: ModelProvider[]; models: ModelCatalogueEntry[] }
const usableOfferings = (catalogue: ModelCatalogue, entry: ModelCatalogueEntry): ModelOffering[] => !entry.enabled ? [] :
  entry.offerings.filter((offering) => !offering.disabled && offering.available &&
    catalogue.providers.some((provider) => provider.id === offering.model.providerId && provider.enabled));
export function modelCatalogue(providers: ModelProvider[], offerings: ModelOffering[], preferences: ModelPreferences): ModelCatalogue {
  const grouped = new Map<string, ModelOffering[]>(), catalogue: ModelCatalogue = { providers, models: [] };
  for (const { disabled: _, ...offering } of offerings) {
    const key = offering.model.apiModelId ?? offering.model.id;
    grouped.set(key, [...grouped.get(key) ?? [], preferences.disabledOfferings?.includes(offering.model.id) ? { ...offering, disabled: true } : offering]);
  }
  for (const [apiModelId, variants] of grouped) {
    const enabled = !preferences.disabledModels.includes(apiModelId), choice = preferences.sources.find((source) => source.apiModelId === apiModelId);
    const entry: ModelCatalogueEntry = { apiModelId, name: variants[0]!.model.name, enabled, sourceModelId: null, offerings: variants, diagnostic: null };
    const usable = usableOfferings(catalogue, entry), preferred = usable.find((offering) => offering.model.id === choice?.modelId) ?? usable[0];
    catalogue.models.push({ ...entry, name: preferred?.model.name ?? entry.name, sourceModelId: preferred?.model.id ?? null,
      diagnostic: !enabled ? "Disabled in this profile." : preferred ? null : "No enabled provider offers this model right now." });
  }
  return catalogue;
}
/** Every usable offering as its own selectable model. Offerings of one upstream model stay together, the preferred source first. */
export function selectableModels(catalogue: ModelCatalogue): ModelInfo[] {
  return catalogue.models.flatMap((entry) => usableOfferings(catalogue, entry)
    .sort((a, b) => Number(b.model.id === entry.sourceModelId) - Number(a.model.id === entry.sourceModelId)).map((offering) => offering.model));
}
/**
 * The models a pool or count works on (Kupo): every offering `named` lists, and for an upstream model with none named its
 * first listed offering, which `snapshot.provider.models` makes the preferred source. So one upstream model counts once
 * unless the user named several of its offerings on purpose.
 */
export function oneSourcePerModel<T extends Pick<ModelInfo, "id" | "apiModelId" | "synthetic">>(models: readonly T[], named: readonly (string | null | undefined)[] = []): T[] {
  const key = (model: T) => model.apiModelId ?? model.id, picked = new Set(models.filter((model) => named.includes(model.id)).map(key)), seen = new Set<string>();
  return models.filter((model) => {
    if (model.synthetic || named.includes(model.id)) return true;
    if (picked.has(key(model)) || seen.has(key(model))) return false;
    seen.add(key(model)); return true;
  });
}
export interface ModelProviderChoice {
  apiModelId: string; name: string; preferredModelId: string;
  offerings: Array<{ modelId: string; providerId: string; providerName: string; preferred: boolean }>;
}
/** For a picker: each upstream model that two or more enabled providers offer now, with the offering ID to store for each provider. */
export function modelProviderChoices(catalogue: ModelCatalogue): ModelProviderChoice[] {
  return catalogue.models.flatMap((entry) => {
    const usable = usableOfferings(catalogue, entry);
    return usable.length < 2 || entry.sourceModelId === null ? [] : [{ apiModelId: entry.apiModelId, name: entry.name, preferredModelId: entry.sourceModelId,
      offerings: usable.map(({ model }) => ({ modelId: model.id, providerId: model.providerId ?? model.id,
        providerName: catalogue.providers.find((provider) => provider.id === model.providerId)?.name ?? model.providerId ?? model.id, preferred: model.id === entry.sourceModelId })) }];
  });
}
/**
 * The model a bare ID means: an offering's own ID names exactly that offering; an upstream ID names its preferred source.
 * Null when the ID is neither, or the upstream model has no usable offering.
 */
export function preferredModelSource(catalogue: ModelCatalogue | undefined, models: readonly ModelInfo[], modelId: string): ModelInfo | null {
  const exact = models.find((model) => model.id === modelId);
  if (exact || catalogue?.models.some((entry) => entry.offerings.some((offering) => offering.model.id === modelId))) return exact ?? null;
  const preferred = catalogue?.models.find((entry) => entry.apiModelId === modelId)?.sourceModelId;
  return models.find((model) => model.id === preferred) ?? null;
}
export function validateModelPreferences(preferences: ModelPreferences): void {
  if (new Set(preferences.sources.map((entry) => entry.apiModelId)).size !== preferences.sources.length) throw new MoguriError("model_source", "Choose at most one source for each exact upstream model ID.");
  if (preferences.sources.some((entry) => entry.modelId === "kupo") || preferences.disabledOfferings?.includes("kupo")) throw new MoguriError("model_source", "Kupo is controlled by its routing policy, not a concrete provider preference.");
}
/** Where a saved model's problem is solved: the `models` list or the `providers` list in Settings, Models. */
export interface SavedModelProblem {
  reason: "model-off" | "provider-off" | "disconnected" | "checking" | "not-offered";
  message: string; setting: "models" | "providers" | null; providerId: string | null;
}
/**
 * Why a chat's saved model can't be used now, or null when it can (D143). The service refuses with these words and every client shows
 * them, so nobody has to guess between a switch in Settings, a sign-in and a model that is gone. Kupo reports its own diagnostics.
 */
export function savedModelProblem(state: Pick<ProviderState, "status" | "models" | "diagnostic" | "catalogue">, modelId: string | null | undefined): SavedModelProblem | null {
  if (!modelId || modelId === KUPO_MODEL_ID || state.models.some((model) => model.id === modelId)) return null;
  const catalogue = state.catalogue, entry = catalogue?.models.find((value) => value.offerings.some((offering) => offering.model.id === modelId));
  const offering = entry?.offerings.find((value) => value.model.id === modelId), providers = catalogue?.providers ?? [];
  const provider = offering ? providers.find((value) => value.id === offering.model.providerId) :
    providers.filter((value) => modelId.startsWith(`${value.id}.`)).sort((a, b) => b.id.length - a.id.length)[0] ??
    (/^(hosted|local)\./.test(modelId) ? undefined : providers.find((value) => value.scope === "copilot"));
  const name = offering?.model.name ?? modelId, providerName = provider?.name ?? "Its provider", providerId = provider?.id ?? null;
  const problem = (reason: SavedModelProblem["reason"], setting: SavedModelProblem["setting"], message: string): SavedModelProblem => ({ reason, message, setting, providerId });
  const status = provider?.status ?? (catalogue ? "disconnected" : state.status);
  if (provider && !provider.enabled) return problem("provider-off", "providers", `${providerName} is turned off in Settings, so ${name} can't be used. Turn ${providerName} on or choose another model.`);
  if (entry && !entry.enabled) return problem("model-off", "models", `${name} is turned off in Settings. Turn it on or choose another model.`);
  if (offering?.disabled) return problem("model-off", "models", `${name} from ${providerName} is turned off in Settings. Turn it on or choose another model.`);
  if (status === "connecting") return problem("checking", null, `Still checking whether ${provider ? providerName : "a provider"} offers ${name}. This updates by itself.`);
  if (status !== "connected") {
    const why = (provider ? provider.diagnostic : state.diagnostic)?.trim();
    return problem("disconnected", "providers", `${providerName} is not connected, so ${name} can't be used${why ? `: ${why}${/[.!?]$/.test(why) ? "" : "."}` : "."} Connect it or choose another model.`);
  }
  return problem("not-offered", null, `${providerName} no longer offers ${name}. Choose another model.`);
}
