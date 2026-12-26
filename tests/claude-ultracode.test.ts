import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { envelope } from "../apps/service/src/controller.ts";
import { ClaudeWorkerStartSchema, type ClaudeWorkerStart } from "../apps/service/src/agent-harness-protocol.ts";
import { claudeFlagSettings, claudeStreamArgs } from "../apps/service/src/claude-agent-stream.ts";
import { claudePolicyCall, claudeReadOnlyTool, claudeStartUltracode } from "../apps/service/src/claude-agent.ts";
import {
  claudeAgentModelId, claudeAgentModelInfo, claudeAgentUltracode, codexAgentModelId, ControlsSchema, MoguriSdk, PHONE_CONTROL_KEYS, phoneControlsViolation, phoneOverridesViolation,
  QUEUEABLE_CONTROL_COMMANDS, resolveControls, selectModelControls, slashCommands, ULTRACODE_CLAUDE_CODE_VERSION, type Controls,
} from "../packages/sdk/src/index.ts";
import { waitFor } from "./fixture.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const start: ClaudeWorkerStart = { kind: "claude.start", transport: "stream-json", executable: "/generated/claude", environment: {}, root: "/generated/root", prompt: "generated prompt", model: "sonnet",
  nativeSessionId: "11111111-1111-4111-8111-111111111111", resume: false, readOnly: false, appendSystemPrompt: "generated" };
const claude: Controls = { env: "Local", modelId: claudeAgentModelId("sonnet"), autonomy: "Manual", budget: { kind: "unlimited" } };
/** Every `--settings` value in one logged Claude Code invocation, parsed. */
const settingsOf = (args: readonly string[]) => args.flatMap((arg, index) => arg === "--settings" ? [JSON.parse(args[index + 1]!) as Record<string, unknown>] : []);
/** A logged invocation that starts a session: the stream-json CLI passes `--model NAME`, the Agent SDK `--model=NAME`. */
const isSessionStart = (args: unknown): args is string[] => Array.isArray(args) && args.some((arg) => arg === "--input-format") && args.some((arg) => typeof arg === "string" && arg.startsWith("--model"));

test("Ultracode reaches Claude Code as one settings argument, and only when the chat asks for it", () => {
  assert.equal(claudeFlagSettings(start), null);
  assert.equal(claudeStreamArgs(start).includes("--settings"), false);
  assert.ok(Value.Check(ClaudeWorkerStartSchema, { ...start, ultracode: true }));
  assert.equal(Value.Check(ClaudeWorkerStartSchema, { ...start, ultracode: false }), false, "off is the absent field");
  const args = claudeStreamArgs({ ...start, ultracode: true });
  assert.deepEqual(settingsOf(args), [{ ultracode: true }]);
  assert.deepEqual(args.filter((arg) => arg !== "--settings" && arg !== JSON.stringify({ ultracode: true })), claudeStreamArgs(start), "nothing else changes");
  assert.equal(args.some((arg) => /ultracode/i.test(arg) && arg !== JSON.stringify({ ultracode: true })), false, "never an effort level or a prompt keyword");
  const workflow = { id: "generated-call", name: "Workflow", arguments: { name: "generated-workflow" } };
  assert.deepEqual(claudePolicyCall(workflow, "/generated/root"), { ...workflow, name: "claude:Workflow" }, "a Workflow call is reviewed as its own subject, not dropped");
  assert.equal(claudeReadOnlyTool("Workflow"), false, "so a read-only session denies it like any tool that is not a read");
});

test("the start frame takes Ultracode from the chat's controls and refuses a Claude Code that is too old", () => {
  assert.deepEqual(ULTRACODE_CLAUDE_CODE_VERSION, [2, 1, 284]);
  for (const version of ["2.1.283", "2.1.0", "2.0.999", "1.9.400"]) {
    assert.deepEqual(claudeStartUltracode(claude, version), {}, "an old Claude Code runs chats without Ultracode as before");
    assert.deepEqual(claudeStartUltracode({ ultracode: false }, version), {});
    assert.throws(() => claudeStartUltracode({ ultracode: true }, version), (error: Error) => /needs Claude Code 2\.1\.284 or later/.test(error.message) && error.message.includes(version) && /Update Claude Code/.test(error.message));
  }
  for (const version of ["2.1.284", "2.1.334", "2.2.0", "3.0.0"]) assert.deepEqual(claudeStartUltracode({ ultracode: true }, version), { ultracode: true });
});

test("only Claude Agent models carry the Ultracode flag, and the control follows the model", () => {
  for (const alias of ["sonnet", "opus", "fable", "haiku"] as const) assert.equal(claudeAgentModelInfo(alias).ultracode, true);
  assert.equal(claudeAgentUltracode(claudeAgentModelId("opus")), true);
  for (const modelId of [codexAgentModelId("gpt-generated"), "generated-hosted-model", "kupo", null]) assert.equal(claudeAgentUltracode(modelId), false);
  assert.ok(Value.Check(ControlsSchema, { ...claude, ultracode: true }));
  assert.equal(Value.Check(ControlsSchema, { ...claude, ultracode: "on" }), false);
  const on = { ...claude, ultracode: true };
  assert.equal(selectModelControls(on, claudeAgentModelInfo("opus")).ultracode, true);
  assert.equal(Object.hasOwn(selectModelControls(on, { id: "generated-hosted-model" }), "ultracode"), false);
  assert.equal(Object.hasOwn(selectModelControls(on, null), "ultracode"), false);
  const revisions = { settingsRevision: 1, projectRevision: null };
  const saved = resolveControls([{ source: "global", values: { ultracode: true, modelId: "generated-hosted-model" } }], revisions);
  assert.deepEqual([saved.controls.ultracode, saved.defaults.sources.ultracode], [undefined, undefined], "a saved default never reaches a model that lacks it");
  const kept = resolveControls([{ source: "global", values: { ultracode: true } }, { source: "session", values: { modelId: claudeAgentModelId("fable") } }], revisions);
  assert.deepEqual([kept.controls.ultracode, kept.defaults.sources.ultracode], [true, "global"]);
  const asked = resolveControls([{ source: "session", values: { ultracode: true, modelId: "generated-hosted-model" } }], revisions);
  assert.equal(asked.controls.ultracode, true, "an explicit choice is kept so the service can refuse it");
});

test("a phone may choose Ultracode, and /ultracode is a queueable control whose help names the cost", () => {
  assert.ok(PHONE_CONTROL_KEYS.includes("ultracode"));
  assert.equal(phoneOverridesViolation({ modelId: claude.modelId, ultracode: true }), null);
  assert.equal(phoneControlsViolation(claude, { ...claude, ultracode: true }), null);
  assert.ok(phoneControlsViolation(claude, { ...claude, ultracode: true, autonomy: "Autopilot" }));
  assert.ok(QUEUEABLE_CONTROL_COMMANDS.includes("ultracode"));
  const help = slashCommands.find((command) => command.name === "ultracode");
  assert.match(help?.description ?? "", /many subagents.*uses more of your plan/);
  assert.equal(help && "argument" in help ? help.argument : null, "[on|off]");
});

for (const harness of ["claude stream-json", "claude sdk"] as const) {
  test(`${harness}: /ultracode turns the setting on for the next turn, off again, and is refused on another model`, { timeout: ciTime(120_000) }, async () => {
    const fixture = await harnessFixture(harness), sdk = await new MoguriSdk(fixture.service.connection).ready();
    const runs = async () => (await fixture.log()).flatMap((entry) => isSessionStart(entry.args) ? [entry.args] : []);
    const turn = async (prompt: string) => { await fixture.send(prompt); await waitFor(() => !fixture.session().turnId && fixture.session().status === "completed", 30_000); await sdk.refresh(); };
    try {
      assert.equal(sdk.getState().snapshot!.provider.models.find((model) => model.id === fixture.modelId)?.ultracode, true);
      const status = await sdk.slash(fixture.sessionId, "/ultracode");
      assert.match(status.kind === "text" ? status.text : "", /Ultracode is off.*many subagents.*uses more of your plan/);
      await turn("generated plain turn");
      assert.deepEqual((await runs()).map(settingsOf), [[]]);

      const on = await sdk.slash(fixture.sessionId, "/ultracode on");
      assert.match(on.kind === "ok" ? on.message : "", /Ultracode is on.*uses more of your plan/);
      assert.equal(fixture.session().controls.ultracode, true);
      await sdk.refresh();
      assert.match(JSON.stringify(await sdk.slash(fixture.sessionId, "/ultracode")), /Ultracode is on/);
      await turn("generated ultracode turn");
      assert.deepEqual(settingsOf((await runs())[1]!), [{ ultracode: true }]);
      assert.equal(JSON.stringify(await fixture.log()).includes("--effort"), false);

      await sdk.slash(fixture.sessionId, "/ultracode off"); await sdk.refresh();
      assert.equal(Object.hasOwn(fixture.session().controls, "ultracode"), false);
      await turn("generated plain turn again");
      assert.deepEqual(settingsOf((await runs())[2]!), []);
      await assert.rejects(() => sdk.slash(fixture.sessionId, "/ultracode maybe"), /Use \/ultracode on, \/ultracode off/);

      await sdk.sessions.ultracode(fixture.sessionId, true); await sdk.refresh();
      const other = sdk.getState().snapshot!.provider.models.find((model) => !model.synthetic && !model.ultracode)!;
      await sdk.sessions.selectModel(fixture.sessionId, other.id); await sdk.refresh();
      assert.equal(Object.hasOwn(fixture.session().controls, "ultracode"), false, "choosing another model drops the setting");
      await assert.rejects(() => fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
        controls: { ...fixture.session().controls, ultracode: true } })), /only a Claude Agent model can use it/);
      await assert.rejects(() => sdk.slash(fixture.sessionId, "/ultracode on"), /only a Claude Agent model can use it/);
      await assert.rejects(() => sdk.sessions.create(null, "Generated refused Ultracode", { modelId: other.id, ultracode: true }), /only a Claude Agent model can use it/);
      assert.match(JSON.stringify(await sdk.slash(fixture.sessionId, "/ultracode")), /not a Claude Agent model/);
      assert.equal(Object.hasOwn(fixture.session().controls, "ultracode"), false);
    } finally { sdk.disconnect(); await fixture.close(); }
  });
}

test("a Claude Code below the Ultracode floor fails the turn with an update notice and starts no session", { timeout: ciTime(90_000) }, async () => {
  const fixture = await harnessFixture("claude stream-json", {}, { FAKE_CLAUDE_VERSION: "2.1.283" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await sdk.sessions.ultracode(fixture.sessionId, true);
    await fixture.send("generated ultracode turn");
    await waitFor(() => !fixture.session().turnId && fixture.session().status === "failed", 30_000);
    assert.match(fixture.session().lastError ?? "", /Ultracode needs Claude Code 2\.1\.284 or later, and this is 2\.1\.283\. Update Claude Code/);
    assert.equal((await fixture.log()).some((entry) => isSessionStart(entry.args)), false, "Claude Code was never started for the turn");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("/ultracode is accepted as a queued control and applied by its slash command, like /effort", { timeout: ciTime(90_000) }, async () => {
  const fixture = await harnessFixture("claude stream-json"), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await sdk.commands.control(fixture.sessionId, "ultracode", "on", "cli");
    await waitFor(() => fixture.session().controls.ultracode === true && !fixture.session().queue.length, 30_000);
    await assert.rejects(() => sdk.command({ type: "slash.control.enqueue", sessionId: fixture.sessionId, client: "cli", name: "ultracode", argument: "" }));
  } finally { sdk.disconnect(); await fixture.close(); }
});
