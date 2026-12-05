import assert from "node:assert/strict";
import test from "node:test";
import type { StoredEvent } from "../packages/protocol/src/index.ts";
import { harnessUsageEstimate, mergeUsageEstimates } from "../apps/service/src/retained-telemetry.ts";

const usage = (inputTokens: number | null, outputTokens: number | null, harnessEstimatedUsd: number | null) => ({
  event_type: "agent.usage", payload: { usage: { harness: "claude-agent", nativeSessionId: "00000000-0000-4000-8000-000000000000", outcome: "completed",
    inputTokens, outputTokens, cacheReadTokens: 100, cacheWriteTokens: 10, harnessEstimatedUsd, numTurns: 1, durationMs: 1 } },
}) as unknown as StoredEvent;

test("agent harness usage reports become labelled token and USD estimates for analytics", () => {
  assert.equal(harnessUsageEstimate([]), null);
  const one = harnessUsageEstimate([usage(1000, 200, 0.25), usage(500, 100, 0.125)])!;
  assert.deepEqual(one, { inputTokens: 1720, outputTokens: 300, estimatedUsd: 0.375, knownInputTokens: 1720, knownOutputTokens: 300, knownEstimatedUsd: 0.375, estimatedCalls: 2,
    cacheReadTokens: 200, cacheWriteTokens: 20, harnessCalls: 2 });
  const partial = harnessUsageEstimate([usage(1000, 200, null)])!;
  assert.equal(partial.estimatedUsd, null, "an unknown harness cost is never zero");
  assert.equal(partial.knownEstimatedUsd, 0);
  const merged = mergeUsageEstimates({ inputTokens: 10, outputTokens: 5, estimatedUsd: 0.001, knownInputTokens: 10, knownOutputTokens: 5, knownEstimatedUsd: 0.001, estimatedCalls: 0 }, one)!;
  assert.equal(merged.inputTokens, 1730); assert.equal(merged.estimatedCalls, 2);
  assert.equal(merged.cacheReadTokens, 200, "harness cache categories survive a merge with Moguri estimates"); assert.equal(merged.harnessCalls, 2);
  assert.equal(mergeUsageEstimates({ ...merged, cacheReadTokens: undefined, cacheWriteTokens: undefined, harnessCalls: undefined })!.harnessCalls, undefined);
  assert.equal(mergeUsageEstimates(null, null), null);
});

test("the harness naming call's own estimate joins the turn estimate", () => {
  const title = { event_type: "agent.title_reported", payload: { harness: "claude-agent", title: "Generated title", expectedTitleRevision: 0, inputTokens: 40, outputTokens: 8, harnessEstimatedUsd: 0.001 } } as unknown as StoredEvent;
  const estimate = harnessUsageEstimate([usage(1000, 200, 0.25), title])!;
  assert.equal(estimate.inputTokens, 1150); assert.equal(estimate.outputTokens, 208); assert.equal(estimate.estimatedUsd, 0.251);
  assert.equal(estimate.cacheReadTokens, 100); assert.equal(estimate.harnessCalls, 2);
});
