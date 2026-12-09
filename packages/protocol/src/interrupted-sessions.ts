import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AgentHarnessSchema, agentHarnessOf, agentHarnessProduct, type AgentHarness } from "./agent-harness.ts";
import { MoguriError } from "./core.ts";
import type { Session } from "./index.ts";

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
}
export const InterruptedSessionCommandSchema = Type.Union([
  /** Continue one interrupted chat: release its waiting prompts and, when a turn was running, queue the built-in continue workflow first. */
  Type.Object({ type: Type.Literal("session.continue"), sessionId: id }, { additionalProperties: false }),
  /** Forget the interruption without continuing; the chat keeps its held prompts and paused state. A pending continuation after a limit is cancelled. */
  Type.Object({ type: Type.Literal("session.interruption.dismiss"), sessionId: id }, { additionalProperties: false }),
]);
export type InterruptedSessionCommand = Static<typeof InterruptedSessionCommandSchema>;
export const ContinueInterruptedSchema = Type.Union([Type.Literal("ask"), Type.Literal("always")]);
export type ContinueInterrupted = Static<typeof ContinueInterruptedSchema>;

/** Chats that a quit, restart, crash or usage limit interrupted and that the user has not continued, dismissed or moved on from. */
export const interruptedSessions = (sessions: readonly Session[]): Session[] =>
  sessions.filter((session) => session.interruption && session.status !== "archived");
/** `automatic` is `settings.interactions.continueAfterLimit !== false`; it only changes how a pending limit is described. */
export function describeInterruption(interruption: SessionInterruption, automatic = true): string {
  const queued = interruption.queuedItemIds.length, prompts = `${queued} queued prompt${queued === 1 ? "" : "s"}`;
  if (interruption.limit) return describeHarnessLimit(interruption.limit, automatic);
  const cause = interruption.cause === "shutdown" ? "when Moguri quit" : "when Moguri restarted";
  return interruption.turnId ? `Stopped mid-turn ${cause}${queued ? `, with ${prompts} waiting` : ""}` : `${prompts} waiting ${cause}`;
}
const localTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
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
  if (!Value.Check(SessionInterruptionSchema, value) || !Number.isFinite(Date.parse(value.at)) || session.status === "archived" ||
    (value.cause === "limit") !== (value.limit !== undefined) || value.limit && (!value.turnId || value.queuedItemIds.length > 0 ||
      [value.limit.resetsAt, value.limit.resumeAt].some((time) => time !== null && !Number.isFinite(Date.parse(time)))) ||
    value.turnId !== null && value.turnId !== session.turnId || !value.turnId && !value.queuedItemIds.length ||
    value.queuedItemIds.some((itemId) => { const item = queued.get(itemId); return !item || item.held || item.delivery === "steer"; })) {
    throw new MoguriError("interruption_corrupt", "An interruption lost its exact running turn or waiting prompts. No work was replayed.", 409);
  }
  return structuredClone(value);
}
