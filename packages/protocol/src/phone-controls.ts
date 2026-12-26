import type { Controls, Env } from "./controls.ts";
import { parseSlashInput } from "./queued-commands.ts";

/**
 * Protocol 137 (D113). The session options a paired phone may choose for a new session and change on a running one. The service
 * still checks every value: the Env against the allowed-Env policy, the budget against the budget rules and the model against the
 * models on offer. See "Session options" in docs/architecture/phone-gateway.md.
 */
export const PHONE_CONTROL_KEYS = ["env", "modelId", "modelOptions", "ultracode", "preferredThinkingEffort", "budget", "kupoMode"] as const;
export const PHONE_MODEL_OPTION_KEYS = ["thinkingEffort", "contextWindow"] as const;
/** Controls a phone leaves as the computer set them. Autonomy hands out automatic tool approvals, so it is never a phone's choice. */
export const PHONE_LOCKED_CONTROL_KEYS = ["autonomy", "automaticApprovals", "verbosity"] as const;
/** Slash commands a phone cannot send as text, because each does what a refused command does, with where to do it instead. */
export const PHONE_REFUSED_SLASH_COMMANDS = {
  yolo: "Change autonomy on your computer.",
  autonomy: "Change autonomy on your computer.",
  approve: "Answer the approval itself; remembered approvals and creating a repository are approved on your computer.",
} as const;
/** The forms of `/kupo` that only read. The others save profile settings, which a phone never changes. */
const PHONE_KUPO_READS = ["", "status", "history", "decision"];

const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const within = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const modelOptionsAllowed = (value: unknown) => value === undefined || Boolean(record(value) && within(record(value)!, PHONE_MODEL_OPTION_KEYS));

/** Why a phone may not start a session with these `overrides`, or null when every field is one a phone may choose. */
export function phoneOverridesViolation(overrides: unknown): string | null {
  const values = record(overrides);
  return values && within(values, PHONE_CONTROL_KEYS) && modelOptionsAllowed(values.modelOptions) ? null :
    "A paired phone can choose a new session's model, effort, context window, Ultracode, Kupo mode, Env and budget, but not its autonomy or other defaults.";
}

/**
 * Why a phone may not send `requested` as the controls of a session whose controls are `current`, or null when they differ only in
 * what a phone may choose. `session.configure` carries the whole controls, so send the session's own values for the locked ones.
 */
export function phoneControlsViolation(current: Controls, requested: unknown): string | null {
  const values = record(requested);
  const allowed = values && within(values, [...PHONE_CONTROL_KEYS, ...PHONE_LOCKED_CONTROL_KEYS]) && modelOptionsAllowed(values.modelOptions) &&
    PHONE_LOCKED_CONTROL_KEYS.every((key) => JSON.stringify(values[key]) === JSON.stringify(current[key]));
  return allowed ? null : "A paired phone can change a session's model, effort, context window, Ultracode, Kupo mode, Env and budget. Autonomy and its other controls stay as they are; change them on your computer.";
}

/** Why a phone may not send this prompt text, or null. The service runs slash text, so it must not do what the phone's commands cannot. */
export function phoneSlashViolation(text: unknown): string | null {
  const slash = typeof text === "string" ? parseSlashInput(text) : null;
  if (!slash) return null;
  if (slash.name === "kupo" && !PHONE_KUPO_READS.includes(slash.argument)) return "A paired phone cannot change Kupo's settings. Change them on your computer.";
  const instead = Object.entries(PHONE_REFUSED_SLASH_COMMANDS).find(([name]) => name === slash.name)?.[1];
  return instead ? `A paired phone cannot send /${slash.name}. ${instead}` : null;
}

/**
 * The models a session in `env` can select, from `snapshot.provider.models`: the enabled offerings that are available now. A model's
 * `thinkingLevels` and `modelContextWindows(model)` are its valid efforts and context windows. The service refuses any other choice
 * and never substitutes one.
 */
export const modelsForEnv = <Model extends { environments?: readonly Env[] }>(models: readonly Model[], env: Env): Model[] =>
  models.filter((model) => !model.environments || model.environments.includes(env));
