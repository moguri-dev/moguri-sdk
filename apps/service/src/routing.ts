import { kupoAvailability as routedKupoAvailability, unavailableKupo } from "@moguri-dev/decision";
import { KUPO_MODEL_ID, MoguriError, routingWorkingWindow, type BoundedRoutingModel, type Controls, type KupoCapability, type KupoSettings, type ModelInfo } from "../../../packages/protocol/src/index.ts";
import { compoundPool } from "./compound-policy.ts";

export { automaticPlan, automaticPool, automaticReview, AUTOMATIC_COUNCIL_PROMPT, AUTOMATIC_CRITIC_PROMPT, AUTOMATIC_GATE_PROMPT, AUTOMATIC_ROUTER_PROMPT, councilPlanEligible, dynamicMode, kupoPool,
  routingModelReady, routingPlan, routingWorkingWindow, ROUTER_PROMPT } from "@moguri-dev/decision";
export type { BoundedRoutingModel };

export function kupoAvailability(settings: KupoSettings, models: ModelInfo[], hardBudget: boolean): { model: ModelInfo; diagnostics: string[]; capabilities: KupoCapability[] } {
  if (settings.workflow !== "compound") return routedKupoAvailability(settings, models, hardBudget);
  if (!settings.enabled) return unavailableKupo(["Kupo is disabled by this profile's routing policy."]);
  if (hardBudget) return unavailableKupo(["Finite Kupo budgets require qualified reserved wind-down and checkpoint capacity. Hard policy was not lifted."]);
  const environments: Controls["env"][] = [], candidates: BoundedRoutingModel[] = [], diagnostics: string[] = [];
  for (const env of ["Local", "Sandbox", "Remote"] as const) {
    try {
      const pool = compoundPool(settings, models, env);
      environments.push(env); candidates.push(...pool.candidates); diagnostics.push(...pool.diagnostics.map((entry) => `${env}: ${entry.message}`));
    } catch (error) { if (!(error instanceof MoguriError)) throw error; diagnostics.push(`${env}: ${error.message}`); }
  }
  if (!candidates.length) return unavailableKupo(diagnostics);
  return { model: { id: KUPO_MODEL_ID, name: "Kupo", contextWindow: Math.min(...candidates.map(routingWorkingWindow)),
    maxTokens: settings.limits.proposalTokens, imageInput: false, providerId: "moguri-kupo", synthetic: true, environments },
  diagnostics: [...diagnostics, "Compound work requires exact selected-Env source, owned stages and separate project-test review through the shared API. Runtime readiness still gates each actual transport. No ordinary Single or Local fallback."], capabilities: [] };
}
