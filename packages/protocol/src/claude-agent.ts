import { Type, type Static } from "typebox";
import { HOST_PATH } from "./core.ts";
import type { ModelInfo } from "./index.ts";
import { claudeModelFamilies, claudeVersionContextWindow, claudeVersionName, compareModelVersions, parseClaudeModelVersion, type ClaudeModelVersion } from "./claude-models.ts";

/**
 * Claude Agent runs the user's own installed, unmodified Claude Code as an external harness.
 * Claude Code owns its model calls and tool execution; Moguri owns sessions, approvals,
 * cancellation records and history. See docs/architecture/agent-harnesses.md.
 */
export const CLAUDE_AGENT_PROVIDER_ID = "claude-agent";
export const CLAUDE_AGENT_HARNESS = "claude-agent";
export const ClaudeAgentTransportSchema = Type.Union([Type.Literal("sdk"), Type.Literal("stream-json")]);
export type ClaudeAgentTransport = Static<typeof ClaudeAgentTransportSchema>;
export const ClaudeAgentSettingsSchema = Type.Object({
  enabled: Type.Boolean(),
  transport: ClaudeAgentTransportSchema,
  executablePath: Type.Union([Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }), Type.Null()]),
  /** Protocol 145 (D130): update Claude Code by itself when it is outdated. Absent means off. */
  autoUpdate: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type ClaudeAgentSettings = Static<typeof ClaudeAgentSettingsSchema>;
/** Off by default: enabling is the user's explicit consent to run their own Claude Code install. */
export const defaultClaudeAgentSettings = (): ClaudeAgentSettings => ({ enabled: false, transport: "sdk", executablePath: null });

/** Claude Code model aliases always resolve to the account's current model of that tier. */
export const CLAUDE_AGENT_MODELS = [
  { alias: "sonnet", name: "Claude Agent / Sonnet", contextWindow: 200_000, maxTokens: 64_000 },
  { alias: "opus", name: "Claude Agent / Opus", contextWindow: 200_000, maxTokens: 32_000 },
  // `fable` needs a Claude Code version and account that offer Fable; Claude Code reports its own error otherwise.
  { alias: "fable", name: "Claude Agent / Fable", contextWindow: 1_000_000, maxTokens: 64_000 },
  { alias: "haiku", name: "Claude Agent / Haiku", contextWindow: 200_000, maxTokens: 64_000 },
] as const;
export type ClaudeAgentModelAlias = typeof CLAUDE_AGENT_MODELS[number]["alias"];
export const claudeAgentModelId = (alias: ClaudeAgentModelAlias) => `${CLAUDE_AGENT_PROVIDER_ID}.${alias}`;
export function claudeAgentAlias(modelId: string | null | undefined): ClaudeAgentModelAlias | null {
  if (!modelId?.startsWith(`${CLAUDE_AGENT_PROVIDER_ID}.`)) return null;
  return CLAUDE_AGENT_MODELS.find((model) => claudeAgentModelId(model.alias) === modelId)?.alias ?? null;
}
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,114}$/;
/** Protocol 145 (D130): the name `claude --model` gets for a model ID, unchanged: an alias or an exact version. Null for another provider's model. */
export function claudeAgentModelName(modelId: string | null | undefined): string | null {
  const name = modelId?.startsWith(`${CLAUDE_AGENT_PROVIDER_ID}.`) ? modelId.slice(CLAUDE_AGENT_PROVIDER_ID.length + 1) : null;
  return name && MODEL_NAME.test(name) ? name : null;
}
/** Protocol 145 (D130): the exact version a model ID pins, or null for one of the four aliases, which follow the newest version. */
export const claudeAgentPinnedModel = (modelId: string | null | undefined): string | null => claudeAgentAlias(modelId) ? null : claudeAgentModelName(modelId);
/** Protocol 141 (D125): whether this model ID accepts `controls.ultracode`. Every Claude Agent model does; Claude Code itself decides whether the account's model can run it. */
export const claudeAgentUltracode = (modelId: string | null | undefined): boolean => claudeAgentModelName(modelId) !== null;
/** The first Claude Code version that turns Ultracode on from a setting without changing the effort level. */
export const ULTRACODE_CLAUDE_CODE_VERSION = [2, 1, 284] as const;
export const isClaudeAgentModel = (model: Pick<ModelInfo, "id" | "source"> | null | undefined): boolean =>
  Boolean(model && (model.source === "claude-agent" || claudeAgentModelName(model.id)));
export const claudeAgentModelInfo = (alias: ClaudeAgentModelAlias): ModelInfo => {
  const model = CLAUDE_AGENT_MODELS.find((entry) => entry.alias === alias)!;
  return { id: claudeAgentModelId(alias), name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens, imageInput: true, toolInput: true, ultracode: true, family: alias,
    thinkingLevels: [], kupoThinkingLevels: [], providerId: CLAUDE_AGENT_PROVIDER_ID, source: "claude-agent", apiModelId: `${CLAUDE_AGENT_PROVIDER_ID}:${alias}`,
    endpointBoundary: "network", environments: ["Local"] };
};

/** One entry of the model list Claude Code reports, reduced to what Moguri uses. */
export interface ClaudeReportedModel { value: string; resolvedModel: string | null; displayName: string; description: string }
const text = (value: unknown, limit: number) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, limit) : "";
/** Reads `models` of Claude Code's `initialize` answer. Null when it is not a usable list, so the four aliases stay the offer. */
export function parseClaudeModels(value: unknown): ClaudeReportedModel[] | null {
  if (!Array.isArray(value) || value.length > 256) return null;
  const models = value.flatMap((entry: unknown): ClaudeReportedModel[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.value !== "string" || !MODEL_NAME.test(row.value)) return [];
    return [{ value: row.value, resolvedModel: typeof row.resolvedModel === "string" && MODEL_NAME.test(row.resolvedModel) ? row.resolvedModel : null,
      displayName: text(row.displayName, 120), description: text(row.description, 400) }];
  });
  return models.length ? models : null;
}
/** The version a row stands for: its resolved name, its own name, or a version its label spells out, such as "Opus 5.6". */
function reportedVersion(row: ClaudeReportedModel): ClaudeModelVersion | null {
  const exact = parseClaudeModelVersion(row.resolvedModel ?? row.value) ?? parseClaudeModelVersion(row.value);
  if (exact) return exact;
  const alias = row.value.replace(/\[1m\]$/i, ""), family = CLAUDE_AGENT_MODELS.find((model) => model.alias === alias)?.alias ?? CLAUDE_AGENT_MODELS.map((model) => model.alias).join("|");
  const found = new RegExp(`\\b(${family}) (\\d{1,2}(?:\\.\\d{1,2})?)\\b`, "i").exec(`${row.displayName}\n${row.description}`);
  return found ? { family: found[1]!.toLowerCase(), version: found[2]!.split(".").map(Number), date: null, extended: /\[1m\]$/i.test(row.value) } : null;
}
/**
 * Protocol 145 (D130). The Claude Agent models for a list Claude Code reported: each family's newest version first, on its alias when it
 * has one, then exact older versions marked `older`. `offered` is false for an alias the list has nothing for: its ID stays valid, but a
 * picker does not show it. Without a list, exactly the four aliases.
 */
export function claudeAgentModels(reported: readonly ClaudeReportedModel[] | null): { model: ModelInfo; offered: boolean }[] {
  if (!reported) return CLAUDE_AGENT_MODELS.map((model) => ({ model: claudeAgentModelInfo(model.alias), offered: true }));
  const rows = reported.map((row) => ({ row, version: reportedVersion(row) })), covered = new Set<string>();
  const key = (version: ClaudeModelVersion) => `${version.family} ${version.version.join(".")} ${version.date ?? ""} ${claudeVersionContextWindow(version)}`;
  const names = new Set<string>();
  const label = (name: string, value: string) => { const chosen = names.has(name) ? `${name} (${value})` : name; names.add(chosen); return `Claude Agent / ${chosen}`; };
  const aliases = CLAUDE_AGENT_MODELS.map(({ alias }) => {
    const own = rows.find(({ row }) => row.value === alias), family = rows.filter(({ version }) => version?.family === alias);
    // Claude Code may list a family only as its default choice, or only with the 1M window.
    const stand = own ?? family.find(({ row }) => !parseClaudeModelVersion(row.value));
    const version = stand?.version ? { ...stand.version, extended: false } : null, model = claudeAgentModelInfo(alias);
    if (!version) return { model, offered: Boolean(stand) || family.length > 0, version };
    covered.add(key(version)); covered.add(key({ ...version, date: null }));
    const resolved = stand!.row.resolvedModel;
    return { offered: true, version, model: { ...model, name: label(claudeVersionName(version), alias), contextWindow: claudeVersionContextWindow(version), family: alias,
      ...(resolved ? { resolvedModel: resolved.replace(/\[1m\]$/i, "") } : {}) } };
  });
  const exact = rows.filter(({ row, version }) => row.value !== "default" && !CLAUDE_AGENT_MODELS.some((model) => model.alias === row.value) &&
    !(version && covered.has(key(version)))).filter(({ row }, index, all) => all.findIndex((other) => other.row.value === row.value) === index);
  const places = claudeModelFamilies(exact.flatMap(({ version }) => version ? [versionId(version)] : []));
  const others = exact.map(({ row, version }) => {
    const current = version ? aliases.find((entry) => entry.version && entry.model.id === claudeAgentModelId(version.family as ClaudeAgentModelAlias))?.version : null;
    const older = Boolean(version && (current ? compareModelVersions(version.version, current.version) < 0 || compareModelVersions(version.version, current.version) === 0 && Boolean(version.date) :
      places.get(versionId(version))?.older));
    const base = CLAUDE_AGENT_MODELS.find((model) => model.alias === version?.family);
    const model: ModelInfo = { ...claudeAgentModelInfo(base?.alias ?? "opus"), id: `${CLAUDE_AGENT_PROVIDER_ID}.${row.value}`, apiModelId: `${CLAUDE_AGENT_PROVIDER_ID}:${row.value}`,
      name: label(version ? claudeVersionName(version) : row.displayName || row.value, row.value), contextWindow: version ? claudeVersionContextWindow(version) : 200_000,
      ...(version ? { family: version.family } : {}), ...(older ? { older: true } : {}), ...(row.resolvedModel ? { resolvedModel: row.resolvedModel } : {}) };
    return { model, offered: true, version, order: base ? CLAUDE_AGENT_MODELS.indexOf(base) : CLAUDE_AGENT_MODELS.length };
  });
  const older = others.filter((entry) => entry.model.older).sort((a, b) => a.order - b.order || compareModelVersions(b.version!.version, a.version!.version));
  return [...aliases, ...others.filter((entry) => !entry.model.older), ...older].map(({ model, offered }) => ({ model, offered }));
}
const versionId = (model: ClaudeModelVersion) => `claude-${model.family}-${model.version.join("-")}${model.date ? `-${model.date}` : ""}`;

/** Protocol 145 (D130). How the installed Claude Code is updated: by its own updater, or by the package manager that installed it. */
export type ClaudeUpdateMethod = "claude-update" | "homebrew" | "winget" | "manual" | "unknown";
export interface ClaudeUpdateResult {
  outcome: "updated" | "current" | "failed"; from: string; to: string; at: string;
  /** Why it failed, with the end of the updater's own output. Null when it did not. */
  error: string | null;
  automatic: boolean;
}
/** Protocol 151 (D153). Claude Code's own sign-in, started from Moguri. The browser page and the credentials stay between the user and Claude Code. */
export interface ClaudeSignIn {
  /** Claude Code answered that nobody is signed in to the selected account. */
  signedOut: boolean;
  /** Whether `harness.sign_in` can open a browser on this computer. `reason` says why not. */
  available: boolean; reason: string | null;
  running: boolean;
  last: { outcome: "signed_in" | "failed" | "cancelled"; at: string; /** Why it failed. */ error: string | null } | null;
}
/** Protocol 145 (D130). The installed Claude Code, as Moguri last read it. `ModelProvider.installation` of the Claude Agent provider. */
export interface ClaudeInstallation {
  version: string;
  /** The newest version of this install's release channel, or null when it is not known. */
  latest: string | null; channel: "latest" | "stable";
  outdated: boolean;
  /** `reported`: the models are Claude Code's own list. `aliases`: the list could not be read, so only the four aliases are offered. */
  models: "reported" | "aliases"; modelsDiagnostic: string | null;
  update: {
    method: ClaudeUpdateMethod;
    /** The command Moguri runs, or for `manual` the one the user runs. */
    command: string | null;
    /** Whether `harness.update` can run it. `reason` says why not. */
    available: boolean; reason: string | null;
    running: boolean;
    /** Why an update that was asked for, or is due by itself, has not started yet (D139). Absent when none waits. */
    waiting?: { reason: string; automatic: boolean };
    last: ClaudeUpdateResult | null;
  };
  signIn: ClaudeSignIn;
}
const SIGN_IN_REFUSED = /\brun \/login\b|\bclaude auth login\b|\b(?:login|sign-in|session) (?:has |was |is )?(?:expired|refused|revoked)\b|\boauth (?:access |refresh )?(?:session|token)\b[^.\n]{0,80}\b(?:expired|revoked|invalid)\b|\binvalid (?:authentication|bearer) (?:credentials|token)\b|\bnot (?:logged|signed) in\b/i;
/** Whether Claude Code's own words say that its sign-in no longer works. */
export const claudeSignInRefused = (text: string | null | undefined): boolean => Boolean(text && SIGN_IN_REFUSED.test(text));
/**
 * D153. Why the user has to sign in to Claude Code again, or null. `failure` is the error of a Claude Agent chat's last turn and when it
 * happened; a later sign-in answers it.
 */
export function claudeSignInNotice(installation: ClaudeInstallation | null | undefined, failure?: { text: string | null | undefined; at: string } | null): string | null {
  if (!installation) return null;
  const { signedOut, last } = installation.signIn;
  if (signedOut) return "Claude Code is not signed in, so its models can't be used.";
  if (claudeSignInRefused(installation.modelsDiagnostic)) return "Claude Code's sign-in no longer works, so its models couldn't be refreshed.";
  return failure && claudeSignInRefused(failure.text) && !(last?.outcome === "signed_in" && last.at > failure.at) ? "Claude Code's sign-in no longer works, so this chat stopped." : null;
}
/**
 * Why a chat pinned to an exact version cannot start (D139). The service refuses with these words and clients show them before sending.
 * The account is blamed only when Claude Code is known to be up to date.
 */
export function claudeModelRefusal(installation: ClaudeInstallation | null | undefined, pinned: string): string {
  const nothing = "Nothing was started and no other model was used.";
  if (installation?.models !== "reported") return `Claude Code's model list could not be read, so Moguri cannot confirm that it still offers ${pinned}. Press Refresh next to the installed version in Settings, Models, Providers, or choose another model. ${nothing}`;
  const { version, latest, outdated } = installation;
  if (outdated) return `Claude Code ${version} doesn't list ${pinned}. Update to ${latest}, then try again. ${nothing}`;
  if (!latest) return `Claude Code ${version} doesn't list ${pinned}, and the newest version is not known. Check for a Claude Code update or choose another Claude Agent model for this chat. ${nothing}`;
  return `Claude Code no longer offers ${pinned} for your account. Choose another Claude Agent model for this chat. ${nothing}`;
}
/** Set when a saved path names one version of the native installer, which stays on it after every update (D139). `launcher` follows updates. */
export function claudeFixedVersion(path: string | null | undefined): { version: string; launcher: string } | null {
  const found = /^(.*)\/\.local\/share\/claude\/versions\/(?:bundles\/)?(\d+\.\d+\.\d+)(?:@[^/]*\/.+)?$/.exec(path ?? "");
  return found ? { version: found[2]!, launcher: `${found[1]}/.local/bin/claude` } : null;
}
/** The notice for an outdated Claude Code, or null when there is nothing to say. */
export function claudeUpdateNotice(installation: ClaudeInstallation | null | undefined): string | null {
  if (!installation) return null;
  if (installation.update.running) return `Claude Code ${installation.version} is being updated.`;
  if (!installation.outdated) return null;
  return `Claude Code ${installation.version} is outdated; ${installation.latest} is available. ${installation.update.available ? "Update it to get the newest models." :
    [installation.update.reason, installation.update.command ? `Run: ${installation.update.command}` : null].filter(Boolean).join(" ")}`;
}
export const HarnessUpdateCommandSchema = Type.Object({ type: Type.Literal("harness.update"), harness: Type.Literal(CLAUDE_AGENT_HARNESS),
  /**
   * The user was told that Claude Code sessions are open, or that Moguri cannot tell, and wants the update anyway. Needed only for an
   * install whose files are replaced (D139), after `claude_update_sessions` or `claude_update_unlisted`.
   */
  confirmNoSessions: Type.Optional(Type.Literal(true)) }, { additionalProperties: false });
export type HarnessUpdateCommand = Static<typeof HarnessUpdateCommandSchema>;
/** `cancel` ends a sign-in that is waiting for the user, for example after the browser page was closed. */
export const HarnessSignInCommandSchema = Type.Object({ type: Type.Literal("harness.sign_in"), harness: Type.Literal(CLAUDE_AGENT_HARNESS),
  cancel: Type.Optional(Type.Literal(true)) }, { additionalProperties: false });
export type HarnessSignInCommand = Static<typeof HarnessSignInCommandSchema>;
