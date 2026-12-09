import type { AgentHarness, HarnessLimit } from "../../../packages/protocol/src/index.ts";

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
/** A 5-hour or weekly window from a Claude `rate_limit_event`, or null for other windows. Utilization may come as a fraction or a percentage. */
export function claudePlanWindow(info: unknown): { window: "five_hour" | "weekly"; status: "allowed" | "warning" | "rejected"; utilization: number | null; resetsAt: number | null } | null {
  if (!isObject(info) || !["allowed", "allowed_warning", "rejected"].includes(String(info.status))) return null;
  const window = info.rateLimitType === "five_hour" ? "five_hour" : info.rateLimitType === "seven_day" ? "weekly" : null;
  if (!window) return null;
  const raw = typeof info.utilization === "number" && Number.isFinite(info.utilization) && info.utilization >= 0 ? info.utilization : null;
  return { window, status: info.status === "rejected" ? "rejected" : info.status === "allowed_warning" ? "warning" : "allowed",
    utilization: raw === null ? null : Math.min(100, raw <= 1 ? raw * 100 : raw), resetsAt: instant(info.resetsAt) };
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
