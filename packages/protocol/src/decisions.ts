import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { MoguriError } from "./core.ts";
import { successfulRoleEntry } from "./role-sequences.ts";
import type { BudgetEntry } from "./budgets.ts";
import { OwnedModelTransportSchema } from "./owned-model-transports.ts";
import { LAYA_MAX_WINDOW, LAYA_MIN_WINDOW, DecisionAdviceSchema, DecisionAnswerSchema, DecisionAnswersSchema, DecisionQuestionSchema, DecisionQuestionsSchema, type DecisionAdvice, type DecisionQuestions } from "@moguri-dev/decision/shared";
export { DecisionAdviceSchema, DecisionAnswerSchema, DecisionAnswersSchema, DecisionQuestionSchema, DecisionQuestionsSchema };
export type { DecisionAdvice, DecisionQuestions };

const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const name = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" });
const probability = Type.Number({ minimum: 0, maximum: 1 });
const id = Type.String({ minLength: 1, maxLength: 128 });
/** Decision services that answer typed questions and are not chat models. */
export type TypedDecisionProviderId = "jev" | "laya";
export const LayaSettingsSchema = object({
  baseUrl: Type.String({ minLength: 1, maxLength: 2048 }), checkpoint: Type.Union([Type.Literal("english"), Type.Literal("multilingual"), Type.Literal("typed-decisions")]), revision: Type.String({ pattern: "^(?:[a-f0-9]{40})?$" }),
  windowTokens: Type.Integer({ minimum: LAYA_MIN_WINDOW, maximum: LAYA_MAX_WINDOW }), auth: Type.Boolean(), minimumConfidence: probability, minimumProbability: probability,
});
export type LayaSettings = Static<typeof LayaSettingsSchema>;
export const defaultLayaSettings = (): LayaSettings => ({ baseUrl: "http://127.0.0.1:8000", checkpoint: "multilingual", revision: "", windowTokens: 1024, auth: false, minimumConfidence: 0.95, minimumProbability: 0.95 });
export const DecisionSettingsSchema = object({
  enabled: Type.Boolean(), provider: Type.Union([Type.Literal("bounded-model"), Type.Literal("jev"), Type.Literal("laya")]), modelId: Type.Union([id, Type.Null()]),
  allowHosted: Type.Boolean(), outputTokens: Type.Integer({ minimum: 32, maximum: 4096 }), timeoutMs: Type.Integer({ minimum: 1000, maximum: 60000 }),
  maxCallsPerTurn: Type.Integer({ minimum: 1, maximum: 16 }), minimumConfidence: probability, minimumProbability: probability,
  reviewDelegatedTools: Type.Boolean(),
  technicalQuestions: Type.Array(object({ id, kind: Type.Literal("technical-choice"), question: Type.String({ minLength: 1, maxLength: 16384 }),
    choices: Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { minItems: 2, maxItems: 8, uniqueItems: true }) }), { maxItems: 32 }),
  /** Kept apart from the model ID and thresholds above, so switching providers loses neither. */
  laya: Type.Optional(LayaSettingsSchema),
  steering: Type.Boolean(), steeringChoices: Type.Array(object({ id: name, text: Type.String({ minLength: 1, maxLength: 1024 }) }), { maxItems: 6 }),
});
export type DecisionSettings = Static<typeof DecisionSettingsSchema>;
export const defaultDecisionSettings = (): DecisionSettings => ({ enabled: false, provider: "bounded-model", modelId: null, allowHosted: false,
  outputTokens: 512, timeoutMs: 15000, maxCallsPerTurn: 4, minimumConfidence: 0.9, minimumProbability: 0.9,
  reviewDelegatedTools: true, technicalQuestions: [], steering: false, steeringChoices: [] });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" }), maybeId = Type.Union([id, Type.Null()]), maybeHash = Type.Union([hash, Type.Null()]);
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }), time = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
const diagnostic = Type.Union([Type.String({ minLength: 1, maxLength: 4000 }), Type.Null()]);
export const DecisionEvidenceSchema = object({ decisionId: id, stepId: id, inputDigest: hash, modelInputDigest: hash, resultDigest: hash, adviceDigest: hash });
export type DecisionEvidence = Static<typeof DecisionEvidenceSchema>;
export const DecisionSourceSchema = Type.Union([
  object({ kind: Type.Literal("tool"), parentStepId: id, callId: id, approvalId: id, argumentsDigest: hash, delegationId: id }),
  object({ kind: Type.Literal("question"), parentStepId: id, callId: id, questionId: id, questionRevision: revision, delegationId: id }),
  object({ kind: Type.Literal("steering"), parentStepId: id, boundaryId: id, queueRevision: revision, delegationId: id }),
]);
export type DecisionSource = Static<typeof DecisionSourceSchema>;
const LocalDecisionDocumentSchema = object({
  format: Type.Literal("moguri-owned-decision"), version: Type.Literal(1), sessionId: id, turnId: id, source: DecisionSourceSchema,
  root: Type.Union([object({ root: Type.String({ minLength: 1, maxLength: 4096 }), device: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }), inode: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }) }), Type.Null()]),
  state: Type.String({ maxLength: 65536 }), questions: DecisionQuestionsSchema, settings: DecisionSettingsSchema,
  modelJson: Type.String({ minLength: 1, maxLength: 16384 }), systemPrompt: Type.String({ minLength: 1, maxLength: 8192 }),
  inputBound: revision, outputBound: Type.Integer({ minimum: 1, maximum: 4096 }),
  bindingDigest: hash, policyDigest: hash, policyJson: Type.String({ minLength: 1, maxLength: 128 * 1024 }),
});
export const DecisionDocumentSchema = Type.Union([LocalDecisionDocumentSchema,
  object({ ...LocalDecisionDocumentSchema.properties, version: Type.Literal(2), root: Type.Null(), transport: OwnedModelTransportSchema })]);
export type DecisionDocument = Static<typeof DecisionDocumentSchema>;
const LocalDecisionRecordSchema = object({
  version: Type.Literal(1), id, profileId: id, sessionId: id, turnId: id, ownerSessionId: id, ownerTurnId: maybeId,
  projectId: maybeId, workspaceId: maybeId, env: Type.Literal("Local"), kind: Type.Union([Type.Literal("tool"), Type.Literal("question"), Type.Literal("steering")]),
  source: DecisionSourceSchema, sourceDigest: hash, bindingDigest: hash, policyDigest: hash, inputDigest: hash,
  modelId: id, providerId: id, apiModelId: id, role: Type.Union([Type.Literal("decision"), Type.Literal("steering")]), inputBound: revision, outputBound: revision,
  revision, createdAt: time, updatedAt: time,
  status: Type.Union([Type.Literal("pending"), Type.Literal("running"), Type.Literal("ready"), Type.Literal("applied"), Type.Literal("rejected"), Type.Literal("failed"), Type.Literal("partial")]),
  stepId: maybeId, actualInputDigest: maybeHash, resultDigest: maybeHash, adviceDigest: maybeHash,
  modelOutcome: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
  workerOutcome: Type.Union([Type.Literal("completed"), Type.Literal("stopped"), Type.Literal("failed"), Type.Literal("partial"), Type.Null()]),
  cancellation: Type.Union([Type.Literal("none"), Type.Literal("requested"), Type.Literal("acknowledged"), Type.Literal("unconfirmed")]),
  cleanup: Type.Union([Type.Literal("pending"), Type.Literal("owned-worker-stopped"), Type.Literal("unconfirmed")]),
  applied: Type.Union([object({ actor: Type.Literal("decision-provider"), choice: name, effectDigest: hash, at: time }), Type.Null()]), diagnostic,
});
export const DecisionRecordSchema = Type.Union([LocalDecisionRecordSchema, object({
  ...LocalDecisionRecordSchema.properties, version: Type.Literal(2), env: Type.Union([Type.Literal("Remote"), Type.Literal("Sandbox")]),
  transport: OwnedModelTransportSchema,
  cleanup: Type.Union([Type.Literal("pending"), Type.Literal("owned-role-acknowledged"), Type.Literal("unconfirmed")]),
})]);
export type DecisionRecord = Static<typeof DecisionRecordSchema>;
export const decisionCleanup = (record: DecisionRecord) => record.version === 1 ? "owned-worker-stopped" as const : "owned-role-acknowledged" as const;
export function decisionEvidence(record: DecisionRecord): DecisionEvidence {
  if (!["ready", "applied"].includes(record.status) || !record.stepId || !record.actualInputDigest || !record.resultDigest || !record.adviceDigest)
    throw new MoguriError("decision_evidence", "The original complete model step/input/result/advice evidence is missing. No actor or authority was inferred.", 409);
  return { decisionId: record.id, stepId: record.stepId, inputDigest: record.inputDigest, modelInputDigest: record.actualInputDigest, resultDigest: record.resultDigest, adviceDigest: record.adviceDigest };
}
export const activeDecision = (record: DecisionRecord) => ["pending", "running", "ready"].includes(record.status);
function corrupt(message: string): never { throw new MoguriError("decision_corrupt", `${message} State was preserved; no decision, human actor, permission or replay was adopted.`, 409); }
export function projectDecision(previous: DecisionRecord | undefined, value: unknown): DecisionRecord {
  if (!Value.Check(DecisionRecordSchema, value)) corrupt("Owned decision has an unsupported shape/version.");
  const next = value;
  if (next.version === 2 && next.transport.env !== next.env) corrupt("Actual decision transport does not match its recorded environment.");
  if (next.kind !== next.source.kind || next.role !== (next.kind === "steering" ? "steering" : "decision") ||
    ![next.createdAt, next.updatedAt].every((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value) ||
    next.projectId === null && next.workspaceId !== null || next.outputBound < 1 || !Number.isSafeInteger(next.inputBound + next.outputBound)) corrupt("Decision source, actual role, bounds or observations disagree.");
  if ((next.stepId === null) !== (next.actualInputDigest === null) || next.stepId === null && (next.resultDigest !== null || next.adviceDigest !== null || next.modelOutcome !== null) ||
    (next.resultDigest === null) !== (next.modelOutcome === null) || next.adviceDigest !== null && next.resultDigest === null ||
    ["ready", "applied"].includes(next.status) && (!next.stepId || !next.resultDigest || !next.adviceDigest || next.modelOutcome !== "stop" ||
      next.workerOutcome !== "completed" || next.cleanup !== decisionCleanup(next) || next.cancellation !== "none" || next.diagnostic !== null) ||
    next.status === "applied" && !next.applied || next.status !== "applied" && next.applied !== null ||
    ["rejected", "failed", "partial"].includes(next.status) && !next.diagnostic) corrupt("Decision outcome contradicts actual bounded result, worker cleanup or applied actor.");
  if (!previous) {
    if (next.revision !== 0 || next.status !== "pending" || next.createdAt !== next.updatedAt || next.stepId || next.workerOutcome || next.cancellation !== "none" ||
      next.cleanup !== "pending" || next.diagnostic) corrupt("A decision must begin with exact undispatched original request intent.");
  } else {
    const lateResult = previous.version === 2 && ["rejected", "failed", "partial"].includes(previous.status) && next.status === previous.status &&
      previous.stepId !== null && previous.resultDigest === null && next.resultDigest !== null && next.adviceDigest === null &&
      next.workerOutcome === previous.workerOutcome && next.cancellation === previous.cancellation && next.cleanup === previous.cleanup &&
      next.diagnostic === previous.diagnostic;
    const immutable = ["version", "id", "profileId", "sessionId", "turnId", "ownerSessionId", "ownerTurnId", "projectId", "workspaceId", "env", "kind",
      "sourceDigest", "bindingDigest", "policyDigest", "inputDigest", "modelId", "providerId", "apiModelId", "role", "inputBound", "outputBound", "createdAt"] as const;
    if (!activeDecision(previous) && !lateResult || next.revision !== previous.revision + 1 || immutable.some((key) => previous[key] !== next[key]) ||
      JSON.stringify(previous.source) !== JSON.stringify(next.source) ||
      (previous.version === 2 || next.version === 2) && (previous.version !== 2 || next.version !== 2 || JSON.stringify(previous.transport) !== JSON.stringify(next.transport)) ||
      (["stepId", "actualInputDigest", "resultDigest", "adviceDigest", "modelOutcome", "workerOutcome"] as const).some((key) => previous[key] !== null && previous[key] !== next[key]) ||
      previous.cancellation !== "none" && next.cancellation === "none" ||
      previous.cleanup !== "pending" && previous.cleanup !== next.cleanup) corrupt("Original decision owner/request/model, observations or terminal work changed/replayed.");
    if (next.stepId !== null && previous.stepId === null && (previous.status !== "pending" || next.status !== "running") ||
      next.status === "applied" && previous.status !== "ready") corrupt("A decision call or effect lacks its exact serial original boundary.");
  }
  return structuredClone(next);
}
export function validateDecisionLedger(records: DecisionRecord[], entries: BudgetEntry[]): void {
  const used = new Set<string>();
  for (const record of records) {
    if (record.stepId === null) continue;
    const entry = entries.find((entry) => entry.id === record.stepId);
    if (used.has(record.stepId) || !entry || entry.sessionId !== record.sessionId || entry.turnId !== record.turnId || entry.ownerSessionId !== record.ownerSessionId ||
      (entry.ownerTurnId ?? null) !== record.ownerTurnId || entry.projectId !== record.projectId || entry.env !== record.env || entry.role !== record.role ||
      entry.modelId !== record.modelId || entry.providerId !== record.providerId || entry.apiModelId !== record.apiModelId ||
      entry.inputEstimate === null || entry.inputEstimate > record.inputBound || entry.outputLimit !== record.outputBound ||
      ["ready", "applied"].includes(record.status) && !successfulRoleEntry(entry)) corrupt("Actual decision has no matching original bounded profile-owned model entry.");
    used.add(record.stepId);
  }
}
export const DecisionQuerySchema = Type.Union([
  object({ type: Type.Literal("decisions.status"), sessionId: id }),
  object({ type: Type.Literal("decisions.read"), decisionId: id }),
  object({ type: Type.Literal("decisions.providers"), check: Type.Boolean() }),
]);
export type DecisionQuery = Static<typeof DecisionQuerySchema>;
export const isDecisionQuery = (value: unknown): value is DecisionQuery => Value.Check(DecisionQuerySchema, value);
const typedProvider = Type.Union([Type.Literal("jev"), Type.Literal("laya")]);
export const DecisionCommandSchema = Type.Union([
  object({ type: Type.Literal("decisions.stop"), decisionId: id }),
  object({ type: Type.Literal("decisions.key.set"), provider: typedProvider, key: Type.String({ minLength: 1, maxLength: 4096, pattern: "^[\\x21-\\x7e]+$" }) }),
  object({ type: Type.Literal("decisions.key.clear"), provider: typedProvider }),
]);
export type DecisionCommand = Static<typeof DecisionCommandSchema>;
export const isDecisionCommand = (value: unknown): value is DecisionCommand => Value.Check(DecisionCommandSchema, value);
/** `qualified` stays false until recorded live runs show a provider's answers can be trusted for this work. */
export interface DecisionProviderStatus {
  provider: DecisionSettings["provider"]; name: string; selected: boolean; ready: boolean; reason: string; qualified: boolean; keySaved: boolean | null;
  /** Laya only, after a check: each loaded checkpoint and its revision. */
  loaded?: Record<string, string | null>;
}
export type DecisionResponse =
  | { type: "decisions.providers"; providers: DecisionProviderStatus[] }
  | { type: "decisions.status"; ready: boolean; provider: DecisionSettings["provider"]; modelId: string | null; reason: string; outputBound: number | null }
  | { type: "decisions.read"; decision: DecisionRecord; input: DecisionDocument; result: string | null; advice: DecisionAdvice | null };
