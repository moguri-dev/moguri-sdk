import { ClientError } from "../../client/src/index.ts";
import {
  ACCOUNT_HARNESSES, DEFAULT_PLAN_WARNING_PERCENT, accountUsageRows, describePlanWindow, interruptedSessions, limitAlternatives, planWindowLabel,
  type AccountHarness, type HarnessAccountsView, type LimitAlternatives, type Snapshot,
} from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

const when = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const help = "Use /usage accounts, /usage account add AGENT NAME, rename AGENT ID NAME, use AGENT ID, remove AGENT ID ID (the ID twice) or refresh. AGENT is claude or codex.";
const signedIn = { signed_in: "signed in", signed_out: "not signed in", checking: "checking", unknown: "sign-in unknown" } as const;
/** `claude`, `codex` or a full harness ID. */
function harnessOf(value: string | undefined): AccountHarness {
  const found = ACCOUNT_HARNESSES.find((harness) => harness === value || harness === `${value}-agent`);
  if (!found) throw new ClientError("accounts_command", help);
  return found;
}
/** A readable list of every agent's accounts with each account's own usage, its source and when it was read. Shared by the TUI, CLI and desktop chat. */
export function accountsText(snapshot: Pick<Snapshot, "harnessAccounts" | "planUsage" | "planUsageAccounts">, now: number, threshold = DEFAULT_PLAN_WARNING_PERCENT): string {
  const groups = snapshot.harnessAccounts?.harnesses ?? [], rows = accountUsageRows(snapshot, now, threshold);
  if (!groups.length) return "No agent is turned on. Turn on Claude Agent, Codex Agent or another agent in Settings / Model providers.";
  return [...groups.flatMap((group) => ["", `${group.name}${group.multiple ? "" : " (one account)"}`,
    ...rows.filter((row) => row.harness === group.harness).flatMap((row) => [
      `  ${row.account.active ? "* " : "  "}${row.account.id.padEnd(13)} ${row.label}: ${signedIn[row.account.signedIn]}. ${row.summary}${row.warnings.length ? `. Near its limit: ${row.warnings.map((window) => `${planWindowLabel(window)} ${describePlanWindow(window, now)}`).join(", ")}` : ""}${row.checkedAt ? ` (read ${when(row.checkedAt)})` : ""}`,
      ...(row.account.signIn ? [`      Sign in with: ${row.account.signIn.variable}='${row.account.signIn.directory}' ${row.account.signIn.command}`] : []),
    ]), ...(group.multiple ? [] : [`  ${group.reason}`])]),
  "", "* is the account new turns use. A running turn keeps the account it started with.", help].join("\n").trimStart();
}
/** What a chat stopped at a usage limit may continue on, with the reason for everything that is not offered. */
export function limitAlternativesText(alternatives: LimitAlternatives | null): string {
  if (!alternatives) return "This chat is not waiting on a usage limit.";
  const offered = alternatives.models.filter((model) => model.offered), refused = alternatives.models.length - offered.length;
  return ["Accounts:", ...alternatives.accounts.map((account) => `  ${account.accountId.padEnd(13)} ${account.label}: ${account.offered ? "available" : account.reason}`),
    ...(alternatives.accountsNote ? [`  ${alternatives.accountsNote}`] : []),
    "Models:", ...offered.slice(0, 40).map((model) => `  ${model.modelId}  ${model.name}`),
    ...(offered.length ? [] : ["  No other model is available."]), ...(refused ? [`  ${refused} other model${refused === 1 ? " is" : "s are"} not offered, for example because of the same limit.`] : []),
    "Nothing is chosen for you. Use /interrupted switch ID account ACCOUNT_ID or /interrupted switch ID model MODEL_ID."].join("\n");
}
/** `/usage accounts` and `/usage account ...`: list, add, rename, use, remove and refresh. */
export async function executeAccountsCommand(sdk: MoguriSdk, words: string[]): Promise<string> {
  const [scope, action, agent, id, ...rest] = words, snapshot = () => sdk.getState().snapshot;
  const view = (): HarnessAccountsView | undefined => snapshot()?.harnessAccounts;
  const list = () => { const current = snapshot(); return current ? accountsText(current, Date.now(), sdk.settings.get()?.values.interactions.planWarningPercent) : "Reconnect this profile to see its accounts."; };
  if (scope === "accounts" && !action) { await sdk.accounts.refresh(); await sdk.models.refreshPlanUsage(); await sdk.refresh(); return list(); }
  if (scope !== "account" || !action) throw new ClientError("accounts_command", help);
  if (action === "refresh" && !id && !rest.length) { await sdk.accounts.refresh(agent ? harnessOf(agent) : undefined); await sdk.refresh(); return list(); }
  const harness = harnessOf(agent), name = [id, ...rest].join(" ").trim();
  if (action === "add") {
    if (!name) throw new ClientError("accounts_command", help);
    const result = await sdk.accounts.add(harness, name);
    await sdk.refresh();
    const account = view()?.harnesses.find((group) => group.harness === harness)?.accounts.find((entry) => entry.id === result.id);
    return [`Added ${name} (${result.id}). Moguri never signs in for you.`,
      ...(account?.signIn ? [`Sign in from your own terminal: ${account.signIn.variable}='${account.signIn.directory}' ${account.signIn.command}`] : []),
      `Then run /usage account refresh ${agent}, and /usage account use ${agent} ${result.id} to use it.`].join("\n");
  }
  if (!id) throw new ClientError("accounts_command", help);
  if (action === "rename") {
    const label = rest.join(" ").trim();
    if (!label) throw new ClientError("accounts_command", help);
    await sdk.accounts.rename(harness, id, label);
    return `Renamed ${id} to ${label}.`;
  }
  if (action === "use" && !rest.length) { await sdk.accounts.select(harness, id); return `New turns use ${id}. A running turn keeps the account it started with.`; }
  if (action === "remove" && rest.length === 1) { await sdk.accounts.remove(harness, id, rest[0]!); return `Removed ${id} and deleted its Moguri folder. The agent's default sign-in was not touched.`; }
  throw new ClientError("accounts_command", action === "remove" ? "Repeat the account ID to remove it: /usage account remove AGENT ID ID." : help);
}
/** `/interrupted alternatives ID` and `/interrupted switch ID account|model VALUE`. */
export async function executeLimitSwitchCommand(sdk: MoguriSdk, action: string, target: string | undefined, rest: string[]): Promise<string> {
  const snapshot = sdk.getState().snapshot;
  const matches = target && snapshot ? interruptedSessions(snapshot.sessions).filter((session) => session.id === target || session.id.startsWith(target)) : [];
  if (!snapshot || matches.length !== 1) throw new ClientError("interrupted_command", "Give one interrupted chat ID or unique prefix from /interrupted.");
  const session = matches[0]!;
  if (action === "alternatives" && !rest.length) return limitAlternativesText(limitAlternatives(snapshot, session));
  const [kind, value, ...extra] = rest;
  if (action !== "switch" || kind !== "account" && kind !== "model" || !value || extra.length) throw new ClientError("interrupted_command", "Use /interrupted alternatives ID, or /interrupted switch ID account ACCOUNT_ID or model MODEL_ID.");
  await sdk.sessions.switchLimit(session.id, kind === "account" ? { kind, accountId: value } : { kind, modelId: value });
  return kind === "account" ? `Continuing on account ${value}. New turns of this agent use it too.` : `Continuing on ${value}.`;
}
