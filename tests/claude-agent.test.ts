import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envelope, HARNESS_STEER_NOTE } from "../apps/service/src/controller.ts";
import { ClaudeTurnInput } from "../apps/service/src/claude-turn-input.ts";
import { ClaudeStreamNormalizer, claudeStreamArgs, claudeUserMessage, summarizeResult } from "../apps/service/src/claude-agent-stream.ts";
import { MINIMUM_CLAUDE_CODE_VERSION, claudeAgentEnvironment, claudeOwnOutputDirectories, claudeOwnOutputRead, claudePolicyCall, parseAuthStatus, resolveClaudeExecutable } from "../apps/service/src/claude-agent.ts";
import type { AgentWorkerMessage } from "../apps/service/src/agent-harness-protocol.ts";
import { claudeAgentModelId, defaultClaudeAgentSettings, routingModelReady, claudeAgentModelInfo, type ClaudeAgentTransport, type UserSettings } from "../packages/protocol/src/index.ts";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { EventStore, claudeAgentSchemaMarker } from "../apps/service/src/store.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { removeClaudeAgentFixtureMarker, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { readJsonLines } from "./fixtures/json-lines.ts";

const fake = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
async function fakeClaude(directory: string, auth = "api_key"): Promise<{ executable: string; log: string }> {
  const log = join(directory, "fake-claude.log");
  const executable = generatedProgram(join(directory, "claude"), { node: fake, env: { FAKE_CLAUDE_AUTH: auth, FAKE_CLAUDE_LOG: log } });
  return { executable, log };
}
async function claudeFixture(transport: ClaudeAgentTransport, auth = "api_key") {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-claude-"));
  const { executable, log } = await fakeClaude(directory, auth);
  const fixture = await setupFixture({ platform: { claudeAgent: { executable, environment: { PATH: process.env.PATH, HOME: directory } } } });
  const settings = fixture.service.controller.snapshot().settings;
  await fixture.service.controller.dispatch(envelope({ type: "settings.update", expectedRevision: settings.revision, acknowledgePromptRisk: false,
    settings: { ...settings.values, claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport } } }));
  return { ...fixture, executable, log, close: async () => { await fixture.close(); await removeGenerated(directory); } };
}
const modelId = claudeAgentModelId("sonnet");
const argument = (args: string[], name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1); };

test("Claude stream normalization keeps per-block and cumulative assistant messages, tool results and cumulative usage", () => {
  const frames: AgentWorkerMessage[] = [];
  const normalizer = new ClaudeStreamNormalizer("11111111-1111-4111-8111-111111111111", (frame) => frames.push(frame));
  assert.throws(() => normalizer.handle({ type: "system", subtype: "init", session_id: "22222222-2222-4222-8222-222222222222" }), /different native session/);
  normalizer.handle({ type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111", model: "sonnet" });
  normalizer.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "Hello" }] } });
  normalizer.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });
  normalizer.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m2", content: [{ type: "text", text: "A" }] } });
  normalizer.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m2", content: [{ type: "text", text: "A" }, { type: "thinking", thinking: "why" }] } });
  normalizer.handle({ type: "assistant", parent_tool_use_id: "toolu_parent", message: { id: "m3", content: [{ type: "text", text: "subagent" }] } });
  normalizer.handle({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: [{ type: "text", text: "denied" }] }] } });
  const messages = frames.filter((frame) => frame.kind === "agent.response");
  assert.equal(frames.filter((frame) => frame.kind === "agent.step").length, 2);
  assert.deepEqual(messages.at(1) && { text: messages[1]!.text, calls: messages[1]!.toolCalls.map((call) => call.id) }, { text: "Hello", calls: ["t1"] });
  assert.deepEqual(messages.at(-1) && { text: messages.at(-1)!.text, reasoning: messages.at(-1)!.reasoning }, { text: "A", reasoning: "why" });
  assert.equal(normalizer.stepFor("t1"), messages[1]!.stepId);
  assert.deepEqual(frames.at(-1), { kind: "agent.tool_result", callId: "t1", text: "denied", isError: true });
  const usage = summarizeResult({ subtype: "success", total_cost_usd: 0.5, num_turns: 2, duration_ms: 9,
    modelUsage: { a: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 4 }, b: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }, "s");
  assert.deepEqual([usage.outcome, usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.harnessEstimatedUsd], ["completed", 4, 3, 1, 4, 0.5]);
  assert.equal(summarizeResult({ subtype: "error_during_execution", errors: ["boom"] }, "s").diagnostic, "boom");
  assert.equal(summarizeResult({ subtype: "success" }, "s").inputTokens, null);
});

test("Claude context filling comes from the last main-agent call, a compact_boundary resets it, and the window from the main model's modelUsage", () => {
  const frames: AgentWorkerMessage[] = [];
  const normalizer = new ClaudeStreamNormalizer("11111111-1111-4111-8111-111111111111", (frame) => frames.push(frame));
  normalizer.handle({ type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111", model: "generated-main" });
  normalizer.handle({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "generated-main", content: [{ type: "text", text: "A" }],
    usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 30 } } });
  normalizer.handle({ type: "assistant", parent_tool_use_id: "toolu_parent", message: { id: "m2", model: "generated-small", content: [{ type: "text", text: "sub" }],
    usage: { input_tokens: 99_999, output_tokens: 1 } } });
  normalizer.handle({ type: "result", subtype: "success", modelUsage: { "generated-main": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 }, "generated-small": { inputTokens: 1, outputTokens: 1, contextWindow: 1 } } });
  assert.deepEqual([normalizer.result?.contextTokens, normalizer.result?.contextWindow], [1240, 200_000]);
  normalizer.handle({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 180_000 } });
  normalizer.handle({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual" } });
  assert.deepEqual(frames.filter((frame) => frame.kind === "agent.compacted"), [{ kind: "agent.compacted", trigger: "auto", preTokens: 180_000 }, { kind: "agent.compacted", trigger: "manual", preTokens: null }]);
  normalizer.handle({ type: "result", subtype: "success", modelUsage: {} });
  assert.deepEqual([normalizer.result?.contextTokens, normalizer.result?.contextWindow], [null, null]);
});

test("Claude Agent's own output folders are exact to the native session and survive no symlink or pattern escape", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-claude-home-")));
  try {
    const session = "11111111-2222-4333-8444-555555555555", root = "/generated/root.repo";
    const dirs = claudeOwnOutputDirectories(session, root, { HOME: home }, 501);
    const results = join(home, ".claude", "projects", "-generated-root-repo", session, "tool-results");
    assert.ok(dirs.includes(results)); assert.ok(dirs.includes(resolve("/tmp", "claude-501", "-generated-root-repo", session, "tasks")));
    assert.deepEqual(claudeOwnOutputDirectories("../escape", root, { HOME: home }, 501), []);
    assert.deepEqual(claudeOwnOutputDirectories(session, root, { HOME: home, CLAUDE_CONFIG_DIR: join(home, "config") }, 501).filter((dir) => dir.includes("tool-results")), [join(home, "config", "projects", "-generated-root-repo", session, "tool-results")]);
    const read = (name: string, input: Record<string, unknown>) => claudeOwnOutputRead({ id: "r", name, arguments: input }, dirs);
    assert.equal(read("Read", { file_path: join(results, "a.txt") }), true);
    assert.equal(read("Grep", { pattern: "x", path: results }), true);
    assert.equal(read("Glob", { pattern: "/etc/*", path: results }), false);
    assert.equal(read("Grep", { pattern: "x", path: results, glob: "../../*" }), false);
    assert.equal(read("Read", { file_path: join(results, "..", "a.txt") }), false);
    assert.equal(read("Read", { file_path: "tool-results/a.txt" }), false);
    assert.equal(read("Write", { file_path: join(results, "a.txt") }), false);
    assert.equal(read("Bash", { command: `cat ${join(results, "a.txt")}` }), false);
    await mkdir(results, { recursive: true }); await writeFile(join(home, "secret.txt"), "generated");
    await symlink(join(home, "secret.txt"), join(results, "link.txt"));
    assert.equal(read("Read", { file_path: join(results, "link.txt") }), false);
  } finally { await removeGenerated(home); }
});

test("Claude Agent maps tools onto Moguri policy subjects, curates its environment and stays out of Kupo pools", async () => {
  const root = "/generated/root";
  assert.deepEqual(claudePolicyCall({ id: "a", name: "Bash", arguments: { command: "npm test" } }, root)?.arguments, { command: "npm test" });
  assert.deepEqual(claudePolicyCall({ id: "b", name: "Edit", arguments: { file_path: "/generated/root/src/a.ts" } }, root), { id: "b", name: "write_file", arguments: { path: "src/a.ts" } });
  assert.equal(claudePolicyCall({ id: "c", name: "Write", arguments: { file_path: "/elsewhere/a.ts" } }, root)?.arguments.path, "../../elsewhere/a.ts");
  assert.equal(claudePolicyCall({ id: "d", name: "Task", arguments: {} }, root).name, "claude:Task");
  const environment = claudeAgentEnvironment({ PATH: "/usr/bin", HOME: "/generated/home", ANTHROPIC_API_KEY: "generated", MOGURI_TOKEN: "secret", GITHUB_TOKEN: "secret", AWS_PROFILE: "generated" }, resolve("/generated/bin/claude"));
  assert.equal(environment.ANTHROPIC_API_KEY, "generated"); assert.equal(environment.AWS_PROFILE, "generated");
  assert.equal(environment.MOGURI_TOKEN, undefined); assert.equal(environment.GITHUB_TOKEN, undefined);
  assert.ok(environment.PATH!.split(delimiter).includes(resolve("/generated/bin")));
  assert.equal(environment.USER, userInfo().username); assert.equal(environment.LOGNAME, userInfo().username);
  const named = claudeAgentEnvironment({ PATH: "/usr/bin", HOME: "/generated/home", USER: "generated-user" }, resolve("/generated/bin/claude"));
  assert.equal(named.USER, "generated-user"); assert.equal(named.LOGNAME, "generated-user");
  assert.equal(parseAuthStatus(1, JSON.stringify({ authMethod: "claude.ai" })), "none");
  assert.equal(parseAuthStatus(0, JSON.stringify({ authMethod: "claude.ai", email: "generated@example.invalid" })), "claude.ai");
  assert.equal(parseAuthStatus(0, "not json"), "unknown");
  await assert.rejects(resolveClaudeExecutable({ ...defaultClaudeAgentSettings(), executablePath: null }, { executable: "relative/claude" }), /absolute/);
  assert.equal(await resolveClaudeExecutable(defaultClaudeAgentSettings(), { installLocations: [] }, { PATH: "/nonexistent-generated" }), null);
  assert.equal(routingModelReady(claudeAgentModelInfo("sonnet"), { allowHosted: true }, "Local"), false);
  const args = claudeStreamArgs({ kind: "claude.start", transport: "stream-json", executable: "/x", environment: {}, root: "/r", prompt: "p", model: "opus",
    nativeSessionId: "11111111-1111-4111-8111-111111111111", resume: true, readOnly: true, appendSystemPrompt: "m" });
  const message = claudeUserMessage({ kind: "claude.start", transport: "sdk", executable: "/x", environment: {}, root: "/r", prompt: "describe", model: "opus",
    nativeSessionId: "11111111-1111-4111-8111-111111111111", resume: false, readOnly: false, appendSystemPrompt: "m", images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }] });
  assert.deepEqual(message.message.content, [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }, { type: "text", text: "describe" }]);
  assert.equal(claudeAgentModelInfo("opus").imageInput, true);
  assert.deepEqual([args.at(-2), args.at(-1), args[args.indexOf("--permission-mode") + 1], args[args.indexOf("--model") + 1]], ["--resume", "11111111-1111-4111-8111-111111111111", "plan", "opus"]);
});

for (const transport of ["stream-json", "sdk"] as const) {
  test(`Claude Agent (${transport}) runs the user's own executable, routes every tool through Moguri approval and resumes the native session`, { timeout: ciTime(60_000) }, async () => {
    const fixture = await claudeFixture(transport);
    try {
      const provider = await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId) &&
        fixture.service.controller.snapshot().provider.connections?.find((connection) => connection.id === "claude-agent"), 15_000);
      assert.equal(provider.status, "connected");
      await assert.rejects(fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
        controls: { ...fixture.session().controls, modelId, budget: { kind: "limited", tokens: 1000, basis: "estimate" } } })), /token\/USD caps/);
      await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
        controls: { ...fixture.session().controls, modelId } }));

      await fixture.send("generated claude write");
      const approval = await waitFor(() => fixture.session().pendingApproval, 20_000);
      assert.equal(approval.call.name, "Write"); assert.equal(approval.call.harness, "claude-agent");
      await assert.rejects(fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: approval.id, allow: true,
        remember: { scope: "session", match: "exact" } })), /one exact call/);
      await fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: approval.id, allow: true }));
      const first = await fixture.terminal();
      assert.equal(first.status, "completed", first.lastError ?? "");
      assert.equal(await readFile(join(fixture.project, "claude-output.txt"), "utf8"), "generated by fake claude\n");
      const binding = first.agentSession!;
      assert.equal(binding.resumed, false); assert.equal(binding.transport, transport); assert.equal(binding.authMethod, "api_key"); assert.equal(binding.root, await realpath(fixture.project));
      assert.ok(first.messages.some((message) => message.role === "assistant" && message.text === "Generated Claude write complete."));
      assert.equal(first.messages.find((message) => message.role === "tool" && message.toolCalls?.[0]?.name === "Write")?.outcome, "completed");
      assert.equal(first.messages.some((message) => message.role === "notice"), false, "harness usage never becomes a chat notice");
      const estimate = fixture.service.controller.snapshot().sessionTelemetry[fixture.sessionId]!.estimate!;
      assert.equal(estimate.knownEstimatedUsd, 0.0125); assert.ok(estimate.harnessCalls! > 0); assert.notEqual(estimate.inputTokens, null);
      assert.equal(first.processes.at(-1)?.outcome, "completed");
      assert.deepEqual(fixture.service.controller.snapshot().budgetEntries, []);

      await fixture.send("generated follow-up");
      const second = await waitFor(() => { const current = fixture.session(); return current.messages.some((message) => message.text.startsWith("Generated Claude reply: generated follow-up")) && !current.turnId ? current : false; }, 20_000);
      assert.equal(second.status, "completed");
      assert.equal(second.agentSession?.nativeSessionId, binding.nativeSessionId); assert.equal(second.agentSession?.resumed, true);
      const launches = (await readJsonLines<{ args?: string[]; env?: string[] }>(fixture.log)).filter((entry) => entry.args && entry.args[0] !== "--version" && entry.args[0] !== "auth" && !entry.args.includes("--strict-mcp-config"));
      assert.equal(launches.length, 2);
      assert.equal(argument(launches[0]!.args!, "--session-id"), binding.nativeSessionId);
      assert.equal(argument(launches[1]!.args!, "--resume"), binding.nativeSessionId);
      assert.deepEqual(launches.flatMap((entry) => entry.env ?? []), []);
    } finally { await fixture.close(); }
  });
}

for (const allowNetwork of [true, false]) {
  test(`Claude Agent settles a ${allowNetwork ? "granted" : "denied"} sandbox network prompt so the chat can still be archived`, { timeout: ciTime(60_000) }, async () => {
    const fixture = await claudeFixture("stream-json");
    try {
      await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
      await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
        controls: { ...fixture.session().controls, modelId } }));
      await fixture.send("generated claude network");
      const command = await waitFor(() => fixture.session().pendingApproval?.call.name === "Bash" && fixture.session().pendingApproval, 20_000);
      await fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: command.id, allow: true }));
      const network = await waitFor(() => fixture.session().pendingApproval?.call.name === "SandboxNetworkAccess" && fixture.session().pendingApproval, 20_000);
      await fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: network.id, allow: allowNetwork }));
      const done = await fixture.terminal();
      assert.equal(done.status, "completed", done.lastError ?? "");
      const prompt = done.messages.find((message) => message.role === "tool" && message.toolCalls?.[0]?.name === "SandboxNetworkAccess");
      assert.equal(prompt?.outcome, allowNetwork ? "completed" : "denied");
      assert.ok(done.messages.some((message) => message.role === "assistant" && message.text === `Generated network ${allowNetwork ? "allowed" : "denied"}.`));
      await fixture.service.controller.dispatch(envelope({ type: "session.archive", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision }));
      assert.equal(fixture.session().status, "archived");
    } finally { await fixture.close(); }
  });
}

test("Claude's input closes at the first result unless background work or its follow-up is still due", async () => {
  const tasks = (...values: object[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: values });
  let closed = 0;
  const plain = new ClaudeTurnInput(() => closed++);
  plain.handle({ type: "assistant" }); assert.equal(closed, 0);
  plain.handle({ type: "result" }); assert.equal(closed, 1);
  const ambient = new ClaudeTurnInput(() => closed++);
  ambient.handle(tasks({ task_id: "a", ambient: true })); ambient.handle({ type: "result" }); assert.equal(closed, 2);
  const watched = new ClaudeTurnInput(() => closed++, 20, 60_000);
  watched.handle(tasks({ task_id: "a" })); watched.handle({ type: "result" });
  watched.handle(tasks()); watched.handle({ type: "system", subtype: "init" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(closed, 2, "the follow-up turn still needs its permission answers");
  watched.handle({ type: "result" });
  await waitFor(() => closed === 3, 5_000);
  const server = new ClaudeTurnInput(() => closed++, 60_000, 20);
  server.handle(tasks({ task_id: "dev-server" })); server.handle({ type: "result" });
  await waitFor(() => closed === 4, 5_000);
});
for (const transport of ["stream-json", "sdk"] as const) {
  test(`Claude Agent (${transport}) can still ask for permission after a background watcher ends`, { timeout: ciTime(60_000) }, async () => {
    const fixture = await claudeFixture(transport);
    try {
      await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
      await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
        controls: { ...fixture.session().controls, modelId } }));
      await fixture.send("generated claude watcher");
      await fixture.approve(true);
      await waitFor(() => fixture.session().messages.some((message) => message.text === "Waiting on CI."), 20_000);
      await fixture.approve(true);
      const done = await fixture.terminal();
      assert.equal(done.messages.filter((message) => message.role === "assistant").at(-1)?.text, "Generated checks were read.");
    } finally { await fixture.close(); }
  });
}
test("Claude Agent (sdk) runs a turn on the oldest supported Claude Code, with the session tools on its command line", { timeout: ciTime(60_000) }, async () => {
  const fixture = await harnessFixture("claude sdk", {}, { FAKE_CLAUDE_VERSION: MINIMUM_CLAUDE_CODE_VERSION.join(".") });
  try {
    await fixture.send("generated old version");
    const done = await fixture.terminal();
    assert.equal(done.status, "completed", done.lastError ?? "");
    const launch = (await fixture.log()).map((entry) => (entry.args ?? []) as string[]).find((args) => argument(args, "--session-id"))!;
    assert.deepEqual(Object.keys(JSON.parse(argument(launch, "--mcp-config")!).mcpServers), ["moguri_session"]);
    assert.equal(launch.includes("--await-initialize"), false);
  } finally { await fixture.close(); }
});
test("Claude Agent names a new chat before it starts on the request and never keeps Moguri model options", { timeout: ciTime(60_000) }, async () => {
  const fixture = await claudeFixture("stream-json");
  try {
    await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    const created = await fixture.service.controller.dispatch(envelope({ type: "session.create", projectId: fixture.session().projectId }));
    const sessionId = created.id!, session = () => fixture.service.controller.snapshot().sessions.find((entry) => entry.id === sessionId)!;
    assert.equal(session().titleSource, "factory");
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId, expectedRevision: session().revision,
      controls: { ...session().controls, modelId, modelOptions: { contextWindow: 200_000 } } }));
    assert.equal(session().controls.modelOptions, undefined, "Claude Agent owns its thinking and context settings");
    await fixture.service.controller.dispatch(envelope({ type: "draft.save", sessionId, expectedRevision: session().draft.revision, text: "generated follow-up", attachments: [] }));
    await fixture.service.controller.dispatch(envelope({ type: "message.send", sessionId, expectedRevision: session().draft.revision, delivery: "queue" }));
    const done = await waitFor(() => { const current = session(); return !current.turnId && current.status === "completed" ? current : false; }, 30_000);
    assert.equal(done.title, "Generated title: generated follow-up"); assert.equal(done.titleSource, "model");
    const events = fixture.service.store.events().filter((event) => event.session_id === sessionId).map((event) => event.event_type);
    assert.ok(events.indexOf("agent.title_reported") >= 0 && events.indexOf("agent.title_reported") < events.indexOf("agent.session_bound"),
      "the title lands before Claude Code starts the request");
    assert.equal(fixture.service.controller.snapshot().sessionTelemetry[sessionId]!.estimate!.harnessCalls, 2, "the naming call counts as a harness model call");
  } finally { await fixture.close(); }
});

test("Claude Agent sends a prompt with a user-selected skill instead of leaving it queued, and receives the whole skill body", { timeout: ciTime(60_000) }, async () => {
  const fixture = await claudeFixture("stream-json");
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision, controls: { ...fixture.session().controls, modelId } }));
    const root = join(fixture.directory, "generated-harness-skill"); await mkdir(root);
    await writeFile(join(root, "SKILL.md"), "---\nname: generated-harness-skill\ndescription: Generated skill for a harness prompt\n---\nGenerated harness skill body.\n");
    const current = sdk.settings.get()!;
    await sdk.settings.update({ ...current.values, skillSources: [{ id: "generated-harness", name: "Generated harness source", kind: "local", path: root, enabled: true }] }, current.revision);
    const skill = (await sdk.skills.find("", { sessionId: fixture.sessionId })).skills[0]!;
    await sdk.skills.use(fixture.sessionId, skill.id, skill.digest, fixture.session().draft.revision, "Generated skill request.");
    await sdk.command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, delivery: "auto" });
    const done = await waitFor(() => { const session = fixture.session(); return session.messages.some((message) => message.role === "user") && !session.turnId && !session.queue.length ? session : false; }, 30_000);
    assert.equal(done.lastError ?? null, null); assert.equal(done.status, "completed");
    const prompts = await readJsonLines<{ prompt?: string }>(fixture.log);
    assert.match(prompts.findLast((entry) => entry.prompt)!.prompt!, /Generated skill request\.[\s\S]*<user-selected-skill name="generated-harness-skill"[^>]*>[\s\S]*Generated harness skill body\./);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("Claude Agent denial, stop and missing sign-in keep truthful outcomes without fallback", { timeout: ciTime(60_000) }, async () => {
  const fixture = await claudeFixture("stream-json");
  try {
    await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
      controls: { ...fixture.session().controls, modelId } }));
    await fixture.send("generated claude write");
    await fixture.approve(false);
    const denied = await fixture.terminal();
    assert.equal(denied.status, "completed");
    assert.equal(existsSync(join(fixture.project, "claude-output.txt")), false);
    assert.equal(denied.messages.find((message) => message.role === "tool")?.outcome, "denied");
    assert.ok(denied.messages.some((message) => message.text === "Generated Claude write was denied."));

    await fixture.send("generated claude hang");
    await waitFor(() => fixture.session().messages.some((message) => message.text === "Generated Claude is working."), 20_000);
    // A harness cannot take input mid-turn: a steer interrupts it and runs next, asking the agent to continue the earlier work.
    await fixture.send("generated steer", "steer");
    const steered = await waitFor(() => { const value = fixture.session(); return !value.turnId && value.messages.some((message) => message.role === "assistant" && message.text === `Generated Claude reply: ${HARNESS_STEER_NOTE}`) ? value : false; }, 20_000);
    assert.ok(steered.messages.some((message) => message.role === "user" && message.text.startsWith("generated steer") && message.text.includes(HARNESS_STEER_NOTE)));
    await fixture.send("generated claude hang");
    await waitFor(() => fixture.session().messages.filter((message) => message.text === "Generated Claude is working.").length === 2, 20_000);
    await fixture.service.controller.dispatch(envelope({ type: "session.stop", sessionId: fixture.sessionId }));
    const stopped = await fixture.terminal();
    assert.equal(stopped.status, "stopped");
    const process = stopped.processes.at(-1)!;
    assert.throws(() => globalThis.process.kill(process.pid, 0));
  } finally { await fixture.close(); }

  const unsigned = await claudeFixture("stream-json", "none");
  try {
    const connection = await waitFor(() => { const value = unsigned.service.controller.snapshot().provider.connections?.find((entry) => entry.id === "claude-agent"); return value?.status === "disconnected" && value.diagnostic?.includes("claude auth login") ? value : false; }, 15_000);
    assert.match(connection.diagnostic!, /never collects Claude credentials/);
    await assert.rejects(unsigned.service.controller.dispatch(envelope({ type: "session.configure", sessionId: unsigned.sessionId, expectedRevision: unsigned.session().revision,
      controls: { ...unsigned.session().controls, modelId } })), /not signed in/);
  } finally { await unsigned.close(); }
});

test("Claude Agent keeps hard denials, flags unapproved results, kills its process group and only resumes unchanged native sessions", { timeout: ciTime(90_000) }, async () => {
  const fixture = await claudeFixture("stream-json");
  const log = () => readJsonLines<{ args?: string[]; prompt?: string; orphan?: number }>(fixture.log);
  const settings = async (change: (values: UserSettings) => UserSettings) => {
    const current = fixture.service.controller.snapshot().settings;
    await fixture.service.controller.dispatch(envelope({ type: "settings.update", expectedRevision: current.revision, acknowledgePromptRisk: false, settings: change(current.values) }));
  };
  const resume = () => fixture.service.controller.dispatch(envelope({ type: "session.resume", sessionId: fixture.sessionId }));
  const users = () => fixture.session().messages.filter((message) => message.role === "user").length;
  const turn = async (text: string) => {
    const before = users(); await fixture.send(text);
    return waitFor(() => { const current = fixture.session(); return users() > before && !current.turnId && !current.queue.length && ["completed", "failed", "partial", "stopped"].includes(current.status) ? current : false; }, 20_000);
  };
  try {
    await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision, controls: { ...fixture.session().controls, modelId } }));

    const crashed = await turn("generated claude crash");
    assert.equal(crashed.status, "failed");
    // Claude Code never initialized, so no native session was bound or can be resumed.
    assert.equal(crashed.agentSession, undefined);
    const unconfirmed = (await log()).findLast((entry) => entry.args?.includes("--session-id"))!.args!;
    await resume();
    const first = await turn("generated claude text");
    assert.equal(first.status, "completed", first.lastError ?? ""); assert.equal(first.agentSession?.resumed, false);
    assert.notEqual(first.agentSession?.nativeSessionId, argument(unconfirmed, "--session-id"));
    // Claude may read its own task output and tool results outside the root, but not another session's or an escape from them.
    // Where Claude Code keeps task output on Windows is not documented, so only its tool results are recognized there.
    const own = await turn("generated claude own output");
    assert.ok(own.messages.some((message) => message.text === `Generated own output reads: ${process.platform !== "win32"},true,false,false`), own.lastError ?? "");
    // D96: context filling from the last main-agent call, the reported window, and Claude Code's own compaction.
    assert.deepEqual([own.agentContext?.usedTokens, own.agentContext?.contextWindow, own.agentContext?.compactions], [1240, 200_000, 0]);
    const compacted = await turn("generated claude compact");
    assert.deepEqual([compacted.agentContext?.compactions, compacted.agentContext?.lastCompaction?.trigger, compacted.agentContext?.lastCompaction?.preTokens, compacted.agentContext?.usedTokens],
      [1, "auto", 150_000, 1240]);
    assert.ok(fixture.service.controller.events(0).some((event) => event.event_type === "agent.compacted" && event.session_id === fixture.sessionId));

    await settings((values) => ({ ...values, permissions: { ...values.permissions, tools: [...values.permissions.tools, { id: "generated-deny-commands", tool: "run_command", decision: "deny", pathPrefix: "" }] } }));
    const denied = await turn("generated claude script");
    assert.equal(denied.messages.findLast((message) => message.role === "tool")?.outcome, "denied");
    assert.ok(denied.messages.some((message) => message.text === "Generated script denied."));
    await settings((values) => ({ ...values, permissions: { ...values.permissions, tools: values.permissions.tools.filter((rule) => rule.id !== "generated-deny-commands") } }));
    await fixture.service.controller.dispatch(envelope({ type: "session.autonomy", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision, autonomy: "Autopilot" }));
    // D90: Autopilot runs scripts without asking; installing software on the computer still asks.
    const scripted = await turn("generated claude script");
    assert.ok(scripted.messages.some((message) => message.text === "Generated script approved."));
    await fixture.send("generated claude install");
    const install = await waitFor(() => fixture.session().pendingApproval, 20_000);
    assert.deepEqual([install.call.name, install.call.arguments.command], ["Bash", "brew install generated-tool"]);
    await fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: install.id, allow: false }));
    await fixture.terminal();

    const rogue = await turn("generated claude rogue");
    assert.equal(rogue.status, "partial"); assert.match(rogue.lastError ?? "", /never approved/);
    assert.equal(rogue.messages.findLast((message) => message.role === "tool")?.outcome, "unconfirmed");
    await resume();

    const orphaned = await turn("generated claude orphan");
    assert.equal(orphaned.status, "completed", orphaned.lastError ?? "");
    const orphan = (await log()).findLast((entry) => entry.orphan)!.orphan!;
    assert.throws(() => process.kill(orphan, 0));

    const { automaticApprovals: _, modelOptions: __, ...manual } = fixture.session().controls;
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision,
      controls: { ...manual, modelId: fixture.modelId, autonomy: "Manual" } }));
    assert.equal((await turn("generated moguri turn")).status, "completed");
    await fixture.service.controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision, controls: { ...manual, autonomy: "Manual", modelId } }));
    const paste = Array.from({ length: 60 }, (_, index) => `generated pasted line ${index}`).join("\n");
    const handed = await turn(paste);
    assert.equal(handed.status, "completed"); assert.equal(handed.agentSession?.resumed, false);
    const prompt = (await log()).findLast((entry) => entry.prompt)!.prompt!;
    assert.match(prompt, /Earlier conversation in this Moguri session/);
    assert.match(prompt, /Generated Copilot response/);
    assert.equal(prompt.split("Using Bash.").length - 1, 3);
    assert.match(prompt, /<pasted-text lines="60"[^>]*>\ngenerated pasted line 0\n[\s\S]*generated pasted line 59\n<\/pasted-text>/);

  } finally { await fixture.close(); }
});

test("Claude Agent runs a group chat from its Moguri folder and each write is authorized as the repository it lands in", { timeout: ciTime(90_000) }, async () => {
  const fixture = await claudeFixture("stream-json");
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args]);
  try {
    const secondPath = join(fixture.directory, "generated-group-second");
    await mkdir(secondPath); await writeFile(join(secondPath, "second.txt"), "Generated second source."); await writeFile(join(secondPath, "AGENTS.md"), "Generated second rules.");
    for (const path of [fixture.project, secondPath]) { git(path, "init", "-q", "-b", "main"); git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated base"); }
    const first = fixture.session().projectId!, second = (await sdk.projects.add(secondPath)).id!;
    const revision = (id: string) => fixture.service.controller.snapshot().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
    const group = await sdk.projects.group("Generated harness group", [{ projectId: first, revision: revision(first) }, { projectId: second, revision: revision(second) }]);
    await waitFor(() => fixture.service.controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    const created = await sdk.sessions.createFolder(group.id!, "Generated harness group work", { modelId, autonomy: "Autopilot" });
    const session = () => fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    await fixture.service.controller.dispatch(envelope({ type: "draft.save", sessionId: created.id!, expectedRevision: session().draft.revision, text: "generated claude group", attachments: [] }));
    await fixture.service.controller.dispatch(envelope({ type: "message.send", sessionId: created.id!, expectedRevision: session().draft.revision, delivery: "queue" }));
    // Autopilot approves writes inside each repository; a write to the group folder itself is outside every repository and needs a review.
    const outside = await waitFor(() => session().pendingApproval, 20_000);
    assert.match(String(outside.call.arguments.file_path), /generated-outside\.txt$/);
    await fixture.service.controller.dispatch(envelope({ type: "approval.respond", sessionId: created.id!, approvalId: outside.id, allow: false }));
    const done = await waitFor(() => !session().turnId && ["completed", "partial", "failed"].includes(session().status) ? session() : false, 20_000);
    assert.equal(done.agentSession?.root, done.groupRoot?.root);
    const folders = done.repositories!.map((binding) => binding.root.root.slice(done.groupRoot!.root.length + 1)).sort();
    assert.ok(done.messages.some((message) => message.text === `Generated group writes: ${folders.join("+")} true,true,false`), done.lastError ?? "");
    for (const binding of done.repositories!) assert.match(await readFile(join(binding.root.root, "generated-claude-group.txt"), "utf8"), /^Generated .* edit\.$/);
    assert.equal(existsSync(join(secondPath, "generated-claude-group.txt")), false);
    assert.equal(existsSync(join(done.groupRoot!.root, "generated-outside.txt")), false);
    const args = (await readJsonLines<{ args?: string[] }>(fixture.log)).findLast((entry) => entry.args)!.args!;
    assert.match(argument(args, "--append-system-prompt") ?? "", /This is a group chat[\s\S]*authorizes work in every listed repository/);
    const secondRoot = done.repositories!.find((binding) => binding.projectId === second)!.root.root;
    assert.ok(argument(args, "--append-system-prompt")!.includes(`Instructions: ${join(secondRoot, "AGENTS.md")}`), "each member's own instruction files are named");
    assert.match(argument(args, "--append-system-prompt")!, /call open_pull_requests of the moguri_session MCP server once/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("schema 107 upgrades to the Claude Agent marker and refuses premature markers or relabelled Claude history", async (t) => {
  for (const change of ["upgrade", "missing", "premature", "history"] as const) await t.test(change, async () => {
    const fixture = change === "history" ? await claudeFixture("stream-json") : await setupFixture();
    try {
      await fixture.service.close();
      const path = fixture.service.store.path, raw = new DatabaseSync(path);
      let original;
      try {
        if (change === "history") assert.throws(() => removeClaudeAgentFixtureMarker(new DatabaseSync(":memory:"), fixture.service.controller.events(0)), /genuine pre-108 history/);
        else if (change === "upgrade") removeClaudeAgentFixtureMarker(raw, fixture.service.controller.events(0));
        raw.exec(change === "missing" ? "DELETE FROM retention_metadata WHERE id='claude_agent_harness_schema'" : change === "premature" ? "PRAGMA user_version=107" :
          change === "history" ? "DELETE FROM retention_metadata WHERE id='claude_agent_harness_schema'; PRAGMA user_version=107" : "PRAGMA user_version=107");
        original = retainedCiphertextRows(raw);
      } finally { raw.close(); }
      if (change === "upgrade") {
        const reopened = new EventStore(path, fixture.retentionKey);
        try {
          assert.equal(reopened.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
          assert.equal(reopened.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(claudeAgentSchemaMarker)?.value, "1");
          assert.deepEqual(retainedCiphertextRows(reopened.db), original);
        } finally { reopened.close(); }
        return;
      }
      assert.throws(() => new EventStore(path, fixture.retentionKey),
        change === "missing" ? /Missing or invalid Claude Agent harness schema marker/ : change === "premature" ? /Premature Claude Agent schema marker/ : /pre-108 lineage/);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await fixture.close(); }
  });
});
