import { Type, type Static } from "typebox";
import { ModelOptionsSchema, supportedThinkingEffort, ThinkingEffortSchema, type ModelSelection, type ThinkingEffort } from "./model.ts";
import { SessionBudgetSchema } from "./budgets.ts";
import { VerbositySchema } from "./preferences.ts";
import { KupoModeSchema } from "./kupo-modes.ts";
import { claudeAgentUltracode } from "./claude-agent.ts";

export const ControlsSchema = Type.Object({
  env: Type.Union([Type.Literal("Local"), Type.Literal("Sandbox"), Type.Literal("Remote")]),
  modelId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
  autonomy: Type.Union([Type.Literal("Manual"), Type.Literal("Guided"), Type.Literal("Autopilot"), Type.Literal("Autopilot Max")]),
  automaticApprovals: Type.Optional(Type.Boolean()),
  budget: SessionBudgetSchema,
  modelOptions: Type.Optional(ModelOptionsSchema),
  /**
   * Protocol 141 (D125). Claude Code's Ultracode setting for a Claude Agent chat: Claude plans a workflow of subagents for each
   * substantive task. It is a setting, not an effort level, and only models with `ModelInfo.ultracode` accept `true`.
   */
  ultracode: Type.Optional(Type.Boolean()),
  preferredThinkingEffort: Type.Optional(ThinkingEffortSchema),
  verbosity: Type.Optional(VerbositySchema),
  kupoMode: Type.Optional(KupoModeSchema),
}, { additionalProperties: false });
export type Controls = Static<typeof ControlsSchema>;
export type Autonomy = Controls["autonomy"];
export type Env = Controls["env"];
/** Stored autonomy values in menu order. Display names come from `autonomyLabel`; stored values never change. */
export const autonomyValues = ["Manual", "Guided", "Autopilot", "Autopilot Max"] as const satisfies readonly Autonomy[];
const autonomyLabels: Record<Autonomy, string> = { Manual: "Manual", Guided: "Guided", Autopilot: "Autonomous", "Autopilot Max": "Autopilot" };
/** Display name for a stored autonomy value; any other text is returned unchanged. */
export const autonomyLabel = (value: string): string => Object.hasOwn(autonomyLabels, value) ? autonomyLabels[value as Autonomy] : value;
export const autonomyLabelList: readonly string[] = autonomyValues.map(autonomyLabel);
/** Typed human input: a display name in any case, or the legacy stored name "Autopilot Max". "autopilot" selects "Autopilot Max". */
export function parseAutonomyInput(input: string): Autonomy | null {
  const text = input.trim().replace(/\s+/g, " ").toLowerCase();
  if (text === "autopilot max") return "Autopilot Max";
  return autonomyValues.find((value) => autonomyLabels[value].toLowerCase() === text) ?? null;
}
export const envValues = ["Local", "Sandbox", "Remote"] as const satisfies readonly Env[];
const envLabels: Record<Env, string> = { Local: "Local", Sandbox: "Sandbox", Remote: "Remote host" };
/** Display name for a stored Env value; any other text (for example "unknown") is returned unchanged. */
export const envLabel = (value: string): string => Object.hasOwn(envLabels, value) ? envLabels[value as Env] : value;
export const envLabelList: readonly string[] = envValues.map(envLabel);
/** Typed human input: a display name or stored value in any case, so "Remote host" and "Remote" both select "Remote". */
export function parseEnvInput(input: string): Env | null {
  const text = input.trim().replace(/\s+/g, " ").toLowerCase();
  return envValues.find((value) => value.toLowerCase() === text || envLabels[value].toLowerCase() === text) ?? null;
}
export const ControlDefaultsSchema = Type.Partial(ControlsSchema);
export type ControlDefaults = Static<typeof ControlDefaultsSchema>;
export type DefaultSource = "factory" | "last-used" | "global" | "profile" | "project" | "session";
export interface DefaultsSnapshot {
  sources: Record<Exclude<keyof Controls, "verbosity" | "automaticApprovals" | "preferredThinkingEffort" | "kupoMode" | "ultracode">, DefaultSource> & { verbosity?: DefaultSource; automaticApprovals?: DefaultSource; preferredThinkingEffort?: DefaultSource; kupoMode?: DefaultSource; ultracode?: DefaultSource };
  settingsRevision: number;
  projectRevision: number | null;
}
export interface ResolvedControls { controls: Controls; defaults: DefaultsSnapshot }
export const controlKeys = ["env", "modelId", "autonomy", "automaticApprovals", "budget", "modelOptions", "ultracode", "preferredThinkingEffort", "verbosity", "kupoMode"] as const;
export const factoryControls = (): Controls => ({ env: "Local", modelId: null, autonomy: "Manual", budget: { kind: "unlimited" } });
export const selectAutonomyControls = (controls: Controls, autonomy: Controls["autonomy"]): Controls => ({
  ...controls, autonomy, automaticApprovals: autonomy === "Autopilot" || autonomy === "Autopilot Max",
});
/** Autonomous and Autopilot (stored "Autopilot"/"Autopilot Max") approve tools automatically unless the controls explicitly opt out; unmarked legacy selections count as automatic. */
export const automaticApprovalsEnabled = (controls: Pick<Controls, "autonomy" | "automaticApprovals">): boolean =>
  (controls.autonomy === "Autopilot" || controls.autonomy === "Autopilot Max") && controls.automaticApprovals !== false;
/** Ultracode follows the model: a saved default or an earlier model's choice never reaches a model that lacks it. */
function withoutUnsupportedUltracode(resolved: ResolvedControls): ResolvedControls {
  if (resolved.controls.ultracode === undefined || resolved.defaults.sources.ultracode === "session" || claudeAgentUltracode(resolved.controls.modelId)) return resolved;
  const { ultracode: _, ...controls } = resolved.controls, { ultracode: __, ...sources } = resolved.defaults.sources;
  return { controls, defaults: { ...resolved.defaults, sources } };
}
export function selectModelControls(controls: Controls, model: { id: string; synthetic?: boolean; thinkingLevels?: readonly ThinkingEffort[]; ultracode?: boolean } | null): Controls {
  const preferred = controls.preferredThinkingEffort ?? controls.modelOptions?.thinkingEffort;
  const effort = preferred && model && !model.synthetic ? supportedThinkingEffort(preferred, model.thinkingLevels ?? []) : undefined;
  const { modelOptions: _, preferredThinkingEffort: __, ultracode, ...other } = controls;
  return { ...other, modelId: model?.id ?? null,
    ...(ultracode !== undefined && model?.ultracode ? { ultracode } : {}),
    ...(model?.id === "kupo" && model.synthetic ? { kupoMode: controls.kupoMode ?? "balanced" } : {}),
    ...(effort !== undefined ? { modelOptions: { thinkingEffort: effort } } : {}),
    ...(preferred !== undefined && preferred !== effort ? { preferredThinkingEffort: preferred } : {}) };
}
export function resolveControls(layers: { source: Exclude<DefaultSource, "factory" | "last-used">; values: ControlDefaults }[], revisions: { settingsRevision: number; projectRevision: number | null }, lastModelSelection?: ModelSelection | null): ResolvedControls {
  const controls = factoryControls();
  const sources: DefaultsSnapshot["sources"] = { env: "factory", modelId: "factory", autonomy: "factory", budget: "factory", modelOptions: "factory" };
  for (const layer of layers) {
    Object.assign(controls, structuredClone(layer.values));
    if (Object.hasOwn(layer.values, "autonomy") && !Object.hasOwn(layer.values, "automaticApprovals")) {
      if (layer.values.autonomy === "Autopilot" || layer.values.autonomy === "Autopilot Max") {
        controls.automaticApprovals = true;
        sources.automaticApprovals = layer.source;
      } else { delete controls.automaticApprovals; delete sources.automaticApprovals; }
    }
    for (const key of controlKeys) if (Object.hasOwn(layer.values, key)) sources[key] = layer.source;
  }
  if (sources.modelId === "factory" && lastModelSelection) {
    controls.modelId = lastModelSelection.modelId; sources.modelId = "last-used";
    if (lastModelSelection.modelId === "kupo" && lastModelSelection.kupoMode && sources.kupoMode === undefined) {
      controls.kupoMode = lastModelSelection.kupoMode; sources.kupoMode = "last-used";
    }
    if (sources.modelOptions === "factory" && lastModelSelection.thinkingEffort !== undefined) {
      controls.modelOptions = { thinkingEffort: lastModelSelection.thinkingEffort }; sources.modelOptions = "last-used";
    }
    if ((sources.modelOptions === "factory" || sources.modelOptions === "last-used") &&
      lastModelSelection.preferredThinkingEffort !== undefined && controls.preferredThinkingEffort === undefined) {
      controls.preferredThinkingEffort = lastModelSelection.preferredThinkingEffort; sources.preferredThinkingEffort = "last-used";
    }
  }
  return withoutUnsupportedUltracode({ controls, defaults: { sources, ...revisions } });
}
/**
 * A saved default model (global, profile or project) that is no longer offered falls back to the model,
 * thinking effort and context window of the most recently active chat that still uses an offered model.
 * The snapshot keeps the source "last-used" so clients can offer to make it the new default.
 */
export function fallbackUnavailableDefaultModel(resolved: ResolvedControls, offered: (modelId: string) => boolean,
  recent: readonly { controls: Controls; updatedAt: string }[]): ResolvedControls {
  const source = resolved.defaults.sources.modelId, modelId = resolved.controls.modelId;
  if (!modelId || offered(modelId) || source === "factory" || source === "last-used" || source === "session") return resolved;
  const latest = recent.filter((entry) => entry.controls.modelId && offered(entry.controls.modelId))
    .reduce<{ controls: Controls; updatedAt: string } | null>((best, entry) => !best || entry.updatedAt > best.updatedAt ? entry : best, null);
  const controls = structuredClone(resolved.controls), sources = { ...resolved.defaults.sources };
  delete controls.modelOptions; delete controls.preferredThinkingEffort; delete controls.kupoMode;
  controls.modelId = latest?.controls.modelId ?? null; sources.modelId = latest ? "last-used" : "factory";
  if (latest?.controls.modelOptions) { controls.modelOptions = structuredClone(latest.controls.modelOptions); sources.modelOptions = "last-used"; }
  else if (sources.modelOptions !== "session") sources.modelOptions = "factory";
  if (latest?.controls.preferredThinkingEffort !== undefined) { controls.preferredThinkingEffort = latest.controls.preferredThinkingEffort; sources.preferredThinkingEffort = "last-used"; }
  else delete sources.preferredThinkingEffort;
  if (latest?.controls.kupoMode !== undefined) { controls.kupoMode = latest.controls.kupoMode; sources.kupoMode = "last-used"; }
  else delete sources.kupoMode;
  return withoutUnsupportedUltracode({ controls, defaults: { ...resolved.defaults, sources } });
}
