import { Type } from "typebox";
import type { DecisionWarning } from "@moguri-dev/decision";

export type { DecisionWarning };
/** Protocol 137 (D115): how one routed turn was decided. It holds model IDs, timing and notices only, never an endpoint or credential. */
export interface RoutingDecision {
  /** The model that answered the routing question; `RoutingTurn.plan` names the models that do the work. */
  modelId: string;
  location: "local" | "hosted";
  /** Measured wall-clock time from admission to the validated answer, in milliseconds. */
  latencyMs: number;
  /** User-presentable notices, such as a local decision model being slower. They never change the outcome. */
  warnings: DecisionWarning[];
}
export const KupoDecisionModelsQuerySchema = Type.Object({ type: Type.Literal("routing.decision-models") }, { additionalProperties: false });
/** One model of this profile as a candidate for `AutomaticKupoSettings.decisionModelId`. */
export interface KupoDecisionModel {
  modelId: string; name: string; location: "local" | "hosted";
  /** Where it can decide. Empty when it cannot be used; `reason` then says why. */
  environments: Array<"Local" | "Sandbox" | "Remote">; reason: string | null;
  /** The notice to show before saving this choice, with the latency last measured in this profile. */
  warning: DecisionWarning | null;
}
/** `selectedModelId` is the saved choice, or null while Kupo picks the decision model from its own pool. */
export interface KupoDecisionModelsResponse { type: "routing.decision-models"; selectedModelId: string | null; models: KupoDecisionModel[] }
