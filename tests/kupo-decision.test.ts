import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";
import { automaticPool, kupoAvailability } from "../apps/service/src/routing.ts";
import { decisionEffort, decisionModels, RouterCall } from "../apps/service/src/kupo-decision.ts";
import { EventStore, kupoDecisionSchemaMarker } from "../apps/service/src/store.ts";
import { AutomaticKupoSettingsSchema, defaultKupoSettings, executeSlash, phoneQueryViolation, phoneScopeViolation, PROTOCOL_VERSION, type ModelInfo } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { GeneratedIntakeClock } from "./fixtures/intake-clock.ts";
import { removeKupoDecisionFixtureMarker, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { routedFixture } from "./fixtures/single-routing.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const native = { skip: process.platform !== "darwin", timeout: ciTime(30_000) };
const base = { contextWindow: 32768, maxTokens: 4096, imageInput: true, toolInput: true, environments: ["Local" as const] };
const first: ModelInfo = { ...base, id: "generated-first", name: "Generated first" }, second: ModelInfo = { ...base, id: "generated-second", name: "Generated second" };
const hosted: ModelInfo = { ...base, id: "generated-small-hosted", name: "Generated small hosted", source: "hosted", endpointBoundary: "network", imageInput: false, toolInput: false };
const local: ModelInfo = { ...hosted, id: "generated-small-local", name: "Generated small local", source: "local", endpointBoundary: "loopback" };
const models = [first, second, hosted, local], solvers = [first.id, second.id];
const policy = (decisionModelId: string | null, changes = {}) => ({ ...defaultKupoSettings(), approvedModelIds: solvers, decisionModelId, ...changes });

test("a chosen decision model only routes: it needs no pool membership and no tools, and never becomes a solver", () => {
  for (const model of [hosted, local]) {
    const pool = automaticPool(policy(model.id), models, "Local", 0, { mode: "balanced", requiresTools: true });
    assert.equal(pool.classifier?.id, model.id);
    assert.deepEqual(pool.candidates.map((candidate) => candidate.id), solvers);
  }
  assert.equal(automaticPool(policy(local.id, { classifierModelId: "generated-removed" }), models, "Local").classifier?.id, local.id, "it takes the place of an older classifier choice");
  assert.equal(automaticPool(policy(local.id, { approvedModelIds: [first.id] }), models, "Local").classifier, null, "one eligible model leaves nothing to decide");
});

test("an unset decision model keeps Kupo's own choice", () => {
  const without = automaticPool({ ...defaultKupoSettings(), approvedModelIds: solvers }, models, "Local", 0, { mode: "balanced" });
  assert.deepEqual(automaticPool(policy(null), models, "Local", 0, { mode: "balanced" }), without);
  assert.equal(without.classifier?.id, first.id);
  assert.ok(Value.Check(AutomaticKupoSettingsSchema, defaultKupoSettings()));
  assert.equal("decisionModelId" in defaultKupoSettings(), false);
});

test("an unusable decision model is refused with its reason and never replaced", () => {
  const refused = (expected: RegExp, settings = policy(hosted.id), list = models, constraints = {}) =>
    assert.throws(() => automaticPool(settings, list, "Local", 0, constraints), (error: Error & { code?: string }) => error.code === "routing_decision_model" && expected.test(error.message));
  refused(/not available/, policy("generated-missing"));
  refused(/does not allow hosted data/, policy(hosted.id, { allowHosted: false }), models.map((model) => solvers.includes(model.id) ? { ...model, source: "local", endpointBoundary: "loopback" as const } : model));
  refused(/contains images/, policy(hosted.id), models, { requiresImages: true });
  refused(/does not fit the context window/, policy(hosted.id), models, { routerInputBound: 30_000 });
  refused(/cannot run in Local/, policy(hosted.id), models.map((model) => model.id === hosted.id ? { ...model, environments: ["Remote" as const] } : model));
  const availability = kupoAvailability(policy("generated-missing"), models, false);
  assert.deepEqual(availability.model.environments, []);
  assert.ok(availability.diagnostics.some((diagnostic) => /Local: The Kupo decision model is not available/.test(diagnostic)));
  assert.deepEqual(kupoAvailability(policy(local.id), models, false).model.environments, ["Local"]);
});

test("a decision runs at the lowest thinking effort that fits its output, whatever the Kupo mode", () => {
  const reasoning: ModelInfo = { ...hosted, thinkingLevels: ["low", "medium", "high"], kupoThinkingLevels: ["low", "medium", "high"] };
  assert.equal(decisionEffort(hosted, 512), undefined);
  assert.equal(decisionEffort(reasoning, 512), "low");
  assert.throws(() => decisionEffort({ ...reasoning, kupoThinkingMinimumOutput: { low: 3072, medium: 9216, high: 17408 } }, 512), /no thinking effort/);
});

test("clients see every profile model as a decision choice, with the slow warning only for local ones", () => {
  const list = decisionModels(policy(local.id), [...models, { ...hosted, id: "claude-agent.generated", name: "Generated harness", source: "claude-agent" }], (id) => id === local.id ? 7300 : null);
  assert.deepEqual(list.map((entry) => [entry.modelId, entry.location, entry.environments.length > 0]), [[first.id, "hosted", true], [second.id, "hosted", true], [hosted.id, "hosted", true],
    [local.id, "local", true], ["claude-agent.generated", "hosted", false]]);
  assert.deepEqual(list.map((entry) => entry.warning?.code ?? null), [null, null, null, "local-decision-model-slow", null]);
  assert.match(list[3]!.warning!.message, /slower than small hosted ones.*took 7\.3 s/);
});

test("a routing decision refuses changed input and is released when its model call never answers", async () => {
  const options = { settings: policy(local.id), model: local, models, env: "Local" as const, mode: "balanced" as const, constraints: {} };
  await assert.rejects(RouterCall.start(options, "Generated different routing context"), /routing choices changed/);
  const call = await RouterCall.start(options);
  call.abandon();
  await assert.rejects(call.settle(() => { throw new Error("Generated late answer"); }), /Generated late answer/);
  await assert.rejects(RouterCall.start({ ...options, settings: { ...options.settings, enabled: false } }), /disabled/);
});

const plan = (modelId: string) => JSON.stringify({ pattern: "single", modelId, complexity: "simple", taskKind: "substantive", confidence: 0.95, reason: "Generated decision." });
async function decided() {
  const fixture = await routedFixture({ configured: false, legacy: false, thirdModelId: "generated-decider-api" });
  fixture.thirdOptions!.replyText = plan(fixture.solverId);
  const settings = { ...defaultKupoSettings(), approvedModelIds: [fixture.modelId, fixture.solverId], decisionModelId: fixture.thirdId! };
  const configure = async (values: typeof settings | ReturnType<typeof defaultKupoSettings>) => { await fixture.sdk.refresh(); await fixture.sdk.routing.configure(values, fixture.sdk.settings.get()!.revision); };
  return { ...fixture, settings, configure };
}

test("a local model outside the pool decides, and the turn records its measured latency and warning", native, async () => {
  const fixture = await decided();
  try {
    await fixture.configure(fixture.settings); await fixture.select();
    const before = await fixture.sdk.routing.decisionModels();
    assert.equal(before.selectedModelId, fixture.thirdId);
    assert.equal(before.models.find((model) => model.modelId === fixture.thirdId)?.warning?.latencyMs, null, "the warning is there before the first decision");
    await fixture.send("Generated task for a chosen decision model."); await fixture.terminal(); await fixture.sdk.refresh();
    assert.equal(fixture.session().status, "completed");
    assert.deepEqual([fixture.third!.requests.length, fixture.requests.length, fixture.solver.requests.length], [1, 0, 1]);
    assert.deepEqual(fixture.session().usage.map((entry) => [entry.role, entry.modelId, entry.totalTokens]), [["router", fixture.thirdId, 42], ["solver", fixture.solverId, 42]]);
    const [route] = fixture.sdk.routing.history(fixture.sessionId);
    assert.equal(route?.classifierModelId, fixture.thirdId); assert.equal(route?.plan?.modelId, fixture.solverId);
    assert.equal(route?.decision?.modelId, fixture.thirdId); assert.equal(route?.decision?.location, "local");
    assert.ok(Number.isSafeInteger(route?.decision?.latencyMs) && route!.decision!.latencyMs >= 0);
    assert.equal(route?.decision?.warnings[0]?.code, "local-decision-model-slow");
    assert.equal(JSON.stringify(route?.decision).includes("127.0.0.1"), false, "the record names no endpoint");
    const after = (await fixture.sdk.routing.decisionModels()).models.find((model) => model.modelId === fixture.thirdId);
    assert.equal(after?.warning?.latencyMs, route?.decision?.latencyMs);
  } finally { await fixture.close(); }
});

test("without a chosen decision model the pool's own classifier still decides", native, async () => {
  const fixture = await decided();
  try {
    const { decisionModelId: _unset, ...settings } = fixture.settings;
    fixture.options.replyText = plan(fixture.solverId); fixture.solverOptions.respond = (_request, index) => ({ text: index === 0 && fixture.requests.length === 0 ? plan(fixture.solverId) : "Generated answer." });
    await fixture.configure(settings); await fixture.select();
    assert.equal((await fixture.sdk.routing.decisionModels()).selectedModelId, null);
    await fixture.send("Generated task for the pool classifier."); await fixture.terminal(); await fixture.sdk.refresh();
    assert.equal(fixture.session().status, "completed"); assert.equal(fixture.third!.requests.length, 0);
    const [route] = fixture.sdk.routing.history(fixture.sessionId);
    assert.ok([fixture.modelId, fixture.solverId].includes(route!.classifierModelId!)); assert.equal(route?.decision?.modelId, route?.classifierModelId);
  } finally { await fixture.close(); }
});

test("an invalid decision stops the turn without a solver and keeps its latency and charge", native, async () => {
  const fixture = await decided();
  try {
    fixture.thirdOptions!.replyText = plan("generated-unknown-model");
    await fixture.configure(fixture.settings); await fixture.select();
    await fixture.send("Generated task with an invalid decision."); await fixture.terminal(); await fixture.sdk.refresh();
    assert.equal(fixture.session().status, "partial"); assert.equal(fixture.solver.requests.length + fixture.requests.length, 0);
    const [route] = fixture.sdk.routing.history(fixture.sessionId);
    assert.equal(route?.plan, null); assert.equal(route?.status, "partial"); assert.equal(route?.decision?.modelId, fixture.thirdId);
    assert.equal(fixture.session().usage[0]?.totalTokens, 42);
  } finally { await fixture.close(); }
});

test("Stop cancels a held decision without a solver", native, async () => {
  const fixture = await decided();
  try {
    fixture.thirdOptions!.respond = () => ({ hold: true });
    await fixture.configure(fixture.settings); await fixture.select();
    await fixture.send("Generated task with a held decision."); await waitFor(() => fixture.third!.requests.length === 1);
    await fixture.sdk.command({ type: "session.stop", sessionId: fixture.sessionId }); await fixture.terminal(); await fixture.sdk.refresh();
    assert.equal(fixture.solver.requests.length + fixture.requests.length, 0);
    assert.equal(fixture.sdk.routing.history(fixture.sessionId)[0]?.status, "stopped");
  } finally { await fixture.close(); }
});

test("a failed decision call retries unchanged and still records its decision", native, async () => {
  const clock = new GeneratedIntakeClock(), fixture = await routedFixture({ configured: false, legacy: false, thirdModelId: "generated-decider-api", platform: { intakeClock: clock } });
  try {
    fixture.thirdOptions!.replyText = plan(fixture.solverId);
    fixture.thirdOptions!.httpFailure = { status: 503, message: "Generated service unavailable.", remaining: 1 };
    await fixture.sdk.routing.configure({ ...defaultKupoSettings(), approvedModelIds: [fixture.modelId, fixture.solverId], decisionModelId: fixture.thirdId! }, fixture.sdk.settings.get()!.revision);
    await fixture.select(); await fixture.send("Generated task with one failed decision."); await fixture.terminal();
    assert.equal(fixture.solver.requests.length, 0);
    clock.advanceBy(30_000);
    await waitFor(() => fixture.solver.requests.length === 1 && !fixture.session().turnId); await fixture.sdk.refresh();
    assert.equal(fixture.third!.requests.length, 2); assert.deepEqual(fixture.third!.requests[1], fixture.third!.requests[0]);
    const [route] = fixture.sdk.routing.history(fixture.sessionId);
    assert.equal(route?.plan?.modelId, fixture.solverId); assert.equal(route?.decision?.modelId, fixture.thirdId);
  } finally { await fixture.close(); }
});

test("settings refuse Kupo or an agent harness as the decision model", native, async () => {
  const fixture = await decided();
  try {
    for (const decisionModelId of ["kupo", "claude-agent.generated"]) await assert.rejects(fixture.configure({ ...fixture.settings, decisionModelId }), /decision/);
  } finally { await fixture.close(); }
});

test("the shared /kupo decision command lists, sets with the warning, refuses unknown models and returns to automatic", native, async () => {
  const fixture = await decided(), run = (argument: string) => executeSlash(fixture.sdk, fixture.sessionId, `/kupo decision${argument}`, "cli");
  try {
    await fixture.configure({ ...fixture.settings, decisionModelId: null } as unknown as typeof fixture.settings);
    const listed = await run("");
    assert.ok(listed.kind === "text" && listed.text.includes(fixture.thirdId!) && listed.text.includes("local-decision-model-slow"));
    const saved = await run(` ${fixture.thirdId}`);
    assert.ok(saved.kind === "ok" && /now decides with Generated routed third.*slower than small hosted ones/.test(saved.message));
    const chosen = () => { const kupo = fixture.sdk.routing.policy(); return kupo?.workflow === "auto" ? kupo.decisionModelId : undefined; };
    assert.equal(chosen(), fixture.thirdId);
    await assert.rejects(run(" generated-unknown"), /exact model ID/); assert.equal(chosen(), fixture.thirdId);
    await run(" auto"); assert.equal(chosen(), null);
    assert.equal(fixture.requests.length + fixture.solver.requests.length + fixture.third!.requests.length, 0);
  } finally { await fixture.close(); }
});

test("a paired phone can neither choose the decision model nor list the computer's choices", () => {
  assert.match(phoneQueryViolation({ type: "routing.decision-models" })!, /cannot read that/);
  assert.match(phoneScopeViolation({ type: "settings.update" })!, /cannot send/);
});

test("genuine 136 state gains the Kupo decision schema without rewriting an event, and an interrupted upgrade changes nothing", async () => {
  const fixture = await setupFixture(), { path } = fixture.service.store;
  const state = (db: DatabaseSync) => [db.prepare("PRAGMA user_version").get()?.user_version, db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(kupoDecisionSchemaMarker)?.value, retainedCiphertextRows(db)];
  try {
    const events = fixture.service.controller.events(0); await fixture.service.close();
    const raw = new DatabaseSync(path); removeKupoDecisionFixtureMarker(raw, events); raw.exec("PRAGMA user_version=136");
    const original = retainedCiphertextRows(raw);
    raw.exec("CREATE TRIGGER generated_failure BEFORE INSERT ON retention_metadata WHEN NEW.id='kupo_decision_schema' BEGIN SELECT RAISE(ABORT,'Generated interruption'); END"); raw.close();
    assert.throws(() => new EventStore(path, fixture.retentionKey), /Generated interruption/);
    const failed = new DatabaseSync(path);
    assert.deepEqual(state(failed), [136, undefined, original]);
    failed.exec("DROP TRIGGER generated_failure"); failed.close();
    const store = new EventStore(path, fixture.retentionKey);
    try { assert.deepEqual(state(store.db), [PROTOCOL_VERSION, "1", original]); } finally { store.close(); }
  } finally { await fixture.close(); }
});

test("a premature, missing or relabelled Kupo decision schema is refused and its state preserved", async (t) => {
  for (const variant of ["premature", "missing", "history"] as const) await t.test(variant, async () => {
    const fixture = await setupFixture(), { path } = fixture.service.store;
    try {
      const { values, revision, permissionRevision } = structuredClone(fixture.service.controller.snapshot().settings);
      if (variant === "history") fixture.service.controller.store.commit([{ event_type: "settings.updated", profile_id: "default",
        payload: { settings: { ...values, kupo: policy(null) }, revision: revision + 1, permissionRevision } }]);
      await fixture.service.close();
      const raw = new DatabaseSync(path);
      if (variant !== "premature") raw.prepare("DELETE FROM retention_metadata WHERE id=?").run(kupoDecisionSchemaMarker);
      if (variant !== "missing") raw.exec("PRAGMA user_version=136");
      const original = retainedCiphertextRows(raw); raw.close();
      assert.throws(() => new EventStore(path, fixture.retentionKey), variant === "history" ? /decision records cannot become/ : /Kupo decision/i);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await fixture.close(); }
  });
});
