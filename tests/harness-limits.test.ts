import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { envelope } from "../apps/service/src/controller.ts";
import { claudeLimit, codexLimit, harnessLimit, LIMIT_RESUME_MARGIN_MS } from "../apps/service/src/harness-limits.ts";
import { startService } from "../apps/service/src/server.ts";
import { MoguriSdk, describePlanLimits, executeInterruptedCommand, sessionPlanLimits } from "../packages/sdk/src/index.ts";
import { waitFor } from "./fixture.ts";
import { harnessFixture, type Harness } from "./fixtures/harness.ts";
import { GeneratedIntakeClock } from "./fixtures/intake-clock.ts";
import { removeHarnessLimitsFixtureMarker } from "./fixtures/legacy-state.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const HOUR = 60 * 60_000;
async function limitFixture(harness: Harness) {
  const clock = new GeneratedIntakeClock(), fixture = await harnessFixture(harness, { intakeClock: clock });
  const prompts = async () => (await fixture.log()).flatMap((entry) => typeof entry.prompt === "string" ? [entry.prompt] : []);
  const limited = async (resetsAt = clock.now() + 2 * HOUR, suffix = "") => {
    await fixture.send(`generated ${fixture.kind} limit ${Math.round(resetsAt / 1000)}${suffix}`);
    await waitFor(() => !fixture.session().turnId && fixture.session().interruption, 20_000);
    return fixture.session().interruption!;
  };
  /** Nothing observable should happen, so give an unwanted continuation a chance to start. */
  const quiet = async (count: number) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fixture.session().turnId, null); assert.equal((await prompts()).length, count);
  };
  return { ...fixture, clock, prompts, limited, quiet };
}

test("harness limit reports keep only usable reset times", () => {
  const now = Date.parse("2030-01-01T10:00:00.000Z"), reset = now + HOUR, seconds = reset / 1000;
  assert.deepEqual(claudeLimit({ status: "rejected", resetsAt: seconds, rateLimitType: "five_hour" }), { resetsAt: reset, resumable: true });
  assert.deepEqual(claudeLimit({ status: "rejected", resetsAt: reset, rateLimitType: "overage" }), { resetsAt: reset, resumable: false });
  assert.equal(claudeLimit({ status: "allowed_warning", resetsAt: seconds }), null);
  assert.equal(claudeLimit("rejected"), null);
  const window = (usedPercent: number, at: unknown) => ({ usedPercent, resetsAt: at });
  const codex = (rateLimits: unknown) => codexLimit("usageLimitExceeded", { rateLimits });
  assert.deepEqual(codex({ primary: window(100, seconds), secondary: window(20, seconds + 900) }), { resetsAt: reset, resumable: true });
  assert.deepEqual(codex({ primary: window(100, seconds), secondary: window(100, seconds + 900) }), { resetsAt: reset + 900_000, resumable: true });
  assert.deepEqual(codex({ primary: window(100, seconds), secondary: window(100, null) }), { resetsAt: null, resumable: true });
  assert.equal(codex({ primary: window(100, seconds), spendControlReached: true })!.resumable, false);
  assert.equal(codex({ primary: window(100, seconds), rateLimitReachedType: "workspace_owner_credits_depleted" })!.resumable, false);
  assert.deepEqual(codexLimit("usageLimitExceeded", null), { resetsAt: null, resumable: true });
  assert.equal(codexLimit("serverOverloaded", {}), null);
  const resume = (resetsAt: number | null, resumable = true, effectsKnown = true) => harnessLimit("codex-agent", { resetsAt, resumable }, now, effectsKnown).resumeAt;
  assert.equal(resume(reset), new Date(reset + LIMIT_RESUME_MARGIN_MS).toISOString());
  for (const value of [resume(null), resume(now - 1), resume(now + 60 * 24 * HOUR), resume(reset, false), resume(reset, true, false)]) assert.equal(value, null);
});

for (const harness of ["claude stream-json", "claude sdk", "codex"] as const) {
  test(`${harness}: a turn stopped by the usage limit continues by itself after the reset and keeps the draft`, { timeout: ciTime(90_000) }, async () => {
    const fixture = await limitFixture(harness), { controller } = fixture.service, { clock } = fixture;
    try {
      const resetsAt = clock.now() + 2 * HOUR, interruption = await fixture.limited(resetsAt);
      assert.equal(interruption.cause, "limit");
      assert.deepEqual(interruption.limit, { harness: fixture.kind === "codex" ? "codex-agent" : "claude-agent",
        resetsAt: new Date(resetsAt).toISOString(), resumeAt: new Date(resetsAt + LIMIT_RESUME_MARGIN_MS).toISOString() });
      assert.ok(["failed", "partial"].includes(fixture.session().status), fixture.session().status);
      assert.match(fixture.session().lastError ?? "", /usage limit\. Continues automatically at .*Dismiss the interruption/);
      await controller.dispatch(envelope({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text: "Generated unsent draft.", attachments: [] }));
      const draft = structuredClone(fixture.session().draft);
      clock.advanceBy(2 * HOUR);
      await fixture.quiet(1);
      clock.advanceBy(LIMIT_RESUME_MARGIN_MS);
      await waitFor(async () => (await fixture.prompts()).length === 2, 20_000);
      await waitFor(() => fixture.session().status === "completed", 20_000);
      assert.match((await fixture.prompts())[1]!, /name="continue"/);
      assert.equal(fixture.session().interruption, undefined);
      assert.deepEqual(fixture.session().draft, draft);
      assert.throws(() => removeHarnessLimitsFixtureMarker(new DatabaseSync(":memory:"), controller.events(0)), /pre-131/);
    } finally { await fixture.close(); }
  });
}

test("the user stops a pending continuation with dismiss, Stop or the setting", { timeout: ciTime(120_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { controller, connection } = fixture.service, { clock } = fixture;
  const sdk = await new MoguriSdk(connection).ready();
  try {
    await fixture.limited(); await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, "list"), /Claude.* usage limit\. Continues automatically at/);
    assert.match(await executeInterruptedCommand(sdk, `dismiss ${fixture.sessionId}`), /will not continue by itself/);
    clock.advanceBy(3 * HOUR); await fixture.quiet(1);

    await controller.dispatch(envelope({ type: "session.resume", sessionId: fixture.sessionId }));
    await fixture.limited();
    await controller.dispatch(envelope({ type: "session.stop", sessionId: fixture.sessionId }));
    assert.equal(fixture.session().interruption, undefined);
    clock.advanceBy(3 * HOUR); await fixture.quiet(2);

    await controller.dispatch(envelope({ type: "session.resume", sessionId: fixture.sessionId }));
    await fixture.limited(); await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, "limits ask"), /wait for you/);
    clock.advanceBy(3 * HOUR); await fixture.quiet(3);
    assert.equal(fixture.session().interruption?.cause, "limit", "the chat can still be continued by hand");
    await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, "limits auto"), /continue automatically/);
    clock.advanceBy(1);
    await waitFor(() => fixture.session().status === "completed" && !fixture.session().interruption, 20_000);
    assert.equal((await fixture.prompts()).length, 4);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a limit without a usable reset time waits for the user", { timeout: ciTime(90_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { controller } = fixture.service, { clock } = fixture;
  try {
    const spend = await fixture.limited(clock.now() + HOUR, " overage");
    assert.equal(spend.limit!.resumeAt, null);
    assert.match(fixture.session().lastError ?? "", /Use Continue when you want/);
    clock.advanceBy(3 * HOUR); await fixture.quiet(1);
    await controller.dispatch(envelope({ type: "session.resume", sessionId: fixture.sessionId }));
    assert.equal((await fixture.limited(clock.now() - HOUR)).limit!.resumeAt, null, "a reset already in the past never loops");
    clock.advanceBy(3 * HOUR); await fixture.quiet(2);
  } finally { await fixture.close(); }
});

test("Claude Agent's 5-hour and weekly windows replace the unlimited Budget label", { timeout: ciTime(60_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { controller } = fixture.service;
  try {
    assert.equal(sessionPlanLimits(fixture.session(), controller.snapshot().harnessPlanLimits), null, "nothing is shown before the harness reports");
    await fixture.send("generated claude plan");
    await waitFor(() => fixture.session().status === "completed", 20_000);
    const limits = controller.snapshot().harnessPlanLimits!;
    assert.deepEqual(limits.map((value) => [value.harness, value.windows.map((window) => [window.window, window.status, window.utilization, window.resetsAt])]),
      [["claude-agent", [["five_hour", "allowed", 42, "2030-03-17T17:46:40.000Z"], ["weekly", "allowed", 18, "2030-03-17T17:46:40.000Z"]]]]);
    assert.equal(sessionPlanLimits(fixture.session(), limits), "5h 42% · week 18%");
    assert.equal(sessionPlanLimits({ controls: { ...fixture.session().controls, budget: { kind: "tokens", maxTokens: 1000 } } as never }, limits), null, "a set budget still shows");
    assert.equal(sessionPlanLimits({ controls: { ...fixture.session().controls, modelId: "generated-model" } }, limits), null);
    assert.equal(describePlanLimits({ harness: "claude-agent", windows: [{ window: "five_hour", status: "rejected", utilization: 100, resetsAt: null, observedAt: "2030-01-01T10:00:00.000Z" }] }), "5h limit reached");
  } finally { await fixture.close(); }
});

test("a pending continuation survives a service restart", { timeout: ciTime(120_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { clock } = fixture;
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const interruption = await fixture.limited();
    await fixture.service.close();
    clock.advanceBy(3 * HOUR);
    service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey, platform: fixture.platform, phone: { port: 0 } });
    const session = () => service!.controller.snapshot().sessions.find((value) => value.id === fixture.sessionId)!;
    assert.ok(service.controller.events(0).some((event) => event.event_type === "session.interruption_recorded" && event.payload.interruption?.turnId === interruption.turnId));
    // The harness probe may still run at startup. Wait in real time until it lists the chat's model, so generated time can't spend the
    // continuation's grace period on a slow runner; then the continuation looks again a few generated seconds later.
    await waitFor(() => service!.controller.snapshot().provider.models.some((model) => model.id === session().controls.modelId), 30_000);
    await waitFor(() => { clock.advanceBy(5000); return session().status === "completed" && !session().interruption; }, 30_000);
    assert.equal((await fixture.prompts()).length, 2);
  } finally { await service?.close(); await fixture.close(); }
});
