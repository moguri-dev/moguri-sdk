import { DECISION_PROMPT, decisionModelCapability, QUESTION_GUIDANCE, systemOneAdmission, type DecisionQuestions, type JevAdmission, type LayaAdmission } from "@moguri-dev/decision";
export { DECISION_PROMPT };
import { MoguriError, parse, type Controls, type ModelInfo } from "../../../packages/protocol/src/index.ts";
import { DecisionSettingsSchema, type DecisionSettings } from "../../../packages/protocol/src/decisions.ts";
import { typedDecisionModel } from "./typed-decisions.ts";

type Rate = JevAdmission["rate"];
/** A small question for readiness checks; the real one is admitted again before anything is held or sent. */
const PROBE: DecisionQuestions = { action: { type: "choice", instructions: "Choose one.", criteria: { allow: "Allow.", deny: "Deny.", askUser: "Ask the user." } } };
export function typedAdmission(settings: DecisionSettings, rate: (modelId: string) => Rate): JevAdmission | LayaAdmission {
  if (settings.provider === "jev") return { provider: "jev", model: settings.modelId ?? "", allowHosted: settings.allowHosted, rate: settings.modelId ? rate(settings.modelId) : null };
  if (!settings.laya) throw new MoguriError("decision_unavailable", "Enter the address, checkpoint and revision of your Laya server first.", 409);
  const { baseUrl, checkpoint, revision, windowTokens } = settings.laya;
  return { provider: "laya", baseUrl, checkpoint, revision, windowTokens, allowHosted: settings.allowHosted };
}
function selected(saved: DecisionSettings, models: ModelInfo[], env: Controls["env"], rate: (modelId: string) => Rate, input: { state: string; questions: DecisionQuestions }) {
  if (saved.provider === "bounded-model") return { settings: saved, model: decisionModelCapability(saved, models, env), systemPrompt: DECISION_PROMPT, outputTokens: saved.outputTokens, typed: null };
  if (!saved.enabled) throw new MoguriError("decision_unavailable", "Turn on decision advice first.", 409);
  if (env !== "Local") throw new MoguriError("decision_env", "Jev and Laya are called from this computer, so they only work in Local chats.", 409);
  const admission = typedAdmission(saved, rate), reserved = systemOneAdmission(admission, input.state, input.questions);
  // Laya's confidence is another measure than Jev's, so it has its own thresholds.
  const settings = saved.provider === "laya" && saved.laya ? { ...saved, minimumConfidence: saved.laya.minimumConfidence, minimumProbability: saved.laya.minimumProbability } : saved;
  return { settings, model: typedDecisionModel(admission, reserved), systemPrompt: QUESTION_GUIDANCE, outputTokens: reserved.outputTokens, typed: { admission, inputTokens: reserved.inputTokens } };
}
export function decisionCapability(value: unknown, models: ModelInfo[], env: Controls["env"], rate: (modelId: string) => Rate = () => null, input = { state: "{}", questions: PROBE }) {
  const capability = selected(parse(DecisionSettingsSchema, value), models, env, rate, input), { settings } = capability;
  if (new Set(settings.technicalQuestions.map((entry) => entry.id)).size !== settings.technicalQuestions.length ||
    new Set(settings.steeringChoices.map((entry) => entry.id)).size !== settings.steeringChoices.length ||
    settings.steeringChoices.some((entry) => ["continue", "askUser"].includes(entry.id)) ||
    settings.technicalQuestions.some((entry) => !entry.question.trim() || !entry.question.isWellFormed() || entry.choices.some((choice) => !choice.trim() || !choice.isWellFormed())) ||
    settings.steeringChoices.some((entry) => !entry.text.trim() || !entry.text.isWellFormed())) throw new MoguriError("decision_policy", "Decision technical/steering delegations need distinct IDs and exact nonempty lossless user-authored choices. No user fact or instruction was inferred.", 409);
  return capability;
}
