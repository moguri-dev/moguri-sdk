import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AgentHarnessSchema, agentHarnessOf, agentHarnessProduct, type AgentHarness } from "./agent-harness.ts";
import { MoguriError } from "./core.ts";
import { accountPlanUsage, DEFAULT_ACCOUNT_ID } from "./harness-accounts.ts";
import type { Session, Snapshot } from "./index.ts";
import { DEFAULT_PLAN_WARNING_PERCENT, planWindowLabel, planWindowUsed, type PlanWindow } from "./plan-usage.ts";

/** Protocol 115 store marker for continuing chats interrupted by a quit, restart or crash (D51). */
export const INTERRUPTED_SESSIONS_SCHEMA = "interrupted_sessions_schema";
/** Protocol 131 store marker for continuing chats a harness usage limit stopped (D92). */
export const HARNESS_LIMITS_SCHEMA = "harness_limits_schema";
const id = Type.String({ minLength: 1, maxLength: 128 });
const instant = Type.String({ minLength: 20, maxLength: 32 });
/** Protocol 131: the usage limit a harness reported. */
export const HarnessLimitSchema = Type.Object({
  harness: AgentHarnessSchema,
  /** When the harness said the limit resets, or null when it gave no time. */
  resetsAt: Type.Union([instant, Type.Null()]),
  /** When Moguri may continue by itself, or null when only the user can (no reset time, a spend or credit limit, or unconfirmed tool effects). */
  resumeAt: Type.Union([instant, Type.Null()]),
  /** Protocol 141 (D125): this chat's own choice to continue at `resumeAt`. Absent follows `settings.interactions.continueAfterLimit`. */
  automatic: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type HarnessLimit = Static<typeof HarnessLimitSchema>;
/**
 * Protocol 131: one subscription usage window a harness last reported (Claude Agent's 5-hour and weekly limits). It lives in the
 * service's memory, not the event stream, and refreshes on each harness turn. `utilization` is a percentage (0-100).
 */
export interface HarnessPlanWindow {
  window: "five_hour" | "weekly";
  status: "allowed" | "warning" | "rejected";
  utilization: number | null;
  resetsAt: string | null;
  observedAt: string;
}
export interface HarnessPlanLimits { harness: AgentHarness; windows: HarnessPlanWindow[] }
const localTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const percent = (value: number) => `${Math.round(value)}%`;
/** A short Budget label for a harness chat, for example "5h 42% · week 18%", or null when nothing was reported yet. */
export function describePlanLimits(limits: HarnessPlanLimits | undefined): string | null {
  if (!limits?.windows.length) return null;
  return (["five_hour", "weekly"] as const).flatMap((name) => {
    const window = limits.windows.find((value) => value.window === name);
    if (!window) return [];
    const label = name === "five_hour" ? "5h" : "week";
    return [window.status === "rejected" ? `${label} limit reached` : window.utilization === null ? `${label} ${window.status === "warning" ? "nearly used" : "ok"}` : `${label} ${percent(window.utilization)}`];
  }).join(" · ") || null;
}
/**
 * The Budget label for a chat: its harness's plan windows when the session budget is unlimited and the harness reported any, else null
 * (show the session budget as before). Plan usage is the harness's own report, not Moguri accounting.
 */
export function sessionPlanLimits(session: Pick<Session, "controls">, limits: readonly HarnessPlanLimits[] | undefined): string | null {
  const harness = agentHarnessOf(session.controls.modelId);
  return harness && session.controls.budget.kind === "unlimited" ? describePlanLimits(limits?.find((value) => value.harness === harness)) : null;
}
export const SessionInterruptionSchema = Type.Object({
  /** `shutdown`: an explicit quit or service restart stopped the work; `restart`: the service found it still running after an unclean stop;
   * `limit` (protocol 131): the harness stopped the turn at its usage limit. */
  cause: Type.Union([Type.Literal("shutdown"), Type.Literal("restart"), Type.Literal("limit")]),
  /** The ordinary agent turn that was running, or null when only queued prompts were waiting. */
  turnId: Type.Union([id, Type.Null()]),
  /** Queued prompts that were waiting to run (not already held by the user). Continue releases exactly these. */
  queuedItemIds: Type.Array(id, { maxItems: 100, uniqueItems: true }),
  at: instant,
  limit: Type.Optional(HarnessLimitSchema),
}, { additionalProperties: false });
export type SessionInterruption = Static<typeof SessionInterruptionSchema>;
export interface InterruptedSessionEventPayloads {
  "session.interruption_recorded": { interruption: SessionInterruption | null; actor: "service" | "user" };
  /** Protocol 149 (D144): this chat's continue-at-reset choice, made before a limit stopped it. */
  "session.limit_choice_recorded": { automatic: boolean };
}
export const InterruptedSessionCommandSchema = Type.Union([
  /** Continue one interrupted chat: release its waiting prompts and, when a turn was running, queue the built-in continue workflow first. */
  Type.Object({ type: Type.Literal("session.continue"), sessionId: id }, { additionalProperties: false }),
  /** Forget the interruption without continuing; the chat keeps its held prompts and paused state. A pending continuation after a limit is cancelled. */
  Type.Object({ type: Type.Literal("session.interruption.dismiss"), sessionId: id }, { additionalProperties: false }),
  /** Protocol 141 (D125): this chat's own choice to continue by itself when its usage limit resets, whatever the profile setting says.
   * Since protocol 149 (D144) it may be made before the limit is reached, and then holds for every later limit of this chat. */
  Type.Object({ type: Type.Literal("session.limit.continue_at_reset"), sessionId: id, automatic: Type.Boolean() }, { additionalProperties: false }),
]);
export type InterruptedSessionCommand = Static<typeof InterruptedSessionCommandSchema>;
export const ContinueInterruptedSchema = Type.Union([Type.Literal("ask"), Type.Literal("always")]);
export type ContinueInterrupted = Static<typeof ContinueInterruptedSchema>;

/** Chats that a quit, restart, crash or usage limit interrupted and that the user has not continued, dismissed or moved on from. */
export const interruptedSessions = (sessions: readonly Session[]): Session[] =>
  sessions.filter((session) => session.interruption && session.status !== "archived");
/** Whether a chat stopped at a usage limit continues by itself: its own choice, else the profile's (`settings.interactions.continueAfterLimit !== false`). */
export const limitContinuesAtReset = (limit: HarnessLimit, profileDefault = true): boolean => Boolean(limit.resumeAt) && (limit.automatic ?? profileDefault);
/** Why a limit cannot continue by itself, or null when it can. The record keeps no finer reason than its two times. */
export function limitResumeRefusal(limit: HarnessLimit): string | null {
  if (limit.resumeAt) return null;
  return limit.resetsAt === null ? `${agentHarnessProduct(limit.harness)} reported no reset time for this limit, so only you can continue this chat.` :
    `This limit cannot continue by itself: it needs more credit or spend, its reset time had already passed, or a tool call's effects are unconfirmed. Inspect the chat, then use Continue.`;
}
type PlanLimitSnapshot = Pick<Snapshot, "planUsage" | "planUsageAccounts" | "harnessAccounts">;
type PlanLimitSession = Pick<Session, "controls" | "interruption" | "agentSession">;
/** The reported windows this chat's next turn counts against: its harness's, for the whole plan or for its model. */
function chatPlanWindows(snapshot: PlanLimitSnapshot, session: PlanLimitSession): PlanWindow[] {
  const harness = session.interruption?.limit?.harness ?? agentHarnessOf(session.controls.modelId), modelId = session.controls.modelId?.toLowerCase() ?? "";
  // Protocol 144 (D128): the windows of the account the chat's last turn ran on, never another account's.
  const windows = !harness ? [] : session.agentSession?.harness === harness && (snapshot.planUsageAccounts || snapshot.harnessAccounts) ?
    accountPlanUsage(snapshot, harness, session.agentSession.accountId ?? DEFAULT_ACCOUNT_ID)?.windows ?? [] :
    snapshot.planUsage?.find((subscription) => subscription.id === harness)?.windows ?? [];
  return windows.filter((window) => window.model === null || modelId.includes(window.model.toLowerCase()));
}
export interface LimitApproach { label: string; used: number | null; resetsAt: string; window: PlanWindow }
/**
 * D144. The limit this chat is about to run into, or null: the fullest reported window at or past `threshold`
 * (`settings.interactions.planWarningPercent`), or one the provider flagged, that is not reached yet and has a reset ahead.
 */
export function limitApproaching(snapshot: PlanLimitSnapshot, session: PlanLimitSession, now = Date.now(), threshold = DEFAULT_PLAN_WARNING_PERCENT): LimitApproach | null {
  if (session.interruption?.limit) return null;
  let found: LimitApproach | null = null;
  for (const window of chatPlanWindows(snapshot, session)) {
    const used = planWindowUsed(window, now);
    if (window.status === "rejected" || !window.resetsAt || !(Date.parse(window.resetsAt) > now) || window.status !== "warning" && (used ?? -1) < threshold) continue;
    if (!found || (used ?? 0) > (found.used ?? 0)) found = { label: planWindowLabel(window), used, resetsAt: window.resetsAt, window };
  }
  return found;
}
/** `automatic`: whether this chat continues by itself after the limit (`session.continueAtReset`, else the profile's choice). */
export const describeLimitApproach = ({ label, used, resetsAt }: LimitApproach, automatic: boolean): string =>
  `${label} ${used === null ? "nearly used" : `${percent(used)} used`}. If it runs out, this chat ${automatic ? "continues by itself when it resets" : "stops and waits for you after it resets"}, ${localTime(resetsAt)}.`;
/**
 * Protocol 141 (D125). The latest reset still ahead that blocks this chat's harness, as an ISO time, or null: from the chat's own
 * limit interruption and from the rejected windows the harness's subscription reported for the whole plan or for this chat's model.
 * Pass it as the `at` timing of `prompt.schedule` to start new work when the limit resets.
 */
export function limitResetFor(snapshot: PlanLimitSnapshot, session: PlanLimitSession, now = Date.now()): string | null {
  const resets = [session.interruption?.limit?.resetsAt ?? null, ...chatPlanWindows(snapshot, session).flatMap((window) => window.status === "rejected" ? [window.resetsAt] : [])]
    .flatMap((value) => value !== null && Date.parse(value) > now ? [Date.parse(value)] : []);
  return resets.length ? new Date(Math.max(...resets)).toISOString() : null;
}
/** `automatic` is `settings.interactions.continueAfterLimit !== false`; it only changes how a pending limit is described. */
export function describeInterruption(interruption: SessionInterruption, automatic = true): string {
  const queued = interruption.queuedItemIds.length, prompts = `${queued} queued prompt${queued === 1 ? "" : "s"}`;
  if (interruption.limit) return describeHarnessLimit(interruption.limit, interruption.limit.automatic ?? automatic);
  const cause = interruption.cause === "shutdown" ? "when Moguri quit" : "when Moguri restarted";
  return interruption.turnId ? `Stopped mid-turn ${cause}${queued ? `, with ${prompts} waiting` : ""}` : `${prompts} waiting ${cause}`;
}
export function describeHarnessLimit(limit: HarnessLimit, automatic = true): string {
  const stopped = `Stopped at the ${agentHarnessProduct(limit.harness)} usage limit`;
  return limit.resumeAt && automatic ? `${stopped}. Continues automatically at ${localTime(limit.resumeAt)}` :
    limit.resetsAt ? `${stopped}, which resets at ${localTime(limit.resetsAt)}` : `${stopped}. No reset time was reported`;
}
/** Validates a recorded interruption against the session it describes at that moment in the event stream. */
export function projectInterruption(session: Pick<Session, "id" | "turnId" | "queue" | "interruption" | "status">, value: SessionInterruption | null): SessionInterruption | undefined {
  if (value === null) {
    if (!session.interruption) throw new MoguriError("interruption_corrupt", "Only a recorded interruption can be dismissed. State was preserved.", 409);
    return undefined;
  }
  const queued = new Map(session.queue.map((item) => [item.id, item]));
  // Protocol 141: the user's continue-at-reset choice re-records the same limit after its turn ended; only `limit.automatic` may differ.
  const { automatic: _, ...chosen } = value.limit ?? {}, { automatic: __, ...recorded } = session.interruption?.limit ?? {};
  const choice = Boolean(value.limit && session.interruption?.limit) && session.status !== "archived" && Value.Check(SessionInterruptionSchema, value) &&
    JSON.stringify({ ...value, limit: chosen }) === JSON.stringify({ ...session.interruption, limit: recorded });
  if (choice) return structuredClone(value);
  if (!Value.Check(SessionInterruptionSchema, value) || !Number.isFinite(Date.parse(value.at)) || session.status === "archived" ||
    (value.cause === "limit") !== (value.limit !== undefined) || value.limit && (!value.turnId || value.queuedItemIds.length > 0 ||
      [value.limit.resetsAt, value.limit.resumeAt].some((time) => time !== null && !Number.isFinite(Date.parse(time)))) ||
    value.turnId !== null && value.turnId !== session.turnId || !value.turnId && !value.queuedItemIds.length ||
    value.queuedItemIds.some((itemId) => { const item = queued.get(itemId); return !item || item.held || item.delivery === "steer"; })) {
    throw new MoguriError("interruption_corrupt", "An interruption lost its exact running turn or waiting prompts. No work was replayed.", 409);
  }
  return structuredClone(value);
}
