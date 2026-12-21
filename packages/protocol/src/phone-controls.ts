import type { Controls, Env } from "./controls.ts";
import { parseSlashInput } from "./queued-commands.ts";

/**
 * Protocol 137 (D113). The session options a paired phone may choose for a new session and change on a running one. The service
 * still checks every value: the Env against the allowed-Env policy, the budget against the budget rules and the model against the
 * models on offer. See "Session options" in docs/architecture/phone-gateway.md.
 */
export const PHONE_CONTROL_KEYS = ["env", "modelId", "modelOptions", "preferredThinkingEffort", "budget", "kupoMode"] as const;
export const PHONE_MODEL_OPTION_KEYS = ["thinkingEffort", "contextWindow"] as const;
/** Controls a phone leaves as the computer set them. Autonomy hands out automatic tool approvals, so it is never a phone's choice. */
export const PHONE_LOCKED_CONTROL_KEYS = ["autonomy", "automaticApprovals", "verbosity"] as const;
/** Slash commands a phone cannot send as text, because they change what `PHONE_LOCKED_CONTROL_KEYS` protects. */
export const PHONE_REFUSED_SLASH_COMMANDS = ["yolo", "autonomy"] as const;

const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const within = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const modelOptionsAllowed = (value: unknown) => value === undefined || Boolean(record(value) && within(record(value)!, PHONE_MODEL_OPTION_KEYS));

/** Why a phone may not start a session with these `overrides`, or null when every field is one a phone may choose. */
export function phoneOverridesViolation(overrides: unknown): string | null {
  const values = record(overrides);
  return values && within(values, PHONE_CONTROL_KEYS) && modelOptionsAllowed(values.modelOptions) ? null :
    "A paired phone can choose a new session's model, effort, context window, Kupo mode, Env and budget, but not its autonomy or other defaults.";
}

/**
 * Why a phone may not send `requested` as the controls of a session whose controls are `current`, or null when they differ only in
 * what a phone may choose. `session.configure` carries the whole controls, so send the session's own values for the locked ones.
 */
export function phoneControlsViolation(current: Controls, requested: unknown): string | null {
  const values = record(requested);
  const allowed = values && within(values, [...PHONE_CONTROL_KEYS, ...PHONE_LOCKED_CONTROL_KEYS]) && modelOptionsAllowed(values.modelOptions) &&
    PHONE_LOCKED_CONTROL_KEYS.every((key) => JSON.stringify(values[key]) === JSON.stringify(current[key]));
  return allowed ? null : "A paired phone can change a session's model, effort, context window, Kupo mode, Env and budget. Autonomy and its other controls stay as they are; change them on your computer.";
}

/** Why a phone may not send this prompt text, or null. `/yolo` and `/autonomy` would do what the refused commands do. */
export function phoneSlashViolation(text: unknown): string | null {
  const slash = typeof text === "string" ? parseSlashInput(text) : null;
  return slash && (PHONE_REFUSED_SLASH_COMMANDS as readonly string[]).includes(slash.name) ?
    `A paired phone cannot send /${slash.name}. Change autonomy on your computer.` : null;
}

/**
 * The models a session in `env` can select, from `snapshot.provider.models`: the enabled offerings that are available now. A model's
 * `thinkingLevels` and `modelContextWindows(model)` are its valid efforts and context windows. The service refuses any other choice
 * and never substitutes one.
 */
export const modelsForEnv = <Model extends { environments?: readonly Env[] }>(models: readonly Model[], env: Env): Model[] =>
  models.filter((model) => !model.environments || model.environments.includes(env));
