import assert from "node:assert/strict";
import test from "node:test";
import { modelCatalogue, savedModelProblem, selectableModels, type ModelInfo, type ModelPreferences, type ModelProvider, type ProviderState } from "../packages/sdk/src/index.ts";

const model = (id: string, providerId: string, name = "Generated model"): ModelInfo => ({ id, name, apiModelId: "generated-model", providerId, source: "hosted", contextWindow: 200_000, maxTokens: 8192 } as unknown as ModelInfo);
const provider = (id: string, name: string, change: Partial<ModelProvider> = {}): ModelProvider => ({ id, name, source: "hosted", status: "connected", diagnostic: null, enabled: true, scope: "hosted", endpointId: null, ...change } as ModelProvider);
const none: ModelPreferences = { disabledProviders: [], disabledModels: [], sources: [] };
function state(providers: ModelProvider[], offered: ModelInfo[], preferences: Partial<ModelPreferences> = {}): ProviderState {
  const catalogue = modelCatalogue(providers, offered.map((value) => ({ model: value, available: true })), { ...none, ...preferences });
  return { status: "connected", models: selectableModels(catalogue), login: null, diagnostic: null, catalogue };
}
const ID = "hosted.openrouter.generated", OPENROUTER = "hosted.openrouter";

test("a usable saved model, no model and Kupo have no problem", () => {
  const usable = state([provider(OPENROUTER, "OpenRouter")], [model(ID, OPENROUTER)]);
  assert.equal(savedModelProblem(usable, ID), null);
  assert.equal(savedModelProblem(usable, null), null);
  assert.equal(savedModelProblem(usable, "kupo"), null, "Kupo explains itself");
});
test("turned off in Settings: the model, this one offering, or its provider", () => {
  const on = [provider(OPENROUTER, "OpenRouter")], offered = [model(ID, OPENROUTER)];
  assert.deepEqual(savedModelProblem(state(on, offered, { disabledModels: ["generated-model"] }), ID),
    { reason: "model-off", message: "Generated model is turned off in Settings. Turn it on or choose another model.", setting: "models", providerId: OPENROUTER });
  assert.equal(savedModelProblem(state(on, offered, { disabledOfferings: [ID] }), ID)?.message, "Generated model from OpenRouter is turned off in Settings. Turn it on or choose another model.");
  assert.deepEqual(savedModelProblem(state([provider(OPENROUTER, "OpenRouter", { enabled: false })], offered), ID),
    { reason: "provider-off", message: "OpenRouter is turned off in Settings, so Generated model can't be used. Turn OpenRouter on or choose another model.", setting: "providers", providerId: OPENROUTER });
});
test("the provider is disconnected, with its own reason when it gave one", () => {
  assert.deepEqual(savedModelProblem(state([provider(OPENROUTER, "OpenRouter", { status: "disconnected" })], []), ID),
    { reason: "disconnected", message: `OpenRouter is not connected, so ${ID} can't be used. Connect it or choose another model.`, setting: "providers", providerId: OPENROUTER });
  assert.equal(savedModelProblem(state([provider(OPENROUTER, "OpenRouter", { status: "error", diagnostic: "The key was refused." })], []), ID)?.message,
    `OpenRouter is not connected, so ${ID} can't be used: The key was refused. Connect it or choose another model.`);
  assert.equal(savedModelProblem(state([], []), ID)?.reason, "disconnected", "a provider that was removed");
});
test("still checking says to wait and links nowhere", () => {
  assert.deepEqual(savedModelProblem(state([provider(OPENROUTER, "OpenRouter", { status: "connecting" })], []), ID),
    { reason: "checking", message: `Still checking whether OpenRouter offers ${ID}. This updates by itself.`, setting: null, providerId: OPENROUTER });
  assert.equal(savedModelProblem({ status: "connecting", models: [], diagnostic: null }, "gpt-generated")?.reason, "checking");
});
test("connected but not listed any more", () => {
  assert.deepEqual(savedModelProblem(state([provider(OPENROUTER, "OpenRouter")], []), ID),
    { reason: "not-offered", message: `OpenRouter no longer offers ${ID}. Choose another model.`, setting: null, providerId: OPENROUTER });
  const unavailable = modelCatalogue([provider(OPENROUTER, "OpenRouter")], [{ model: model(ID, OPENROUTER), available: false }], none);
  assert.equal(savedModelProblem({ status: "connected", models: [], diagnostic: null, catalogue: unavailable }, ID)?.message, "OpenRouter no longer offers Generated model. Choose another model.");
});
test("the provider is found from the ID when nothing lists the model", () => {
  const providers = [provider("github-copilot", "GitHub Copilot", { source: "copilot", scope: "copilot", status: "disconnected" }), provider("local.box", "Generated box", { source: "local", scope: "local", status: "error" }),
    provider("claude-agent", "Claude Agent", { source: "claude-agent", scope: "agent", status: "disconnected" })];
  const named = (id: string) => savedModelProblem(state(providers, []), id)?.providerId;
  assert.deepEqual([named("local.box.0123"), named("claude-agent.opus"), named("gpt-generated")], ["local.box", "claude-agent", "github-copilot"]);
});
