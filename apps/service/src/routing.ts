import { automaticPool as routedPool, kupoAvailability as routedKupoAvailability, kupoPool as routedSinglePool, unavailableKupo, type AutomaticPool, type KupoConstraints } from "@moguri-dev/decision";
import { KUPO_MODEL_ID, MoguriError, oneSourcePerModel, routingWorkingWindow, type AutomaticKupoSettings, type BoundedRoutingModel, type Controls, type KupoCapability, type KupoSettings, type ModelInfo } from "../../../packages/protocol/src/index.ts";
import { compoundPool } from "./compound-policy.ts";
import { decisionModel, decisionPolicy } from "./kupo-decision.ts";

export { automaticPlan, automaticReview, AUTOMATIC_COUNCIL_PROMPT, AUTOMATIC_CRITIC_PROMPT, AUTOMATIC_GATE_PROMPT, AUTOMATIC_ROUTER_PROMPT, councilPlanEligible, dynamicMode,
  routingModelReady, routingPlan, routingWorkingWindow, ROUTER_PROMPT } from "@moguri-dev/decision";
export type { BoundedRoutingModel };

/**
 * Protocol 141 (D125): a policy names offerings (`ModelInfo.id`), and each named one is what Kupo runs on. An upstream
 * model the policy does not name counts once, as its preferred source. Nothing here replaces a named offering by another provider's.
 * Protocol 145 (D130): an older version of a family is left out unless the policy names it or no newer one is available.
 */
const pooled = (settings: { approvedModelIds: string[]; classifierModelId: string | null; decisionModelId?: string | null }, models: ModelInfo[]) => {
  const named = [settings.classifierModelId, settings.decisionModelId, ...settings.approvedModelIds];
  const superseded = (model: ModelInfo) => Boolean(model.older) && !named.includes(model.id) &&
    models.some((other) => !other.older && other.family === model.family && other.providerId === model.providerId);
  return oneSourcePerModel(models.filter((model) => !superseded(model)), named);
};
export function kupoPool(settings: Parameters<typeof routedSinglePool>[0], models: ModelInfo[], env: Controls["env"], estimatedTokens = 0, constraints: KupoConstraints = {}) {
  return routedSinglePool(settings, pooled(settings, models), env, estimatedTokens, constraints);
}
/** The pool for one automatic request. A chosen decision model stands in as its classifier whenever there is something to decide. */
export function automaticPool(settings: AutomaticKupoSettings, models: ModelInfo[], env: Controls["env"], estimatedTokens = 0, constraints: KupoConstraints = {}): AutomaticPool<ModelInfo> {
  if (!settings.decisionModelId) return routedPool(settings, pooled(settings, models), env, estimatedTokens, constraints);
  const pool = routedPool(decisionPolicy(settings), pooled(settings, models), env, estimatedTokens, { ...constraints, externalClassifier: true });
  return { ...pool, classifier: pool.candidates.length > 1 ? decisionModel(settings, models, env, constraints) : null };
}
export function kupoAvailability(settings: KupoSettings, models: ModelInfo[], hardBudget: boolean): { model: ModelInfo; diagnostics: string[]; capabilities: KupoCapability[] } {
  if (settings.workflow === "auto" && settings.decisionModelId) {
    const base = routedKupoAvailability(decisionPolicy(settings), pooled(settings, models), hardBudget), refused: string[] = [];
    const environments = base.model.environments.filter((env) => {
      try { automaticPool(settings, models, env); return true; }
      catch (error) { if (!(error instanceof MoguriError)) throw error; refused.push(`${env}: ${error.message}`); return false; }
    });
    const diagnostics = [...base.diagnostics, ...refused];
    return environments.length ? { ...base, model: { ...base.model, environments }, diagnostics } : unavailableKupo(diagnostics);
  }
  if (settings.workflow !== "compound") return routedKupoAvailability(settings, pooled(settings, models), hardBudget);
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
