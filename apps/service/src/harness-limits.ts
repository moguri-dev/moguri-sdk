import { FIVE_HOURS, WEEK, type AgentHarness, type HarnessLimit, type PlanWindow } from "../../../packages/protocol/src/index.ts";

/** D92. What a harness said about the usage limit that ended its turn. `resumable` is false for spend and credit limits, which time alone does not lift. */
export interface HarnessLimitReport { resetsAt: number | null; resumable: boolean }
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
/** Harnesses report Unix seconds; a millisecond value is accepted too. */
const instant = (value: unknown): number | null => typeof value !== "number" || !Number.isFinite(value) || value <= 0 ? null : Math.round(value < 1e11 ? value * 1000 : value);

/** Claude Code's `rate_limit_event`. Only a rejected status is a limit; `overage` and `credits_required` need the user's money, not time. */
export function claudeLimit(info: unknown): HarnessLimitReport | null {
  if (!isObject(info) || info.status !== "rejected") return null;
  return { resetsAt: instant(info.resetsAt), resumable: info.rateLimitType !== "overage" && info.errorCode !== "credits_required" };
}
/** D104. One subscription limit as a harness reported it; `resetsAt` is epoch milliseconds. */
export type PlanWindowReport = Omit<PlanWindow, "resetsAt" | "observedAt"> & { resetsAt: number | null };
export interface PlanReport { plan: string | null; windows: PlanWindowReport[] }
/** The windows in Claude Code's public `rate_limit_event` type. The overage-included weekly window is the one Claude Code calls the Fable limit. */
const claudeWindows: Record<string, { model: string | null; minutes: number }> = {
  five_hour: { model: null, minutes: FIVE_HOURS }, seven_day: { model: null, minutes: WEEK },
  seven_day_opus: { model: "Opus", minutes: WEEK }, seven_day_sonnet: { model: "Sonnet", minutes: WEEK }, seven_day_overage_included: { model: "Fable", minutes: WEEK },
};
/** The limit a Claude `rate_limit_event` is about, or null for paid overage. Utilization may come as a fraction or a percentage, and is often absent. */
export function claudePlanWindow(info: unknown): PlanWindowReport | null {
  if (!isObject(info) || !["allowed", "allowed_warning", "rejected"].includes(String(info.status))) return null;
  const id = String(info.rateLimitType), window = Object.hasOwn(claudeWindows, id) ? claudeWindows[id]! : null;
  if (!window) return null;
  const raw = typeof info.utilization === "number" && Number.isFinite(info.utilization) && info.utilization >= 0 ? info.utilization : null;
  return { id, ...window, status: info.status === "rejected" ? "rejected" : info.status === "allowed_warning" ? "warning" : "allowed",
    usedPercent: raw === null ? null : Math.min(100, raw <= 1 ? raw * 100 : raw), resetsAt: instant(info.resetsAt) };
}
/** Codex's `account/rateLimits/read` result, or the sparse `account/rateLimits/updated` notification, which names only what changed. */
export function codexPlanReport(value: unknown): PlanReport {
  const response = isObject(value) ? value : {}, main = isObject(response.rateLimits) ? response.rateLimits : {};
  const name = (bucket: Json, key: string) => typeof bucket.limitId === "string" && bucket.limitId ? bucket.limitId.slice(0, 64) : key;
  const buckets = new Map<string, Json>([[name(main, "codex"), main]]);
  for (const [key, bucket] of Object.entries(isObject(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : {}).slice(0, 16)) {
    if (isObject(bucket) && !buckets.has(name(bucket, key))) buckets.set(name(bucket, key), bucket);
  }
  const windows = [...buckets].flatMap(([id, bucket]) => [bucket.primary, bucket.secondary].flatMap((window, index): PlanWindowReport[] => {
    if (!isObject(window) || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) return [];
    const minutes = typeof window.windowDurationMins === "number" && Number.isInteger(window.windowDurationMins) && window.windowDurationMins > 0 ? window.windowDurationMins : null;
    const label = [bucket.limitName, bucket.normalModelSlug].find((entry): entry is string => typeof entry === "string" && Boolean(entry)) ?? id;
    return [{ id: `${id}:${index ? "secondary" : "primary"}`, model: id === "codex" ? null : label.slice(0, 80), minutes, status: null,
      usedPercent: Math.max(0, Math.min(100, window.usedPercent)), resetsAt: instant(window.resetsAt) }];
  }));
  return { plan: typeof main.planType === "string" && main.planType !== "unknown" ? main.planType.slice(0, 64) : null, windows };
}
/** Codex ends the turn with `usageLimitExceeded`; its account rate limits name the exhausted windows. The latest of them has to reset. */
export function codexLimit(errorInfo: unknown, response: unknown): HarnessLimitReport | null {
  if (errorInfo !== "usageLimitExceeded") return null;
  const limits = isObject(response) && isObject(response.rateLimits) ? response.rateLimits : {};
  const resets = [limits.primary, limits.secondary].flatMap((window) => isObject(window) && typeof window.usedPercent === "number" && window.usedPercent >= 100 ? [instant(window.resetsAt)] : []);
  return { resetsAt: resets.length && resets.every((value) => value !== null) ? Math.max(...resets) : null,
    resumable: limits.spendControlReached !== true && (limits.rateLimitReachedType ?? "rate_limit_reached") === "rate_limit_reached" };
}
/** Starts a little after the reset, so a small clock difference does not spend the attempt. */
export const LIMIT_RESUME_MARGIN_MS = 60_000;
const MAX_LIMIT_WAIT_MS = 32 * 24 * 60 * 60_000;
/** A reset time that is already past (the limit did not lift) or implausibly far away is left to the user, so a wrong time never loops. */
export function harnessLimit(harness: AgentHarness, report: HarnessLimitReport, now: number, effectsKnown: boolean): HarnessLimit {
  const resetsAt = report.resetsAt !== null && report.resetsAt < now + MAX_LIMIT_WAIT_MS ? report.resetsAt : null;
  return { harness, resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
    resumeAt: resetsAt !== null && resetsAt > now && report.resumable && effectsKnown ? new Date(resetsAt + LIMIT_RESUME_MARGIN_MS).toISOString() : null };
}
