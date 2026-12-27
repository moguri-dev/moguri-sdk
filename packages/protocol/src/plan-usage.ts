import { Type, type Static } from "typebox";
import type { HarnessPlanLimits } from "./interrupted-sessions.ts";

/**
 * Protocol 134 (D104): what each signed-in subscription reported about its own plan limits. Never Moguri accounting: it is kept in the
 * service's memory, changes no budget and is never mixed with cost estimates. A value nobody reported stays null.
 */
export const PLAN_SUBSCRIPTION_IDS = ["claude-agent", "codex-agent", "antigravity-agent", "gemini-agent", "github-copilot", "chatgpt"] as const;
export type PlanSubscriptionId = typeof PLAN_SUBSCRIPTION_IDS[number];
export interface PlanWindow {
  /** Stable within its subscription; a newer report of the same window replaces it. */
  id: string;
  /** The model or model group this limit is for, or null for a limit on the whole plan. */
  model: string | null;
  minutes: number | null;
  status: "allowed" | "warning" | "rejected" | null;
  usedPercent: number | null;
  resetsAt: string | null;
  observedAt: string;
}
export interface PlanSubscription {
  id: PlanSubscriptionId;
  name: string;
  /** The plan name the provider reported, for example "max" or "plus". */
  plan: string | null;
  /** Where the values come from, or why there are none. */
  source: string;
  windows: PlanWindow[];
  /** The agent's own usage report as plain text, when it offers no structured values. */
  report?: { text: string; observedAt: string };
  /** True when `plan.usage.refresh` can read this subscription without a model call. */
  refreshable: boolean;
  /** Why the latest read failed; earlier values stay, with their age. */
  error: string | null;
  /** Protocol 144 (D128): the harness account these values belong to. Absent on a subscription without accounts (ChatGPT). */
  accountId?: string;
  accountLabel?: string;
  /** When a value for this account was last read, or null when none was. */
  checkedAt?: string | null;
  /** How the latest value was read: reported during a turn, or read on a refresh or the schedule. Null when nothing was read. */
  readBy?: "turn" | "refresh" | null;
}
export const PlanUsageCommandSchema = Type.Object({ type: Type.Literal("plan.usage.refresh") }, { additionalProperties: false });
export type PlanUsageCommand = Static<typeof PlanUsageCommandSchema>;

export const FIVE_HOURS = 5 * 60, WEEK = 7 * 24 * 60;
export const DEFAULT_PLAN_WARNING_PERCENT = 80;
const reset = (window: PlanWindow, now: number) => window.resetsAt !== null && Date.parse(window.resetsAt) <= now;
/** The used share this report still supports: null once the window has reset, because nobody reported the new one yet. */
export const planWindowUsed = (window: PlanWindow, now: number): number | null =>
  reset(window, now) ? null : window.status === "rejected" ? 100 : window.usedPercent;
export function planWindowLabel(window: Pick<PlanWindow, "model" | "minutes">): string {
  const { minutes, model } = window;
  const span = minutes === null ? "Limit" : minutes === WEEK ? "Weekly limit" : minutes % 1440 === 0 ? `${minutes / 1440}-day limit` :
    minutes % 60 === 0 ? `${minutes / 60}-hour limit` : `${minutes}-minute limit`;
  return model ? `${model} ${span.toLowerCase()}` : span;
}
/** The most used known limit on the whole plan. Limits for one model are left out: they do not stop the rest of the plan. */
export function planRelevantWindow(subscription: PlanSubscription, now: number): { window: PlanWindow; used: number } | null {
  let found: { window: PlanWindow; used: number } | null = null;
  for (const window of subscription.windows) {
    const used = window.model === null ? planWindowUsed(window, now) : null;
    if (used !== null && (!found || used > found.used)) found = { window, used };
  }
  return found;
}
/** Windows at or past the warning threshold, or that the provider itself flagged, including limits for one model. */
export const planWarnings = (subscription: PlanSubscription, now: number, threshold = DEFAULT_PLAN_WARNING_PERCENT): PlanWindow[] =>
  subscription.windows.filter((window) => !reset(window, now) && (window.status === "warning" || (planWindowUsed(window, now) ?? -1) >= threshold));
export interface PlanUsageSummary {
  /** Average share left over the subscriptions that reported one, or null when none did. */
  leftPercent: number | null;
  /** True for an average of several plans, which can have very different sizes. */
  estimate: boolean;
  known: number;
  total: number;
  warning: boolean;
}
/**
 * D104: every subscription weighs the same, so all of them unused is 100% and using half of one of two moves it by a quarter.
 * A subscription without a known value counts neither as used nor as free; `known` of `total` says how many are included.
 */
export function planUsageSummary(subscriptions: readonly PlanSubscription[], now: number, threshold = DEFAULT_PLAN_WARNING_PERCENT): PlanUsageSummary {
  const left = subscriptions.flatMap((subscription) => { const found = planRelevantWindow(subscription, now); return found ? [100 - Math.min(100, found.used)] : []; });
  return { leftPercent: left.length ? left.reduce((sum, value) => sum + value, 0) / left.length : null, estimate: left.length > 1,
    known: left.length, total: subscriptions.length, warning: subscriptions.some((subscription) => planWarnings(subscription, now, threshold).length > 0) };
}
/** "62% left", "About 75% left (estimate)", or "Plan usage unknown", plus how many plans are included when some are unknown. */
export function describePlanSummary(summary: PlanUsageSummary): string {
  if (summary.leftPercent === null) return "Plan usage unknown";
  const percent = `${Math.round(summary.leftPercent)}% left`;
  return `${summary.estimate ? `About ${percent} (estimate)` : percent}${summary.known < summary.total ? `, ${summary.known} of ${summary.total} plans reported` : ""}`;
}
export function describePlanWindow(window: PlanWindow, now: number): string {
  if (reset(window, now)) return "Reset since the last report";
  const used = planWindowUsed(window, now);
  if (window.status === "rejected") return "Limit reached";
  if (used !== null) return `${Math.round(used)}% used`;
  return window.status === "warning" ? "Nearly used, no percentage reported" : window.status === "allowed" ? "Available, no percentage reported" : "Unknown";
}
/** The account windows clients of protocol 131 read for the Budget label (D92). */
export function harnessPlanLimits(subscriptions: readonly PlanSubscription[]): HarnessPlanLimits[] {
  return subscriptions.flatMap((subscription) => {
    if (subscription.id === "github-copilot" || subscription.id === "chatgpt") return [];
    const windows = subscription.windows.flatMap((window) => window.model === null && (window.minutes === FIVE_HOURS || window.minutes === WEEK) ? [{
      window: window.minutes === WEEK ? "weekly" as const : "five_hour" as const, status: window.status ?? ((window.usedPercent ?? 0) >= 100 ? "rejected" as const : "allowed" as const),
      utilization: window.usedPercent, resetsAt: window.resetsAt, observedAt: window.observedAt }] : []);
    return windows.length ? [{ harness: subscription.id, windows }] : [];
  });
}
