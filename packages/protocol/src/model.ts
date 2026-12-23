import { Type, type Static } from "typebox";
import { KupoModeSchema, type KupoMode } from "./kupo-modes.ts";
import { MIN_WORKING_CONTEXT, ModelOptionsSchema, ThinkingEffortSchema, modelContextWindows, supportsModelContextWindow, type ModelContextWindows, type ModelOptions, type ModelWindowCapability, type ThinkingEffort } from "@moguri-dev/decision/shared";
export { MIN_WORKING_CONTEXT, ModelOptionsSchema, ThinkingEffortSchema, modelContextWindows, supportsModelContextWindow };
export type { ModelContextWindows, ModelOptions, ModelWindowCapability, ThinkingEffort };


export function supportedThinkingEffort(preferred: ThinkingEffort, supported: readonly ThinkingEffort[]): ThinkingEffort | undefined {
  const order: readonly ThinkingEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return supported.includes(preferred) ? preferred :
    order.slice(order.indexOf(preferred) + 1).find((effort) => supported.includes(effort)) ??
    [...order].reverse().find((effort) => supported.includes(effort));
}
export const ModelSelectionSchema = Type.Object({
  modelId: Type.String({ minLength: 1, maxLength: 128 }),
  thinkingEffort: Type.Optional(ThinkingEffortSchema),
  preferredThinkingEffort: Type.Optional(ThinkingEffortSchema),
  kupoMode: Type.Optional(KupoModeSchema),
}, { additionalProperties: false });
export type ModelSelection = Static<typeof ModelSelectionSchema>;
export function modelSelection(controls: { modelId: string | null; modelOptions?: ModelOptions; preferredThinkingEffort?: ThinkingEffort; kupoMode?: KupoMode }): ModelSelection | null {
  return controls.modelId === null ? null : { modelId: controls.modelId,
    ...(controls.modelId === "kupo" && controls.kupoMode ? { kupoMode: controls.kupoMode } : {}),
    ...(controls.preferredThinkingEffort !== undefined ? { preferredThinkingEffort: controls.preferredThinkingEffort } : {}),
    ...(controls.modelOptions?.thinkingEffort !== undefined ? { thinkingEffort: controls.modelOptions.thinkingEffort } : {}) };
}
export const ModelStreamObservationSchema = Type.Object({
  firstOutputMs: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  streamMs: Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()]),
  outputEvents: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  cacheReadReported: Type.Boolean(), cacheWriteReported: Type.Boolean(),
}, { additionalProperties: false });
export type ModelStreamObservation = Static<typeof ModelStreamObservationSchema>;
export interface ModelContextPreview {
  estimatedTokens: number;
  contextWindow: number | null;
  modelMaximum: number | null;
  source: "estimated";
  windows: ModelContextWindows | null;
}
