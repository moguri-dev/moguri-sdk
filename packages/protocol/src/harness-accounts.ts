import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { agentHarnessOf, agentHarnessProduct, type AgentHarness } from "./agent-harness.ts";
import { MoguriError } from "./core.ts";
import { DEFAULT_PLAN_WARNING_PERCENT, describePlanWindow, planRelevantWindow, planWarnings, planWindowLabel, planWindowUsed, type PlanSubscription, type PlanWindow } from "./plan-usage.ts";
import type { ModelInfo, Session, Snapshot } from "./index.ts";

/**
 * Protocol 144 (D128). Several signed-in accounts of one agent harness in a profile. An account is a named configuration directory that
 * Moguri owns inside the profile's own state folder and passes to the harness through the harness's documented variable. The harness
 * signs in to it and reads it by itself: Moguri never reads, copies or moves a credential. The harness's usual location is the
 * `default` account and is never moved. See docs/architecture/harness-accounts.md.
 */
export const HARNESS_ACCOUNTS_SCHEMA = "harness_accounts_schema";
export const ACCOUNT_HARNESSES = ["claude-agent", "codex-agent", "antigravity-agent", "gemini-agent", "github-copilot"] as const;
export type AccountHarness = typeof ACCOUNT_HARNESSES[number];
export const DEFAULT_ACCOUNT_ID = "default";
export const MAX_HARNESS_ACCOUNTS = 8;
export interface HarnessAccountSupport {
  name: string;
  /** True when a second account can exist beside the first through a mechanism the harness documents. */
  multiple: boolean;
  /** The documented variable that names the account's configuration directory. */
  variable: string | null;
  /** The harness's own sign-in command, run by the user in their terminal with `variable` set. */
  signIn: string | null;
  /** How several accounts work, or why this harness has one. */
  reason: string;
}
export const HARNESS_ACCOUNT_SUPPORT = {
  "claude-agent": { name: "Claude", multiple: true, variable: "CLAUDE_CONFIG_DIR", signIn: "claude auth login",
    reason: "Claude Code keeps the settings, history and sign-in of each configuration directory apart (CLAUDE_CONFIG_DIR)." },
  "codex-agent": { name: "Codex", multiple: true, variable: "CODEX_HOME", signIn: "codex login",
    reason: "Codex keeps its local state under CODEX_HOME, and its sign-in too when it stores credentials in a file (cli_auth_credentials_store = \"file\")." },
  "antigravity-agent": { name: "Antigravity", multiple: false, variable: null, signIn: null,
    reason: "Antigravity CLI documents no way to keep a second sign-in beside the first, so it has one account." },
  "gemini-agent": { name: "Gemini CLI", multiple: false, variable: null, signIn: null,
    reason: "Gemini CLI documents GEMINI_CLI_HOME for its configuration, but not that a Google sign-in stays apart per directory, so it has one account." },
  "github-copilot": { name: "GitHub Copilot", multiple: false, variable: null, signIn: null,
    reason: "Moguri keeps one GitHub Copilot sign-in per profile in the secret backend." },
} as const satisfies Record<AccountHarness, HarnessAccountSupport>;
export type MultiAccountHarness = { [K in AccountHarness]: typeof HARNESS_ACCOUNT_SUPPORT[K]["multiple"] extends true ? K : never }[AccountHarness];
export const isAccountHarness = (value: unknown): value is AccountHarness => (ACCOUNT_HARNESSES as readonly unknown[]).includes(value);
export const supportsSeveralAccounts = (harness: AccountHarness): harness is MultiAccountHarness => HARNESS_ACCOUNT_SUPPORT[harness].multiple;

const accountId = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" });
const label = Type.String({ minLength: 1, maxLength: 60 });
const harness = Type.Union([Type.Literal("claude-agent"), Type.Literal("codex-agent"), Type.Literal("antigravity-agent"), Type.Literal("gemini-agent"), Type.Literal("github-copilot")]);
const revision = Type.Integer({ minimum: 0 });
const instant = Type.String({ minLength: 20, maxLength: 32 });
export const StoredHarnessAccountSchema = Type.Object({ id: accountId, harness, label, createdAt: instant }, { additionalProperties: false });
export type StoredHarnessAccount = Static<typeof StoredHarnessAccountSchema>;
/** The profile's durable account list. Sign-in state and usage are never stored: the harness reports them. */
export const HarnessAccountsStateSchema = Type.Object({
  revision,
  accounts: Type.Array(StoredHarnessAccountSchema, { maxItems: MAX_HARNESS_ACCOUNTS * ACCOUNT_HARNESSES.length }),
  /** The account new turns use, per harness. A harness without an entry uses `default`. */
  active: Type.Record(Type.String({ maxLength: 32 }), accountId),
  /** The user's own names for default accounts. */
  defaultLabels: Type.Record(Type.String({ maxLength: 32 }), label),
}, { additionalProperties: false });
export type HarnessAccountsState = Static<typeof HarnessAccountsStateSchema>;
export const HarnessAccountChangeSchema = Type.Object({
  kind: Type.Union([Type.Literal("added"), Type.Literal("renamed"), Type.Literal("removed"), Type.Literal("selected")]), harness, accountId,
}, { additionalProperties: false });
export type HarnessAccountChange = Static<typeof HarnessAccountChangeSchema>;
export interface HarnessAccountEventPayloads {
  "harness.accounts_changed": { state: HarnessAccountsState; change: HarnessAccountChange };
}
export const harnessAccountEventTypes = ["harness.accounts_changed"] as const;
export const emptyHarnessAccounts = (): HarnessAccountsState => ({ revision: 0, accounts: [], active: {}, defaultLabels: {} });
export const activeHarnessAccount = (state: HarnessAccountsState | undefined, value: AccountHarness): string => state?.active[value] ?? DEFAULT_ACCOUNT_ID;
/** A usable account name, or why it is not one. */
export function harnessAccountLabelViolation(value: string): string | null {
  return value !== value.trim() || !value || value.length > 60 || !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value) ?
    "Use an account name of 1 to 60 characters without control characters or surrounding spaces." : null;
}
/** Validates a recorded account list against the one before it. */
export function projectHarnessAccounts(previous: HarnessAccountsState | undefined, state: unknown, change: unknown): HarnessAccountsState {
  const before = previous ?? emptyHarnessAccounts(), corrupt = () => new MoguriError("harness_accounts_corrupt", "A harness account record lost its exact revision, owner or account. State was preserved.", 409);
  if (!Value.Check(HarnessAccountsStateSchema, state) || !Value.Check(HarnessAccountChangeSchema, change) || state.revision !== before.revision + 1) throw corrupt();
  const keys = new Set<string>(), exists = (name: string, id: string) => id === DEFAULT_ACCOUNT_ID || keys.has(`${name}/${id}`);
  for (const account of state.accounts) {
    const key = `${account.harness}/${account.id}`;
    if (account.id === DEFAULT_ACCOUNT_ID || keys.has(key) || !supportsSeveralAccounts(account.harness) || harnessAccountLabelViolation(account.label) ||
      !Number.isFinite(Date.parse(account.createdAt))) throw corrupt();
    keys.add(key);
  }
  for (const name of ACCOUNT_HARNESSES) if (state.accounts.filter((account) => account.harness === name).length > MAX_HARNESS_ACCOUNTS - 1) throw corrupt();
  for (const [name, id] of Object.entries(state.active)) if (!isAccountHarness(name) || !exists(name, id)) throw corrupt();
  for (const [name, value] of Object.entries(state.defaultLabels)) if (!isAccountHarness(name) || harnessAccountLabelViolation(value)) throw corrupt();
  if (change.kind !== "removed" && !exists(change.harness, change.accountId)) throw corrupt();
  return structuredClone(state);
}

export const HarnessAccountCommandSchema = Type.Union([
  /** Creates the account's empty directory. The user then signs in with the harness's own command, which the account's `signIn` names. */
  Type.Object({ type: Type.Literal("harness.account.add"), harness, label, expectedRevision: revision }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("harness.account.rename"), harness, accountId, label, expectedRevision: revision }, { additionalProperties: false }),
  /** Deletes the account's Moguri-owned directory. `confirmAccountId` repeats the exact account ID; the default account is never removed. */
  Type.Object({ type: Type.Literal("harness.account.remove"), harness, accountId, confirmAccountId: accountId, expectedRevision: revision }, { additionalProperties: false }),
  /** The account new turns of this harness use. A running turn keeps the account it started with. */
  Type.Object({ type: Type.Literal("harness.account.select"), harness, accountId, expectedRevision: revision }, { additionalProperties: false }),
  /** Asks each account's harness for its sign-in state again, for example after the user signed in. No model call. */
  Type.Object({ type: Type.Literal("harness.account.refresh"), harness: Type.Optional(harness) }, { additionalProperties: false }),
  /** Continues a chat that stopped at a usage limit on an alternative `limitAlternatives` offers. Never sent by Moguri itself. */
  Type.Object({ type: Type.Literal("session.limit.switch"), sessionId: Type.String({ minLength: 1, maxLength: 128 }),
    alternative: Type.Union([
      Type.Object({ kind: Type.Literal("account"), accountId }, { additionalProperties: false }),
      Type.Object({ kind: Type.Literal("model"), modelId: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
    ]) }, { additionalProperties: false }),
]);
export type HarnessAccountCommand = Static<typeof HarnessAccountCommandSchema>;
export const isHarnessAccountCommand = (command: { type: string }): command is HarnessAccountCommand =>
  command.type.startsWith("harness.account.") || command.type === "session.limit.switch";

/** A paired phone may read accounts and usage and pick an offered alternative for a stopped chat. It never adds, removes or signs in an account. */
export const PHONE_ACCOUNT_COMMAND_TYPES = ["session.limit.switch"] as const;
export function phoneAccountCommandViolation(command: { type: string } & Record<string, unknown>): string | null {
  if (command.type !== "session.limit.switch") return null;
  return Object.keys(command).some((key) => !["type", "sessionId", "alternative"].includes(key)) ?
    "A paired phone can continue a stopped chat on an offered account or model, but cannot add other fields." : null;
}

/** As the harness reports it. `checking` while a status probe runs; `unknown` when the harness could not be asked. */
export type HarnessSignInState = "signed_in" | "signed_out" | "checking" | "unknown";
export interface HarnessAccount {
  id: string;
  harness: AccountHarness;
  label: string;
  kind: "default" | "managed";
  signedIn: HarnessSignInState;
  /** The plan or sign-in kind the harness reported, for example "max". Never a token; the account's address is not kept. */
  identity: string | null;
  /** Null for the default account, which Moguri did not create. */
  createdAt: string | null;
  active: boolean;
  /** When the harness last reported `signedIn`. */
  checkedAt: string | null;
  /** Why the state is unknown or signed out. */
  diagnostic: string | null;
  /** For a managed account: the harness's own sign-in command and the variable that points it at this account's directory. */
  signIn?: { command: string; variable: string; directory: string };
}
export interface HarnessAccountGroup extends HarnessAccountSupport { harness: AccountHarness; activeAccountId: string; accounts: HarnessAccount[] }
export interface HarnessAccountsView { revision: number; harnesses: HarnessAccountGroup[] }
type AccountsSnapshot = Pick<Snapshot, "harnessAccounts" | "planUsage" | "planUsageAccounts">;

/** "Work (max)", or the name alone when the harness reported no plan. */
export const harnessAccountLabel = (account: Pick<HarnessAccount, "label" | "identity">): string => account.identity ? `${account.label} (${account.identity})` : account.label;
/** The plan usage of one account. The existing `planUsage` entry is the active account's. */
export function accountPlanUsage(snapshot: AccountsSnapshot, value: AccountHarness, id: string): PlanSubscription | null {
  return snapshot.planUsageAccounts?.find((entry) => entry.id === value && (entry.accountId ?? DEFAULT_ACCOUNT_ID) === id) ??
    snapshot.planUsage?.find((entry) => entry.id === value && (entry.accountId ?? activeHarnessAccountOf(snapshot, value)) === id) ?? null;
}
const activeHarnessAccountOf = (snapshot: AccountsSnapshot, value: AccountHarness) =>
  snapshot.harnessAccounts?.harnesses.find((group) => group.harness === value)?.activeAccountId ?? DEFAULT_ACCOUNT_ID;
/** Limits that still stop this account's whole plan, or the given model. */
export function planBlockingWindows(subscription: PlanSubscription | null, modelId: string | null, now: number): PlanWindow[] {
  const model = modelId?.toLowerCase() ?? "";
  return (subscription?.windows ?? []).filter((window) => (window.model === null || model.includes(window.model.toLowerCase())) &&
    (planWindowUsed(window, now) ?? -1) >= 100);
}
export interface AccountUsageRow {
  harness: AccountHarness; name: string; account: HarnessAccount; label: string;
  usage: PlanSubscription | null;
  /** "5-hour limit: 42% used", the first line of a text report, or "Unknown". */
  summary: string;
  /** Limits at or past the warning threshold on this account. */
  warnings: PlanWindow[];
  /** Where the values come from, and when they were last read. */
  source: string | null;
  checkedAt: string | null;
}
/** One row per account of every harness, each with its own usage, source and freshness. The warning threshold applies per account. */
export function accountUsageRows(snapshot: AccountsSnapshot, now = Date.now(), threshold = DEFAULT_PLAN_WARNING_PERCENT): AccountUsageRow[] {
  return (snapshot.harnessAccounts?.harnesses ?? []).flatMap((group) => group.accounts.map((account) => {
    const usage = accountPlanUsage(snapshot, group.harness, account.id), found = usage ? planRelevantWindow(usage, now) : null;
    const summary = found ? `${planWindowLabel(found.window)}: ${describePlanWindow(found.window, now)}` : usage?.report?.text.split("\n")[0]?.slice(0, 160) ||
      (account.signedIn === "signed_out" ? "Not signed in" : "Unknown");
    return { harness: group.harness, name: group.name, account, label: harnessAccountLabel(account), usage, summary,
      warnings: usage ? planWarnings(usage, now, threshold) : [], source: usage?.source ?? null, checkedAt: usage?.checkedAt ?? null };
  }));
}

export interface LimitAccountAlternative {
  kind: "account"; harness: AgentHarness; accountId: string; label: string;
  offered: boolean;
  /** Why it is not offered. */
  reason: string | null;
  usage: PlanSubscription | null; checkedAt: string | null;
}
export interface LimitModelAlternative { kind: "model"; modelId: string; name: string; offered: boolean; reason: string | null }
export interface LimitAlternatives {
  harness: AgentHarness;
  /** The account the stopped turn used. */
  accountId: string;
  accounts: LimitAccountAlternative[];
  /** Why this harness has no other account to offer, or null. */
  accountsNote: string | null;
  models: LimitModelAlternative[];
}
const localTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const limitedReason = (windows: PlanWindow[]) => {
  const resets = windows.flatMap((window) => window.resetsAt ? [Date.parse(window.resetsAt)] : []);
  return `It has reached its own limit${resets.length ? `, which resets at ${localTime(new Date(Math.max(...resets)).toISOString())}` : ""}.`;
};
/**
 * What the user may pick for a chat that stopped at a usage limit: other signed-in accounts of the same harness that are not limited
 * themselves, and other usable models, each with the reason when it is not offered. It only lists; nothing here selects anything, and
 * neither "continue at reset" nor "continue all" ever does. Null when the chat is not waiting on a limit.
 */
export function limitAlternatives(snapshot: AccountsSnapshot & { provider: { models: readonly ModelInfo[] } },
  session: Pick<Session, "controls" | "interruption" | "agentSession">, now = Date.now()): LimitAlternatives | null {
  const limit = session.interruption?.limit;
  if (!limit) return null;
  const value = limit.harness, product = agentHarnessProduct(value), group = snapshot.harnessAccounts?.harnesses.find((entry) => entry.harness === value);
  const used = session.agentSession?.harness === value ? session.agentSession.accountId ?? DEFAULT_ACCOUNT_ID : group?.activeAccountId ?? DEFAULT_ACCOUNT_ID;
  const modelId = session.controls.modelId;
  const accounts = (group?.accounts ?? []).map((account): LimitAccountAlternative => {
    const usage = accountPlanUsage(snapshot, value, account.id), blocking = planBlockingWindows(usage, modelId, now);
    const reason = account.id === used ? "This is the account that reached its limit." :
      account.signedIn === "signed_out" ? "It is not signed in." :
      account.signedIn !== "signed_in" ? "Its sign-in state is not known yet. Refresh the accounts." :
      blocking.length ? limitedReason(blocking) : null;
    return { kind: "account", harness: value, accountId: account.id, label: harnessAccountLabel(account), offered: reason === null, reason, usage, checkedAt: usage?.checkedAt ?? account.checkedAt };
  });
  const blockedHarness = (harnessId: AgentHarness, model: ModelInfo): string | null => {
    const id = activeHarnessAccountOf(snapshot, harnessId), blocking = planBlockingWindows(accountPlanUsage(snapshot, harnessId, id), model.id, now);
    return blocking.length ? `Its ${agentHarnessProduct(harnessId)} account has reached its own limit.` : null;
  };
  // A limit Claude Code reports for one model group leaves the account's other models usable. Without such a report the limit counts for the whole account.
  const usedUsage = accountPlanUsage(snapshot, value, used), wholePlan = planBlockingWindows(usedUsage, null, now).length > 0 || planBlockingWindows(usedUsage, modelId, now).length === 0;
  const models = snapshot.provider.models.filter((model) => !model.synthetic && model.id !== modelId).map((model): LimitModelAlternative => {
    const owner = agentHarnessOf(model.id);
    const reason = model.environments && !model.environments.includes(session.controls.env) ? `It does not run in ${session.controls.env}.` :
      owner === value ? (wholePlan || planBlockingWindows(usedUsage, model.id, now).length ? `It uses the same ${product} account, whose limit was reached.` : null) :
      owner ? blockedHarness(owner, model) : null;
    return { kind: "model", modelId: model.id, name: model.name, offered: reason === null, reason };
  });
  return { harness: value, accountId: used, accounts, accountsNote: group && !group.multiple ? group.reason : accounts.length <= 1 ? `Add another ${product} account to offer it here.` : null, models };
}
/** The offered alternative a `session.limit.switch` command names, or the reason it cannot be used. */
export function limitAlternativeFor(alternatives: LimitAlternatives | null, choice: Extract<HarnessAccountCommand, { type: "session.limit.switch" }>["alternative"]): LimitAccountAlternative | LimitModelAlternative {
  if (!alternatives) throw new MoguriError("limit_missing", "This chat is not waiting on a usage limit. Nothing was changed.", 409);
  const found = choice.kind === "account" ? alternatives.accounts.find((entry) => entry.accountId === choice.accountId) : alternatives.models.find((entry) => entry.modelId === choice.modelId);
  if (!found) throw new MoguriError("limit_alternative_missing", `This ${choice.kind} is not among the chat's alternatives. Nothing was changed.`, 404);
  if (!found.offered) throw new MoguriError("limit_alternative_refused", `${found.kind === "account" ? found.label : found.name} cannot continue this chat. ${found.reason} Nothing was changed.`, 409);
  return found;
}
