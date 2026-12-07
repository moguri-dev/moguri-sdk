import assert from "node:assert/strict";
import test from "node:test";
import { fallbackUnavailableDefaultModel, resolveControls, type Controls } from "../packages/protocol/src/index.ts";

const revisions = { settingsRevision: 1, projectRevision: null };
const chat = (modelId: string | null, updatedAt: string, extra: Partial<Controls> = {}) =>
  ({ updatedAt, controls: { env: "Local", modelId, autonomy: "Manual", budget: { kind: "unlimited" }, ...extra } as Controls });

test("a retired saved default falls back to the latest chat's offered model, effort and context window", () => {
  const resolved = resolveControls([{ source: "global", values: { modelId: "generated-retired", modelOptions: { thinkingEffort: "high" } } }], revisions);
  const offered = (id: string) => id !== "generated-retired";
  const result = fallbackUnavailableDefaultModel(resolved, offered, [
    chat("generated-old", "2026-01-01T00:00:00.000Z"),
    chat("generated-latest", "2026-02-01T00:00:00.000Z", { modelOptions: { thinkingEffort: "low", contextWindow: 200_000 } }),
    chat("generated-retired", "2026-03-01T00:00:00.000Z"),
  ]);
  assert.equal(result.controls.modelId, "generated-latest");
  assert.deepEqual(result.controls.modelOptions, { thinkingEffort: "low", contextWindow: 200_000 });
  assert.equal(result.defaults.sources.modelId, "last-used");
  assert.equal(result.defaults.sources.modelOptions, "last-used");
});

test("offered defaults, explicit session choices and chats with no offered model keep their meaning", () => {
  const saved = resolveControls([{ source: "profile", values: { modelId: "generated-ok" } }], revisions);
  assert.equal(fallbackUnavailableDefaultModel(saved, () => true, []), saved);
  const explicit = resolveControls([{ source: "session", values: { modelId: "generated-retired" } }], revisions);
  assert.equal(fallbackUnavailableDefaultModel(explicit, () => false, [chat("generated-ok", "2026-01-01T00:00:00.000Z")]), explicit);
  const nothing = fallbackUnavailableDefaultModel(resolveControls([{ source: "global", values: { modelId: "generated-retired" } }], revisions), () => false, []);
  assert.equal(nothing.controls.modelId, null); assert.equal(nothing.defaults.sources.modelId, "factory");
});
