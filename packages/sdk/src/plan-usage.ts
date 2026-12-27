import { ClientError } from "../../client/src/index.ts";
import { DEFAULT_PLAN_WARNING_PERCENT, describePlanSummary, describePlanWindow, planUsageSummary, planWarnings, planWindowLabel, type PlanSubscription } from "../../protocol/src/index.ts";
import { executeAccountsCommand } from "./harness-accounts.ts";
import type { MoguriSdk } from "./index.ts";

const when = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
/** A readable plan usage report, shared by the TUI, CLI and desktop chat. */
export function planUsageText(subscriptions: readonly PlanSubscription[], now: number, threshold = DEFAULT_PLAN_WARNING_PERCENT): string {
  if (!subscriptions.length) return "No signed-in subscription. Turn on Claude Agent, Codex Agent or another agent in Settings / Model providers.";
  return [`Plan usage: ${describePlanSummary(planUsageSummary(subscriptions, now, threshold))}.`,
    ...subscriptions.flatMap((subscription) => {
      const warnings = planWarnings(subscription, now, threshold);
      // D128: an agent with several accounts names the account each block belongs to and how fresh it is.
      const several = subscriptions.filter((other) => other.id === subscription.id).length > 1;
      return ["", `${subscription.name}${several && subscription.accountLabel ? ` · ${subscription.accountLabel}` : ""}${subscription.plan ? ` (${subscription.plan})` : ""}`,
        ...subscription.windows.map((window) => `  ${warnings.includes(window) ? "! " : ""}${planWindowLabel(window)}: ${describePlanWindow(window, now)}${window.resetsAt ? `, resets ${when(window.resetsAt)}` : ""} (reported ${when(window.observedAt)})`),
        ...(subscription.report ? [`  Report from ${when(subscription.report.observedAt)}:`, ...subscription.report.text.split("\n").map((line) => `  ${line}`)] : []),
        ...(subscription.windows.length || subscription.report ? [] : ["  Unknown"]),
        ...(subscription.error ? [`  The last read failed: ${subscription.error}`] : []),
        `  ${subscription.source}${several && subscription.checkedAt ? ` Last read ${when(subscription.checkedAt)}${subscription.readBy === "turn" ? " during a turn" : ""}.` : ""}`];
    }), "", `Moguri warns at ${threshold}% used. Change it with /usage warn PERCENT. /usage accounts lists each agent's accounts. These are the providers' own numbers, not Moguri's cost estimates.`].join("\n");
}
/** Shared `/usage` handling: a fresh report, or `warn PERCENT` to set the warning threshold. */
export async function executeUsageCommand(sdk: MoguriSdk, argument: string): Promise<string> {
  const [action, value, ...rest] = argument.trim().split(/\s+/).filter(Boolean), settings = sdk.settings.get();
  if (action === "accounts" || action === "account") return executeAccountsCommand(sdk, argument.trim().split(/\s+/));
  if (action) {
    const percent = Number(value);
    if (action !== "warn" || rest.length || !/^\d{1,3}$/.test(value ?? "") || percent < 1 || percent > 100) throw new ClientError("usage_command", "Use /usage, /usage warn PERCENT with a number from 1 to 100, or /usage accounts.");
    if (!settings) throw new ClientError("settings_unavailable", "Reconnect this profile before changing this setting.");
    await sdk.settings.update({ ...settings.values, interactions: { ...settings.values.interactions, planWarningPercent: percent } }, settings.revision);
    return `Moguri warns when a plan limit is ${percent}% used.`;
  }
  await sdk.models.refreshPlanUsage();
  await sdk.refresh();
  const snapshot = sdk.getState().snapshot;
  return planUsageText(snapshot?.planUsageAccounts ?? snapshot?.planUsage ?? [], Date.now(), settings?.values.interactions.planWarningPercent);
}
