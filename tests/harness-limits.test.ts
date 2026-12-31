import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { envelope } from "../apps/service/src/controller.ts";
import { claudeLimit, codexLimit, harnessLimit, LIMIT_RESUME_MARGIN_MS } from "../apps/service/src/harness-limits.ts";
import { startService } from "../apps/service/src/server.ts";
import { MoguriSdk, describeLimitApproach, describePlanLimits, limitApproaching, executeInterruptedCommand, limitResetFor, limitResumeRefusal, sessionPlanLimits, type PlanSubscription, type Session } from "../packages/sdk/src/index.ts";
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
    // A harness probe may still run at startup; the continuation then looks again a few generated seconds later.
    await waitFor(() => { clock.advanceBy(5000); return session().status === "completed" && !session().interruption; }, 30_000);
    assert.equal((await fixture.prompts()).length, 2);
  } finally { await service?.close(); await fixture.close(); }
});

test("a chat's own continue-at-reset choice overrides the profile setting both ways", { timeout: ciTime(120_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { clock } = fixture;
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const resetsAt = clock.now() + 2 * HOUR;
    await fixture.limited(resetsAt); await sdk.refresh();
    assert.equal(limitResetFor(fixture.service.controller.snapshot(), fixture.session(), clock.now()), new Date(resetsAt).toISOString());
    await sdk.sessions.setContinueAtReset(fixture.sessionId, false);
    assert.equal(fixture.session().interruption?.limit?.automatic, false);
    const revision = fixture.session().revision;
    await sdk.sessions.setContinueAtReset(fixture.sessionId, false);
    assert.equal(fixture.session().revision, revision, "the same choice records nothing");
    await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, "list"), /usage limit, which resets at/);
    clock.advanceBy(3 * HOUR); await fixture.quiet(1);
    assert.equal(fixture.session().interruption?.cause, "limit", "the profile setting is on, but this chat waits for the user");

    assert.match(await executeInterruptedCommand(sdk, "limits ask"), /wait for you/);
    await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, `at-reset ${fixture.sessionId}`), /continues by itself/);
    assert.equal(fixture.session().interruption?.limit?.automatic, true);
    clock.advanceBy(1);
    await waitFor(() => fixture.session().status === "completed" && !fixture.session().interruption, 20_000);
    assert.equal((await fixture.prompts()).length, 2, "the profile setting is off, but this chat continued");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a choice made before the limit is the one the limit follows", { timeout: ciTime(120_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { clock } = fixture;
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await sdk.settings.update({ ...sdk.settings.get()!.values, interactions: { ...sdk.settings.get()!.values.interactions, continueAfterLimit: false } }, sdk.settings.get()!.revision);
    await sdk.sessions.setContinueAtReset(fixture.sessionId, true);
    assert.equal(fixture.session().continueAtReset, true);
    const revision = fixture.session().revision;
    await sdk.sessions.setContinueAtReset(fixture.sessionId, true);
    assert.equal(fixture.session().revision, revision, "the same choice records nothing");
    await fixture.limited(clock.now() + HOUR);
    assert.equal(fixture.session().interruption?.limit?.automatic, true);
    assert.match(fixture.session().lastError ?? "", /Continues automatically at/);
    clock.advanceBy(2 * HOUR);
    await waitFor(() => fixture.session().status === "completed" && !fixture.session().interruption, 20_000);
    assert.equal((await fixture.prompts()).length, 2, "the profile setting is off, but this chat had asked to continue");
    assert.equal(fixture.session().continueAtReset, true, "it holds for the next limit too, until it is turned off");
    await sdk.sessions.setContinueAtReset(fixture.sessionId, false);
    assert.equal(fixture.session().continueAtReset, false);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("limitApproaching names the fullest limit near its end that this chat runs into", () => {
  const now = Date.parse("2026-01-02T10:00:00.000Z"), at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const window = (id: string, minutes: number, usedPercent: number | null, extra: object = {}) => ({ id, model: null, minutes, status: "allowed" as const, usedPercent, resetsAt: at(2), observedAt: at(0), ...extra });
  const usage = (...windows: PlanSubscription["windows"]) => ({ planUsage: [{ id: "claude-agent", name: "Claude", plan: null, source: "generated", windows, refreshable: false, error: null } satisfies PlanSubscription] });
  const session = { controls: { modelId: "claude-agent.opus" }, interruption: undefined, agentSession: undefined } as unknown as Session;
  assert.equal(limitApproaching(usage(window("five", 300, 79)), session, now), null);
  const five = limitApproaching(usage(window("five", 300, 85), window("week", 10080, 91, { resetsAt: at(48) })), session, now);
  assert.deepEqual([five?.label, five?.used, five?.resetsAt], ["Weekly limit", 91, at(48)]);
  assert.equal(limitApproaching(usage(window("five", 300, 60)), session, now, 50)?.used, 60, "the user's own warning threshold");
  assert.equal(limitApproaching(usage(window("five", 300, null, { status: "warning" })), session, now)?.used, null, "flagged by the provider without a share");
  assert.equal(limitApproaching(usage(window("five", 300, 100, { status: "rejected" })), session, now), null, "reached, not approaching");
  assert.equal(limitApproaching(usage(window("five", 300, 90, { resetsAt: at(-1) })), session, now), null, "already reset");
  assert.equal(limitApproaching(usage(window("five", 300, 90, { resetsAt: null })), session, now), null, "nothing to wait for");
  assert.equal(limitApproaching(usage(window("s", 10080, 90, { model: "Sonnet" })), session, now), null, "another model's limit");
  assert.equal(limitApproaching(usage(window("five", 300, 90)), { ...session, controls: { modelId: "generated-model" } } as unknown as Session, now), null, "not a plan's model");
  assert.match(describeLimitApproach(five!, true), /^Weekly limit 91% used\. .*continues by itself when it resets/);
  assert.match(describeLimitApproach(five!, false), /waits for you after it resets/);
});

test("continue-at-reset is refused without a limit or a usable reset, and continueAllAtReset reports what it changed", { timeout: ciTime(120_000) }, async () => {
  const fixture = await limitFixture("claude stream-json"), { controller } = fixture.service, { clock } = fixture;
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    assert.deepEqual(await sdk.sessions.continueAllAtReset(), { changed: [], skipped: [] });
    await fixture.limited(clock.now() + HOUR, " overage"); await sdk.refresh();
    await assert.rejects(() => sdk.sessions.setContinueAtReset(fixture.sessionId, true), /needs more credit or spend/);
    assert.equal(fixture.session().interruption?.limit?.automatic, undefined, "a refused choice records nothing");
    const skipped = await sdk.sessions.continueAllAtReset();
    assert.deepEqual([skipped.changed, skipped.skipped.map((entry) => entry.sessionId)], [[], [fixture.sessionId]]);
    assert.match(skipped.skipped[0]!.reason, /needs more credit or spend/);
    await assert.rejects(() => executeInterruptedCommand(sdk, "at-reset"), /at-reset ID \[off\] or at-reset all/);
    await assert.rejects(() => executeInterruptedCommand(sdk, "at-reset all off"), /at-reset ID \[off\] or at-reset all/);

    await controller.dispatch(envelope({ type: "session.resume", sessionId: fixture.sessionId }));
    await fixture.limited(); await sdk.refresh();
    assert.match(await executeInterruptedCommand(sdk, "at-reset all"), /^1 chat will now continue/);
    assert.equal(fixture.session().interruption?.limit?.automatic, true);
    await sdk.refresh();
    assert.deepEqual(await sdk.sessions.continueAllAtReset(), { changed: [], skipped: [] }, "a chat already on is left out");
    assert.match(await executeInterruptedCommand(sdk, `at-reset ${fixture.sessionId} off`), /waits for you/);
    clock.advanceBy(3 * HOUR); await fixture.quiet(2);
    sdk.disconnect(); await fixture.service.close();
    service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey, platform: fixture.platform, phone: { port: 0 } });
    assert.equal(service.controller.snapshot().sessions.find((value) => value.id === fixture.sessionId)?.interruption?.limit?.automatic, false, "the choice survives a restart");
    clock.advanceBy(HOUR); await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await fixture.prompts()).length, 2);
  } finally { sdk.disconnect(); await service?.close(); await fixture.close(); }
});

test("limitResetFor names the latest reset still ahead that blocks the chat's harness", () => {
  const now = Date.parse("2030-01-01T10:00:00.000Z"), at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const window = (id: string, model: string | null, status: "allowed" | "rejected", resetsAt: string | null) => ({ id, model, minutes: 300, status, usedPercent: null, resetsAt, observedAt: at(0) });
  const plan = (id: PlanSubscription["id"], windows: PlanSubscription["windows"]): PlanSubscription => ({ id, name: "Generated plan", plan: null, source: "generated", windows, refreshable: false, error: null });
  const chat = (modelId: string | null, limit?: { resetsAt: string | null; resumeAt: string | null }): Pick<Session, "controls" | "interruption"> => ({
    controls: { env: "Local", modelId, autonomy: "Manual", budget: { kind: "unlimited" } },
    ...(limit ? { interruption: { cause: "limit", turnId: "generated-turn", queuedItemIds: [], at: at(0), limit: { harness: "claude-agent", ...limit } } } : {}) });
  const planUsage = [plan("claude-agent", [window("five_hour", null, "rejected", at(2)), window("seven_day", null, "allowed", at(90)), window("seven_day_opus", "Opus", "rejected", at(50)),
    window("generated-past", null, "rejected", at(-1)), window("generated-unknown", null, "rejected", null)]), plan("codex-agent", [window("codex:primary", null, "rejected", at(70))])];
  assert.equal(limitResetFor({ planUsage }, chat("claude-agent.sonnet"), now), at(2), "another model's limit and another harness do not block this chat");
  assert.equal(limitResetFor({ planUsage }, chat("claude-agent.opus"), now), at(50));
  assert.equal(limitResetFor({ planUsage }, chat("claude-agent.sonnet", { resetsAt: at(5), resumeAt: null }), now), at(5), "the chat's own limit counts too");
  assert.equal(limitResetFor({ planUsage }, chat("codex-agent.generated"), now), at(70));
  assert.equal(limitResetFor({}, chat("claude-agent.sonnet", { resetsAt: at(-2), resumeAt: null }), now), null, "a reset already past blocks nothing");
  for (const modelId of ["generated-hosted-model", null]) assert.equal(limitResetFor({ planUsage }, chat(modelId), now), null);
  assert.equal(limitResumeRefusal({ harness: "claude-agent", resetsAt: at(1), resumeAt: at(1) }), null);
  assert.match(limitResumeRefusal({ harness: "claude-agent", resetsAt: null, resumeAt: null })!, /reported no reset time/);
  assert.match(limitResumeRefusal({ harness: "codex-agent", resetsAt: at(1), resumeAt: null })!, /credit or spend.*already passed.*unconfirmed/);
});
