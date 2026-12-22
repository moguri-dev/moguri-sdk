import { DECISION_PROMPT, decisionModelCapability } from "@moguri-dev/decision";
export { DECISION_PROMPT };
import { MoguriError, parse, type Controls, type ModelInfo } from "../../../packages/protocol/src/index.ts";
import { DecisionSettingsSchema } from "../../../packages/protocol/src/decisions.ts";

export function decisionCapability(value: unknown, models: ModelInfo[], env: Controls["env"]) {
  const settings = parse(DecisionSettingsSchema, value);
  const model = decisionModelCapability(settings, models, env);
  if (new Set(settings.technicalQuestions.map((entry) => entry.id)).size !== settings.technicalQuestions.length ||
    new Set(settings.steeringChoices.map((entry) => entry.id)).size !== settings.steeringChoices.length ||
    settings.steeringChoices.some((entry) => ["continue", "askUser"].includes(entry.id)) ||
    settings.technicalQuestions.some((entry) => !entry.question.trim() || !entry.question.isWellFormed() || entry.choices.some((choice) => !choice.trim() || !choice.isWellFormed())) ||
    settings.steeringChoices.some((entry) => !entry.text.trim() || !entry.text.isWellFormed())) throw new MoguriError("decision_policy", "Decision technical/steering delegations need distinct IDs and exact nonempty lossless user-authored choices. No user fact or instruction was inferred.", 409);
  return { settings, model, systemPrompt: DECISION_PROMPT };
}
