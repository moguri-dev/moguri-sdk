import { Type, type Static, type TSchema } from "typebox";
import { CompoundSettingsSchema } from "./compound.ts";
import type { ModelInfo, PublicMessage, StoredEvent, Usage } from "./index.ts";
import { MoguriError } from "./core.ts";
import { type KupoMode } from "./kupo-modes.ts";
import type { RoutingDecision } from "./kupo-decision.ts";
import { AutomaticKupoSettingsSchema as RoutedKupoSettingsSchema, AutomaticRouterPlanSchema, DEFAULT_ROUTER_PROMPT, KUPO_MODEL_ID, SingleKupoSettingsSchema, SingleRoutingPlanSchema, defaultKupoSettings, defaultSingleKupoSettings, kupoPlanModelIds, routingModelReady, routingWorkingWindow, type AutomaticRoutingPlan, type KupoCapability, type KupoResponsePhase, type RoutingPlan, type SingleKupoSettings, type SingleRoutingPlan, type SoleModelPlan } from "@moguri-dev/decision/shared";
export { AutomaticRouterPlanSchema, DEFAULT_ROUTER_PROMPT, KUPO_MODEL_ID, SingleKupoSettingsSchema, SingleRoutingPlanSchema, defaultKupoSettings, defaultSingleKupoSettings, kupoPlanModelIds, routingModelReady, routingWorkingWindow };
export type { AutomaticRoutingPlan, KupoCapability, KupoResponsePhase, RoutingPlan, SingleKupoSettings, SingleRoutingPlan, SoleModelPlan };

const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const modelId = Type.String({ minLength: 1, maxLength: 256 });
export interface BoundedRoutingModel extends ModelInfo { maxTokens: number }
export const AutomaticKupoSettingsSchema = object({
  ...RoutedKupoSettingsSchema.properties,
  /** Protocol 137 (D115): the model that makes Kupo's routing decision, any ready model of the profile. Absent or null keeps Kupo's own choice from its pool. */
  decisionModelId: Type.Optional(Type.Union([modelId, Type.Null()])),
});
export type AutomaticKupoSettings = Static<typeof AutomaticKupoSettingsSchema>;
export const KupoSettingsSchema = Type.Union([AutomaticKupoSettingsSchema, SingleKupoSettingsSchema, CompoundSettingsSchema]);
export type KupoSettings = Static<typeof KupoSettingsSchema>;
export const RoutingResponseReservationSchema = object({
  version: Type.Literal(1), id: Type.String({ minLength: 1, maxLength: 128 }), contextDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  authorityDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  roles: Type.Array(object({
    planId: Type.String({ minLength: 1, maxLength: 128 }), modelId,
    phase: Type.Union([Type.Literal("solver"), Type.Literal("draft"), Type.Literal("gate"), Type.Literal("critic"), Type.Literal("revision"), Type.Literal("escalation")]),
    inputBound: Type.Integer({ minimum: 0 }), outputBound: Type.Integer({ minimum: 1 }),
    stepId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
  }), { minItems: 1, maxItems: 32 }),
});
export type RoutingResponseReservation = Static<typeof RoutingResponseReservationSchema>;
export interface KupoObservation {
  routingId: string; phase: KupoResponsePhase; responseStepId: string | null;
  verdict: "pass" | "escalate" | "revise" | "reject" | null; response: PublicMessage | null;
}
export interface RoutingTurn {
  id: string; sessionId: string; projectId: string | null; turnId: string; env: "Local" | "Sandbox" | "Remote"; createdAt: string;
  settingsRevision: number; permissionRevision: number; policyRevision: number; policyDigest: string; contextDigest: string;
  classifierModelId: string | null; candidateModelIds: string[]; policy: SingleKupoSettings | AutomaticKupoSettings;
  modelSnapshots?: ModelInfo[]; capabilities?: KupoCapability[];
  /** `reviewId` names a reviewed lineage pair; null marks a cross-lab pair (D56) whose `labs` are name-based labels. */
  critiquePairs?: Array<{ modelId: string; criticId: string; reviewId: string | null; labs?: [string, string] }>;
  selectedStepIds?: string[];
  mode?: KupoMode;
  cascadePairs?: Array<{ modelId: string; escalationId: string }>;
  /** Council models (D56) with their lab and the roles they fit; a plan uses one drafter and `size - 1` reviewers, all from different labs. */
  council?: { size: number; members: Array<{ modelId: string; labId: string; drafter: boolean; reviewer: boolean }> } | null;
  /** Balanced (D56): the estimated solver input exceeded KUPO_LONG_TASK_TOKENS at classification. */
  longTask?: boolean;
  contextHandovers?: Array<{ compactionId: string; sourceDigest: string; contextDigest: string }>;
  responseReservations?: RoutingResponseReservation[];
  status: "planning" | "ready" | "running" | "completed" | "stopped" | "failed" | "partial";
  classifierStepId: string | null; plan: RoutingPlan | null; diagnostic: string | null;
  /** Protocol 137 (D115): the finished decision call with its latency and warnings. Absent for a sole model and for turns recorded earlier. */
  decision?: RoutingDecision;
}
export function canonicalModelResponse(events: readonly StoredEvent[], event: StoredEvent): { message: PublicMessage; usage: Usage } | null {
  if (event.event_type === "model.completed") return event.payload.kupo || event.payload.usage.role === "title" ? null : { message: event.payload.message, usage: event.payload.usage };
  if (event.event_type !== "routing.response_selected") return null;
  const source = events.findLast((source) => source.event_type === "model.completed" && source.step_id === event.payload.sourceStepId &&
    source.profile_id === event.profile_id && source.session_id === event.session_id && source.turn_id === event.turn_id);
  if (source?.event_type !== "model.completed" || source.payload.contextDigest !== event.payload.contextDigest ||
    source.payload.kupo?.routingId !== event.payload.routingId || !source.payload.kupo.response ||
    source.payload.kupo.response.id !== event.payload.sourceStepId || source.payload.kupo.response.role !== "assistant") {
    throw new MoguriError("routing_corrupt", "The selected original Kupo response or model actor is missing. No substitute source was inferred.", 409);
  }
  return { message: source.payload.kupo.response, usage: source.payload.usage };
}
export function ordinarySolverStep(events: readonly StoredEvent[], profileId: string, sessionId: string, turnId: string, stepId: string): boolean {
  const event = events.findLast((event) => event.profile_id === profileId && event.session_id === sessionId && event.turn_id === turnId &&
    (event.event_type === "model.completed" && event.step_id === stepId ||
      event.event_type === "routing.response_selected" && event.payload.sourceStepId === stepId));
  if (!event) return false;
  const source = canonicalModelResponse(events, event);
  return Boolean(source && source.message.role === "assistant" && source.usage.quality === "provider-reported" &&
    source.usage.totalTokens !== null && Number.isSafeInteger(source.usage.totalTokens) && source.usage.totalTokens >= 0 &&
    source.usage.outputTokens !== null && Number.isSafeInteger(source.usage.outputTokens) && source.usage.outputTokens >= 0 &&
    source.usage.outputTokens <= source.usage.totalTokens && ["stop", "toolUse"].includes(source.usage.outcome) &&
    (event.event_type === "routing.response_selected" || ["solver", "side", "subagent"].includes(source.usage.role)));
}
