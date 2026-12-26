import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FAVORITE_MODELS, MoguriSdk, starredModelGroups } from "../packages/sdk/src/index.ts";
import { setupFixture } from "./fixture.ts";
import { command, enable, errorCode, pair } from "./fixtures/phone.ts";

test("starredModelGroups lists starred models first and keeps every model under its provider, in the given order", () => {
  const model = (id: string, providerId?: string) => ({ id, name: `Generated ${id}`, ...(providerId ? { providerId } : {}) });
  const models = [model("generated-a.shared", "generated-a"), model("generated-b.shared", "generated-b"), model("generated-a.small", "generated-a"), model("generated-loose"), model("generated-b.large", "generated-b")];
  const names: Record<string, string> = { "generated-a": "Generated provider A" };
  const result = starredModelGroups(models, ["generated-b.large", "generated-retired", "generated-a.shared"], (providerId) => providerId ? names[providerId] : null);
  assert.deepEqual(result.starred.map((entry) => entry.id), ["generated-a.shared", "generated-b.large"], "input order, not star order, so a search result stays ranked");
  assert.deepEqual(result.groups.map((group) => [group.providerId, group.name, group.models.map((entry) => entry.id)]), [
    ["generated-a", "Generated provider A", ["generated-a.shared", "generated-a.small"]],
    ["generated-b", "generated-b", ["generated-b.shared", "generated-b.large"]],
    [null, "Other", ["generated-loose"]]]);
  assert.equal(result.groups[0]!.models[0], result.starred[0], "a starred model stays in its provider group");
  assert.deepEqual(starredModelGroups(models, undefined), { starred: [], groups: result.groups.map((group) => ({ ...group, name: group.providerId ?? "Other" })) });
  assert.deepEqual(starredModelGroups([], ["generated-a.shared"]), { starred: [], groups: [] });
});

test("models.favorite.set stars a known offering, unstars a stale one and never touches permissions", async () => {
  const fixture = await setupFixture();
  const original = fixture.provider.state.models[0]!;
  const generated = Array.from({ length: 2 }, (_, index) => ({ ...original, id: `generated-star-model-${index + 1}`, apiModelId: `generated-star-model-${index + 1}`, name: `Generated star model ${index + 1}` }));
  fixture.provider.state.models.push(...generated); fixture.provider.onChange();
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    const settings = () => fixture.service.controller.snapshot().settings, before = settings();
    await sdk.models.setFavorite(generated[1]!.id, true);
    assert.deepEqual(settings().values.favoriteModels, [generated[1]!.id]);
    assert.deepEqual([settings().revision, settings().permissionRevision], [before.revision + 1, before.permissionRevision]);
    await sdk.refresh();
    await sdk.models.setFavorite(generated[1]!.id, true, 0);
    assert.equal(settings().revision, before.revision + 1, "starring a starred model records nothing");
    await assert.rejects(() => sdk.models.setFavorite(fixture.modelId, true, 0), /Another client changed settings/);
    await assert.rejects(() => sdk.models.setFavorite("generated-unknown-model", true), /offers now/);
    await sdk.models.setEnabled(generated[0]!.apiModelId, false); await sdk.refresh();
    assert.equal(sdk.getState().snapshot!.provider.models.some((model) => model.id === generated[0]!.id), false);
    await sdk.models.setFavorite(generated[0]!.id, true); await sdk.refresh();
    assert.deepEqual(settings().values.favoriteModels, [generated[1]!.id, generated[0]!.id], "a disabled offering is still a known one, and stars keep their order");

    const current = settings();
    await sdk.settings.update({ ...current.values, favoriteModels: [...current.values.favoriteModels!, "generated-retired-model"] }, current.revision); await sdk.refresh();
    await sdk.models.setFavorite("generated-retired-model", false); await sdk.refresh();
    await sdk.models.setFavorite(generated[1]!.id, false); await sdk.refresh();
    await sdk.models.setFavorite(generated[0]!.id, false); await sdk.refresh();
    assert.equal(Object.hasOwn(settings().values, "favoriteModels"), false, "the last star removed leaves no empty list");
    assert.equal(settings().permissionRevision, before.permissionRevision + 1, "only disabling the model changed permissions");

    const values = settings().values, update = (favoriteModels: unknown) => sdk.settings.update({ ...values, favoriteModels } as never, settings().revision);
    await assert.rejects(() => update(["generated-twice", "generated-twice"]));
    await assert.rejects(() => update(Array.from({ length: MAX_FAVORITE_MODELS + 1 }, (_, index) => `generated-${index}`)));
    await assert.rejects(() => update([""]));
    await assert.rejects(() => update("generated-model"));
    await update(Array.from({ length: MAX_FAVORITE_MODELS }, (_, index) => `generated-${index}`)); await sdk.refresh();
    await assert.rejects(() => sdk.models.setFavorite(fixture.modelId, true), /Unstar one first/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a paired phone stars a model but cannot change a model's source or availability", async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    const origin = await enable(sdk), device = await pair(sdk, origin), settings = () => fixture.service.controller.snapshot().settings;
    const starred = await command(origin, device.token, { type: "models.favorite.set", modelId: fixture.modelId, favorite: true, expectedRevision: settings().revision });
    assert.equal(starred.status, 200);
    assert.deepEqual(settings().values.favoriteModels, [fixture.modelId]);
    for (const refused of [{ type: "models.favorite.set", modelId: fixture.modelId, favorite: false, expectedRevision: settings().revision, generated: 1 },
      { type: "models.source.select", apiModelId: fixture.modelId, modelId: fixture.modelId, expectedRevision: settings().revision },
      { type: "models.model.set", apiModelId: fixture.modelId, enabled: false, expectedRevision: settings().revision }]) {
      const response = await command(origin, device.token, refused);
      assert.deepEqual([response.status, await errorCode(response)], [403, "phone_scope"], JSON.stringify(refused));
    }
    assert.deepEqual(settings().values.favoriteModels, [fixture.modelId]);
  } finally { sdk.disconnect(); await fixture.close(); }
});
