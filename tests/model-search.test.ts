import assert from "node:assert/strict";
import test from "node:test";
import { searchModels, type ModelInfo } from "../packages/protocol/src/index.ts";

const model = (id: string, name: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, name, contextWindow: 200_000, imageInput: false, ...extra });
const models = [
  model("kupo", "Kupo", { synthetic: true }),
  model("generated-opus", "Generated Opus 9", { source: "copilot" }),
  model("generated-sonnet", "Generated Sonnet 9", { source: "copilot" }),
  model("hosted:openrouter:generated/flash", "Generated Flash", { source: "hosted", providerId: "openrouter", apiModelId: "generated/flash-preview" }),
  model("local:generated-box:tiny", "Tiny local", { source: "local", providerId: "generated-box", apiModelId: "tiny-q4" }),
  model("claude-agent:opus", "Opus (agent)", { source: "claude-agent" }),
];
const names = (query: string, provider?: (model: ModelInfo) => string | null) => searchModels(models, query, provider).map((entry) => entry.name);

test("an empty model search returns the same list in the same order", () => {
  assert.deepEqual(searchModels(models, "  "), models);
});

test("model search matches every word in any order, ignoring case and accents", () => {
  assert.deepEqual(names("9 OPUS"), ["Generated Opus 9"]);
  assert.deepEqual(names("génerated sonnet"), ["Generated Sonnet 9"]);
  assert.deepEqual(names("opus sonnet"), []);
});

test("model search also looks at the API model ID, the provider and the source", () => {
  assert.deepEqual(names("flash-preview"), ["Generated Flash"]);
  assert.deepEqual(names("openrouter"), ["Generated Flash"]);
  assert.deepEqual(names("generated-box"), ["Tiny local"]);
  assert.deepEqual(names("copilot"), ["Generated Opus 9", "Generated Sonnet 9"]);
  assert.deepEqual(names("claude code"), ["Opus (agent)"]);
  assert.deepEqual(names("local"), ["Tiny local"]);
});

test("a client's own provider label is searched too", () => {
  assert.deepEqual(names("workbench", (entry) => entry.source === "local" ? "Generated workbench" : null), ["Tiny local"]);
});

test("model search ranks a name that starts with the query first and keeps the list order for equal matches", () => {
  assert.deepEqual(names("opus"), ["Opus (agent)", "Generated Opus 9"]);
  assert.deepEqual(names("generated"), ["Generated Opus 9", "Generated Sonnet 9", "Generated Flash", "Tiny local"]);
});
