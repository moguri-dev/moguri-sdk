import { customDecisionModel, decideRoute, isLoopbackModel, localDecisionModelWarning, type AutomaticKupoSettings as DecisionPolicy, type DecideRouteOptions, type DecisionModelRequest, type DecisionModelResponse, type RouteDecision } from "@moguri-dev/decision";
import { MoguriError, modelContextWindows, routingModelReady, type AutomaticKupoSettings, type BoundedRoutingModel, type Controls, type KupoDecisionModel, type ModelInfo, type RoutingDecision, type RoutingPlan, type SingleKupoSettings, type ThinkingEffort } from "../../../packages/protocol/src/index.ts";
import { CONTEXT_HEADROOM } from "./model-controls.ts";

/** Output bound of an automatic routing plan, in tokens. */
const PLAN_TOKENS = 512;
const environments = ["Local", "Sandbox", "Remote"] as const;
const effortOrder: readonly ThinkingEffort[] = ["minimal", "low", "medium", "high", "xhigh"];
const location = (model: ModelInfo) => isLoopbackModel(model) ? "local" as const : "hosted" as const;

/** The policy the decision package validates. A chosen decision model replaces the pool's own classifier. */
export function decisionPolicy(settings: AutomaticKupoSettings): DecisionPolicy {
  const { decisionModelId, ...policy } = settings;
  return decisionModelId ? { ...policy, classifierModelId: null } : policy;
}
/** The lowest effort that fits the output bound: a routing decision is a short classification. Undefined leaves a model without effort controls alone. */
export function decisionEffort(model: ModelInfo, outputTokens: number): ThinkingEffort | undefined {
  if (!model.thinkingLevels?.length) return undefined;
  const levels = model.kupoThinkingLevels ?? model.thinkingLevels;
  const effort = effortOrder.find((level) => levels.includes(level) && (model.kupoThinkingMinimumOutput?.[level] ?? 0) <= outputTokens);
  if (!effort) throw new MoguriError("routing_decision_model", `The Kupo decision model ${model.name} has no thinking effort that fits a routing decision. Choose another decision model in Kupo settings; nothing was run.`, 409);
  return effort;
}
/** The user's decision model for one request. It only routes, so it needs no place in the pool and no tools. It is refused, never replaced. */
export function decisionModel(settings: AutomaticKupoSettings, models: ModelInfo[], env: Controls["env"], request: { requiresImages?: boolean; routerInputBound?: number }): BoundedRoutingModel {
  const refuse = (problem: string) => new MoguriError("routing_decision_model", `${problem} Choose another decision model in Kupo settings, or clear it so Kupo picks one. No other model was substituted and nothing was run.`, 409);
  const model = models.find((model) => model.id === settings.decisionModelId);
  if (!model) throw refuse("The Kupo decision model is not available in this profile right now.");
  if (!isLoopbackModel(model) && !settings.allowHosted) throw refuse(`The Kupo decision model ${model.name} is on a network endpoint, and this Kupo policy does not allow hosted data.`);
  if (!routingModelReady(model, settings, env)) throw refuse(`The Kupo decision model ${model.name} cannot run in ${env}, or its context window or output bound is unknown or too small.`);
  if (request.requiresImages && !model.imageInput) throw refuse(`This chat contains images, and the Kupo decision model ${model.name} cannot read them.`);
  if ((request.routerInputBound ?? 0) + Math.min(model.maxTokens, PLAN_TOKENS) + CONTEXT_HEADROOM > (modelContextWindows(model).values[0] ?? 0)) {
    throw refuse(`This request does not fit the context window of the Kupo decision model ${model.name}.`);
  }
  decisionEffort(model, Math.min(model.maxTokens, PLAN_TOKENS));
  return { ...model, maxTokens: model.maxTokens };
}
/** Every model of the profile as a possible decision model, with the notice a client shows before the user saves it. */
export function decisionModels(settings: AutomaticKupoSettings, models: ModelInfo[], latency: (modelId: string) => number | null): KupoDecisionModel[] {
  return models.filter((model) => !model.synthetic).map((model) => {
    let reason: string | null = null;
    const usable = environments.filter((env) => {
      try { decisionModel({ ...settings, decisionModelId: model.id }, models, env, {}); return true; }
      catch (error) { if (!(error instanceof MoguriError)) throw error; reason ??= error.message; return false; }
    });
    return { modelId: model.id, name: model.name, location: location(model), environments: usable, reason: usable.length ? null : reason,
      warning: localDecisionModelWarning({ id: model.id, location: location(model) }, latency(model.id)) };
  });
}

export interface RouterCallOptions extends Omit<DecideRouteOptions<ModelInfo>, "settings" | "decisionModel" | "task" | "timeoutMs" | "requireUsage" | "maxInputBytes" | "hooks" | "onFailure" | "fallbackModelId"> {
  settings: AutomaticKupoSettings | SingleKupoSettings;
  model: ModelInfo;
}
/**
 * One routing decision made by the package's `decideRoute` while the worker carries out the model call. The service
 * keeps the budget reservation, ledger, credentials and cancellation; the package owns the pool, prompt, plan checks,
 * timing and warnings.
 */
export class RouterCall {
  /** What to record on the routing turn once the call has ended. */
  outcome: RoutingDecision | undefined;
  private readonly response = Promise.withResolvers<DecisionModelResponse>();
  private readonly result: Promise<RouteDecision<ModelInfo>>;
  private readonly dispatched: Promise<DecisionModelRequest | null>;
  private constructor(private readonly options: RouterCallOptions) {
    const { model, settings, ...route } = options, asked = Promise.withResolvers<DecisionModelRequest>();
    this.response.promise.catch(() => undefined);
    this.result = decideRoute({ ...route, settings: settings.workflow === "auto" ? decisionPolicy(settings) : settings,
      decisionModel: customDecisionModel({ id: model.id, provider: model.providerId ?? model.source ?? "custom", location: location(model),
        boundary: isLoopbackModel(model) ? "loopback" : "network",
        complete: (request) => { asked.resolve(request); return this.response.promise; } }),
      // The worker holds the chat history and its own provider timeout; the service checks metering against the reservation.
      task: [], timeoutMs: 600_000, requireUsage: false, maxInputBytes: Number.MAX_SAFE_INTEGER });
    this.dispatched = Promise.race([asked.promise, this.result.then(() => null)]);
    this.dispatched.catch(() => undefined);
  }
  /** Starts the decision and returns once it asks for its model call. `input` must be the exact routing context the worker will send. */
  static async start(options: RouterCallOptions, input?: string): Promise<RouterCall> {
    const call = new RouterCall(options), request = await call.dispatched;
    if (!request) {
      const { error } = await call.result;
      throw new MoguriError(error?.code ?? "routing_stale", error?.message ?? "The routing decision ended before its model call. Nothing was sent.", 409);
    }
    if (input !== undefined && request.messages.at(-1)?.content !== input) {
      call.abandon();
      throw new MoguriError("routing_stale", "The routing choices changed while the decision was being prepared. No request was sent.", 409);
    }
    return call;
  }
  /** Hands over the worker's reply. `read` applies the service's own checks first; what it throws is the refusal the user sees. */
  async settle(read: () => DecisionModelResponse): Promise<RoutingPlan> {
    let refused: { error: unknown } | undefined;
    try { this.response.resolve(read()); }
    catch (error) { refused = { error }; this.response.reject(error); }
    const { plan, error, latencyMs, warnings } = await this.result, { model } = this.options;
    this.outcome = { modelId: model.id, location: location(model), latencyMs, warnings };
    if (refused) throw refused.error;
    if (!plan || "cause" in plan) throw new MoguriError(error?.code ?? "routing_result", error?.message ?? "The decision returned no plan. No solver was authorized.", 409);
    return plan;
  }
  /** Releases a decision whose model call will never be answered, for example because the turn failed first. */
  abandon(): void { this.response.reject(new MoguriError("routing_abandoned", "The model call ended without an answer.", 409)); }
}
