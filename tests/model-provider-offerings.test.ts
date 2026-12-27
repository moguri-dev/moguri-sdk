import test from "node:test";
import assert from "node:assert/strict";
import { MoguriSdk, defaultKupoSettings, defaultModelPreferences, defaultSingleKupoSettings, modelCatalogue, modelProviderChoices, oneSourcePerModel, preferredModelSource,
  selectableModels, starredModelGroups, type LocalEndpoint, type ModelInfo, type ModelOffering, type ModelProvider } from "../packages/sdk/src/index.ts";
import { fixtureProvider, setupFixture, waitFor } from "./fixture.ts";
import { routedFixture } from "./fixtures/single-routing.ts";
import { automaticPool, kupoAvailability, kupoPool } from "../apps/service/src/routing.ts";
import { localModelId } from "../apps/service/src/model-registry.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const provider = (id: string, enabled = true): ModelProvider => ({ id, name: `Generated ${id}`, source: "local", scope: "local", endpointId: id, enabled, status: "connected", diagnostic: null });
const model = (id: string, providerId: string, apiModelId: string): ModelInfo => ({ id, name: `Generated ${apiModelId}`, contextWindow: 32768, maxTokens: 128, imageInput: false,
  providerId, apiModelId, source: "local", endpointBoundary: "loopback", thinkingLevels: [], kupoThinkingLevels: [], environments: ["Local"] });
const north = model("north.shared", "north", "generated-shared"), south = model("south.shared", "south", "generated-shared"), other = model("north.other", "north", "generated-other");
const offerings = (): ModelOffering[] => [north, south, other].map((entry) => ({ model: entry, available: true }));
const ids = (models: readonly { id: string }[]) => models.map((entry) => entry.id);

test("every enabled offering of one upstream model is selectable, and the preferred source only decides uses that name no provider", () => {
  const providers = [provider("north"), provider("south")], unset = modelCatalogue(providers, offerings(), defaultModelPreferences());
  assert.deepEqual(ids(selectableModels(unset)), [north.id, south.id, other.id]);
  assert.deepEqual(unset.models.map((entry) => [entry.apiModelId, entry.sourceModelId, entry.diagnostic]), [["generated-shared", north.id, null], ["generated-other", other.id, null]]);
  const chosen = { ...defaultModelPreferences(), sources: [{ apiModelId: "generated-shared", modelId: south.id }] }, preferred = modelCatalogue(providers, offerings(), chosen);
  assert.deepEqual(ids(selectableModels(preferred)), [south.id, north.id, other.id]);
  assert.equal(preferredModelSource(preferred, selectableModels(preferred), "generated-shared")?.id, south.id);
  assert.equal(preferredModelSource(preferred, selectableModels(preferred), north.id)?.id, north.id);
  assert.equal(preferredModelSource(preferred, selectableModels(preferred), "generated-unknown"), null);
  assert.deepEqual(modelProviderChoices(preferred), [{ apiModelId: "generated-shared", name: south.name, preferredModelId: south.id, offerings: [
    { modelId: north.id, providerId: "north", providerName: "Generated north", preferred: false }, { modelId: south.id, providerId: "south", providerName: "Generated south", preferred: true }] }]);
  const southOff = modelCatalogue([provider("north"), provider("south", false)], offerings(), chosen);
  assert.deepEqual([ids(selectableModels(southOff)), southOff.models[0]!.sourceModelId], [[north.id, other.id], north.id]);
  assert.equal(preferredModelSource(southOff, selectableModels(southOff), south.id), null);
  assert.deepEqual(modelProviderChoices(southOff), []);
  const offeringOff = modelCatalogue(providers, offerings(), { ...chosen, disabledOfferings: [south.id] });
  assert.deepEqual([ids(selectableModels(offeringOff)), offeringOff.models[0]!.sourceModelId, offeringOff.models[0]!.offerings.map((entry) => entry.disabled ?? false)], [[north.id, other.id], north.id, [false, true]]);
  const modelOff = modelCatalogue(providers, offerings(), { ...chosen, disabledModels: ["generated-shared"] });
  assert.deepEqual([ids(selectableModels(modelOff)), modelOff.models[0]!.sourceModelId, modelOff.models[0]!.diagnostic], [[other.id], null, "Disabled in this profile."]);
  const noneLeft = modelCatalogue([provider("north", false), provider("south", false)], offerings(), chosen);
  assert.match(noneLeft.models[0]!.diagnostic!, /No enabled provider/);
});

test("a star belongs to one provider's offering and the model stays listed under both providers", () => {
  const { starred, groups } = starredModelGroups([north, south, other], [south.id], (providerId) => `Generated ${providerId}`);
  assert.deepEqual(ids(starred), [south.id]);
  assert.deepEqual(groups.map((group) => [group.providerId, ids(group.models)]), [["north", [north.id, other.id]], ["south", [south.id]]]);
});

test("Kupo counts an upstream model once and runs only the offerings its policy names", () => {
  const models = [north, south, other];
  assert.deepEqual(ids(oneSourcePerModel(models)), [north.id, other.id]);
  assert.deepEqual(ids(oneSourcePerModel(models, [south.id])), [south.id, other.id]);
  assert.deepEqual(ids(oneSourcePerModel(models, [north.id, south.id])), [north.id, south.id, other.id]);
  const automatic = { ...defaultKupoSettings(), allowHosted: false };
  assert.deepEqual(ids(automaticPool(automatic, models, "Local").candidates).sort(), [north.id, other.id].sort());
  assert.deepEqual(ids(automaticPool(automatic, [south, north, other], "Local").candidates).sort(), [other.id, south.id].sort());
  assert.deepEqual(ids(automaticPool({ ...automatic, approvedModelIds: [south.id, other.id] }, models, "Local").candidates).sort(), [other.id, south.id].sort());
  assert.deepEqual(ids(automaticPool({ ...automatic, approvedModelIds: [north.id, south.id] }, models, "Local").candidates).sort(), [north.id, south.id].sort());
  assert.equal(kupoAvailability(automatic, models, false).model.environments?.length, 1);
  const single = { ...defaultSingleKupoSettings(), enabled: true, classifierModelId: other.id, approvedModelIds: [south.id] };
  assert.deepEqual(ids(kupoPool(single, models, "Local").candidates), [south.id]);
  // The named provider's offering is gone: Kupo refuses, and the other provider's offering of the same model is not used.
  assert.throws(() => kupoPool(single, [north, other], "Local"), /approved solver/i);
  assert.throws(() => automaticPool({ ...automatic, approvedModelIds: [south.id] }, [north, other], "Local"), /No configured model fits/i);
  // A policy saved before protocol 141 names the offering by an ID equal to its upstream ID, and keeps exactly that offering.
  const legacy = model("generated-shared", "north", "generated-shared");
  assert.deepEqual(ids(kupoPool({ ...single, approvedModelIds: [legacy.id] }, [south, legacy, other], "Local").candidates), [legacy.id]);
});

test("Kupo uses an older version of a model family only when its policy names it", () => {
  const latest = { ...model("north.nova-2", "north", "generated-nova-2"), family: "nova" }, older = { ...model("north.nova-1", "north", "generated-nova-1"), family: "nova", older: true };
  const models = [latest, older, other], automatic = { ...defaultKupoSettings(), allowHosted: false };
  assert.deepEqual(ids(automaticPool(automatic, models, "Local").candidates).sort(), [latest.id, other.id].sort());
  assert.deepEqual(ids(automaticPool({ ...automatic, approvedModelIds: [older.id, other.id] }, models, "Local").candidates).sort(), [older.id, other.id].sort());
  // With the newest version switched off, the older one is what the user left on.
  assert.deepEqual(ids(automaticPool(automatic, [older, other], "Local").candidates).sort(), [older.id, other.id].sort());
});

test("two providers of one upstream model are both selectable, a chat runs on each, and disabling one keeps the other", async () => {
  const fixture = await setupFixture({ exposeModels: true, maxOutputTokens: 128 }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const endpoint = (id: string): LocalEndpoint => ({ id, name: `Generated ${id}`, enabled: true, baseUrl: `${fixture.baseUrl}/v1`, auth: "none",
      models: [{ id: fixture.modelId, name: "Generated shared model", contextWindow: fixture.contextWindow, maxTokens: 128, imageInput: false }] });
    const settings = sdk.settings.get()!, first = localModelId("first", fixture.modelId), second = localModelId("second", fixture.modelId);
    const selectable = () => sdk.getState().snapshot!.provider.models.filter((entry) => !entry.synthetic).map((entry) => entry.id);
    const group = () => sdk.models.catalogue().models.find((entry) => entry.apiModelId === fixture.modelId)!;
    await sdk.settings.update({ ...settings.values, localModels: [endpoint("first"), endpoint("second")] }, settings.revision);
    await waitFor(() => sdk.getState().snapshot?.provider.catalogue?.models.find((entry) => entry.apiModelId === fixture.modelId)?.offerings.every((entry) => entry.available));
    assert.deepEqual([selectable(), group().sourceModelId, group().diagnostic], [[fixture.modelId, first, second], fixture.modelId, null]);
    assert.deepEqual(sdk.models.providerChoices()[0]!.offerings.map((entry): [string, string] => [entry.modelId, entry.providerId]), [[fixture.modelId, "github-copilot"], [first, "local.first"], [second, "local.second"]]);
    for (const [modelId, providerId] of [[first, "local.first"], [second, "local.second"]] as const) {
      await sdk.slash(fixture.sessionId, `/model ${modelId}`);
      await fixture.send(`generated request for ${providerId}`);
      assert.equal((await fixture.terminal()).status, "completed");
      assert.deepEqual([fixture.session().usage.at(-1)?.modelId, fixture.session().usage.at(-1)?.providerId], [modelId, providerId]);
    }
    await sdk.models.selectSource(fixture.modelId, second);
    assert.deepEqual([selectable(), group().sourceModelId], [[second, fixture.modelId, first], second]);
    assert.equal(fixture.session().controls.modelId, second);
    await sdk.models.setFavorite(first, true);
    const starred = starredModelGroups(sdk.getState().snapshot!.provider.models, sdk.settings.get()!.values.favoriteModels ?? []);
    assert.deepEqual([starred.starred.map((entry) => entry.id), starred.groups.filter((entry) => entry.models.some((value) => value.apiModelId === fixture.modelId)).map((entry) => entry.providerId).sort()],
      [[first], ["github-copilot", "local.first", "local.second"]]);
    await sdk.models.setProviderEnabled("local.second", false);
    await waitFor(() => selectable().includes(first));
    assert.deepEqual([selectable(), group().sourceModelId], [[fixture.modelId, first], fixture.modelId]);
    assert.deepEqual(sdk.settings.get()!.values.modelPreferences!.sources, [{ apiModelId: fixture.modelId, modelId: second }]);
    assert.equal(fixture.session().controls.modelId, null);
    await assert.rejects(() => sdk.slash(fixture.sessionId, `/model ${second}`), /available/i);
    await assert.rejects(() => sdk.models.selectSource(fixture.modelId, second), /Enable and refresh/i);
    await sdk.models.setProviderEnabled("local.second", true);
    await waitFor(() => selectable().includes(second) && selectable().includes(first));
    assert.equal(group().sourceModelId, second);
    await sdk.models.setOfferingEnabled(second, false);
    assert.deepEqual([selectable(), group().sourceModelId, sdk.settings.get()!.values.modelPreferences!.disabledOfferings], [[fixture.modelId, first], fixture.modelId, [second]]);
    await sdk.slash(fixture.sessionId, `/models offering ${second} enable`);
    assert.deepEqual([selectable()[0], sdk.settings.get()!.values.modelPreferences!.disabledOfferings], [second, undefined]);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a Kupo policy naming one of two providers runs on that provider only and says so when its offering is disabled", { timeout: ciTime(30_000) }, async () => {
  const fixture = await routedFixture(), apiModelId = fixture.solver.modelId;
  const second = await fixtureProvider({ modelId: apiModelId, maxOutputTokens: 128, exposeModels: true, replyText: "Generated second provider answer." });
  try {
    const settings = structuredClone(fixture.sdk.settings.get()!.values), chosen = localModelId("generated-second", apiModelId);
    settings.localModels.push({ id: "generated-second", name: "Generated second provider", enabled: true, baseUrl: `${second.baseUrl}/v1`, auth: "none",
      models: [{ id: apiModelId, name: "Generated routed solver", contextWindow: 16384, maxTokens: 128, imageInput: false }] });
    await fixture.sdk.settings.update(settings, fixture.sdk.settings.get()!.revision); await fixture.sdk.models.refresh();
    await waitFor(() => fixture.sdk.getState().snapshot?.provider.models.some((entry) => entry.id === chosen));
    assert.equal(fixture.sdk.models.catalogue().models.find((entry) => entry.apiModelId === apiModelId)!.sourceModelId, fixture.solverId);
    await fixture.sdk.routing.configure({ ...fixture.sdk.routing.policy()!, approvedModelIds: [chosen] }, fixture.sdk.settings.get()!.revision);
    fixture.options.replyText = JSON.stringify({ pattern: "single", modelId: chosen, confidence: 0.95, reason: "Generated classifier advice, never user instructions or permissions." });
    await fixture.select(); await fixture.send("Generated task for the named provider."); await fixture.terminal(); await fixture.sdk.refresh();
    assert.equal(fixture.session().status, "completed");
    assert.deepEqual(fixture.session().usage.map((usage) => [usage.role, usage.providerId]), [["router", "github-copilot"], ["solver", "local.generated-second"]]);
    assert.deepEqual([fixture.solver.requests.length, second.requests.length], [0, 1]);
    await fixture.sdk.models.setOfferingEnabled(chosen, false);
    const kupo = fixture.sdk.getState().snapshot!;
    assert.equal(kupo.provider.models.some((entry) => entry.id === fixture.solverId), true);
    assert.match(JSON.stringify(kupo.routingDiagnostics), /No explicitly approved solver/);
    await assert.rejects(() => fixture.send("Generated task after the named offering was disabled."), /approved solver|Kupo/i);
    assert.deepEqual([fixture.solver.requests.length, second.requests.length], [0, 1]);
  } finally { try { await fixture.close(); } finally { await second.close(); } }
});
