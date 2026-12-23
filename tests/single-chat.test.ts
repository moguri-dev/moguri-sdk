import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { envelope } from "../apps/service/src/controller.ts";
import { changedFiles } from "../apps/service/src/single-chat.ts";
import { claudeAgentModelId, defaultClaudeAgentSettings, singleChatFeed, singleChatRoutingPrompt, type UserSettings } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor, type GeneratedProviderOptions } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { ciTime } from "./fixtures/time-scale.ts";

type ToolRequest = { messages: { role: string; content: unknown }[]; tools?: { function?: { name: string } }[] };
const toolNames = (request: Record<string, unknown>) => ((request as ToolRequest).tools ?? []).map((tool) => tool.function?.name);
/** The router obeys "CALL {routes}"; an agent holds its turn on "HOLD" and otherwise reports. */
function scripted(raw: Record<string, unknown>) {
  const { messages } = raw as ToolRequest, latest = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
  const text = latest.map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n");
  if (latest.some((message) => message.role === "tool")) return { text: toolNames(raw).includes("route_work") ? `Generated router note: ${text}` : "Generated report after waiting." };
  if (toolNames(raw).includes("route_work")) {
    const call = /CALL (\[.*\])/.exec(text);
    return call ? { tool: { name: "route_work", args: { routes: JSON.parse(call[1]!) as unknown } } } : { text: "Which project?" };
  }
  if (/HOLD/.test(text)) return { tool: { name: "run_command", args: { command: `sleep ${ciTime(4)}`, timeoutMs: ciTime(20_000) } } };
  return { text: "Generated report." };
}
async function singleChatFixture(options: GeneratedProviderOptions & Parameters<typeof setupFixture>[0] = {}, extra: Partial<UserSettings> = {}) {
  const fixture = await setupFixture({ respond: scripted, ...options }), { controller } = fixture.service, state = () => controller.snapshot();
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const configure = (values: Partial<UserSettings>) => controller.dispatch(envelope({ type: "settings.update", expectedRevision: state().settings.revision, acknowledgePromptRisk: false, settings: { ...state().settings.values, ...values } }));
  const project = async (name: string, description: string) => {
    const path = join(fixture.directory, name); await mkdir(path); await writeFile(join(path, "shared.txt"), "Generated base.\n"); await writeFile(join(path, "README.md"), `# ${name}\n\n${description}\n`);
    const git = (...args: string[]) => execFileSync("git", ["-C", path, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "Generated base");
    return (await sdk.projects.add(path)).id!;
  };
  const api = await project("generated-api", "Serves generated orders."), web = await project("generated-web", "Shows generated orders.");
  await configure({ experiments: { singleChat: true }, startup: { ...state().settings.values.startup, global: { modelId: fixture.modelId, autonomy: "Autopilot", automaticApprovals: true } }, ...extra });
  const feedId = (await sdk.sessions.openSingleChat()).id!, session = (id: string) => state().sessions.find((value) => value.id === id)!, feed = () => singleChatFeed(state())!;
  const send = async (text: string) => {
    const draft = () => session(feedId).draft.revision;
    await controller.dispatch(envelope({ type: "draft.save", sessionId: feedId, expectedRevision: draft(), text, attachments: [] }));
    await controller.dispatch(envelope({ type: "message.send", sessionId: feedId, expectedRevision: draft(), delivery: "queue" }));
  };
  const routed = async (text: string) => { await send(text); await waitFor(() => session(feedId).messages.some((message) => message.text === text) && !session(feedId).turnId && !session(feedId).queue.length); };
  const settled = () => waitFor(() => feed().tasks.every((task) => task.state !== "working"));
  return { ...fixture, sdk, state, configure, api, web, feedId, session, feed, send, routed, settled, close: async () => { sdk.disconnect(); await fixture.close(); } };
}
const start = (project: string, title: string, task: string) => ({ action: "start", project, title, task });
const ask = (words: string, ...routes: unknown[]) => `${words} CALL ${JSON.stringify(routes)}`;
const shown = (fixture: Awaited<ReturnType<typeof singleChatFixture>>) => fixture.feed().entries.map((entry) => entry.kind === "task" ? fixture.session(entry.taskId).title : entry.kind === "message" ? entry.text : "overlap");

test("one message starts an ordinary session per route, and only their last replies and notifications reach the user", { timeout: ciTime(60_000) }, async () => {
  const fixture = await singleChatFixture();
  try {
    assert.equal((await fixture.sdk.sessions.openSingleChat()).id, fixture.feedId, "opening again returns the same chat");
    const text = ask("Add a generated total.", start(fixture.api, "Total in API", "Return the total."), start("generated-web", "Total in web", "Show the total."), start("generated-missing", "Nowhere", "Never runs."));
    await fixture.routed(text); await fixture.settled();
    const router = fixture.requests.find((request) => toolNames(request).includes("route_work"))!;
    assert.deepEqual(toolNames(router), ["route_work"], "the router has no other tool");
    assert.match(JSON.stringify(router.messages), /Serves generated orders\./);
    const { tasks } = fixture.feed();
    assert.deepEqual(tasks.map(({ title, project, state, reply }) => [title, project, state, reply?.text]), [["Total in API", "generated-api", "done", "Generated report."], ["Total in web", "generated-web", "done", "Generated report."]]);
    assert.deepEqual(shown(fixture), [text, "Total in API", "Total in web"]);
    for (const task of tasks) {
      const session = fixture.session(task.id);
      assert.ok(!session.createdParentSessionId && !session.coordinationParentId && session.workspaceId, "a task is an ordinary top-level session in its own worktree");
      assert.ok(session.messages[0]!.text.includes("The user's own message") && session.messages[0]!.text.includes("Add a generated total."));
    }
    assert.match(fixture.session(fixture.feedId).messages.findLast((message) => message.role === "tool")!.text, /No project is named generated-missing/);
    assert.deepEqual(fixture.state().attention.filter((entry) => entry.active).map((entry) => entry.sessionId).sort(), tasks.map((task) => task.id).sort());
    await fixture.routed("Fix the generated thing");
    assert.equal(shown(fixture).at(-1), "Which project?");
  } finally { await fixture.close(); }
});

test("a follow-up and a card reply reach the same task, and a chat the user started by hand is never written to", { timeout: ciTime(60_000) }, async () => {
  const fixture = await singleChatFixture();
  try {
    await fixture.routed(ask("Start it.", start(fixture.api, "Generated task", "Do it."))); await fixture.settled();
    const [task] = fixture.feed().tasks, own = (await fixture.sdk.sessions.create(fixture.api, "Generated own chat")).id!;
    await fixture.routed(ask("Now more.", { action: "continue", taskId: task!.id, task: "Do more." }, { action: "continue", taskId: own, task: "Never sent." })); await fixture.settled();
    await fixture.sdk.sessions.replyToTask(task!.id, "Typed on the card."); await fixture.settled();
    assert.deepEqual(fixture.session(task!.id).messages.filter((message) => message.role === "user").map((message) => message.text.split("\n")[0]), ["Do it.", "Do more.", "Typed on the card."]);
    assert.equal(fixture.session(own).messages.length, 0);
    await assert.rejects(fixture.sdk.sessions.replyToTask(own, "Never sent."), /only continues tasks it started/);
    assert.equal(fixture.feed().tasks.length, 1);
    assert.deepEqual(shown(fixture).slice(-2), ["Typed on the card.", "Generated task"]);
  } finally { await fixture.close(); }
});

test("a deny rule still wins, and with the mode off the chat is ordinary and its tasks stay", { timeout: ciTime(60_000) }, async () => {
  const fixture = await singleChatFixture();
  try {
    await fixture.routed(ask("Start it.", start(fixture.api, "Generated task", "Do it."))); await fixture.settled();
    const { permissions } = fixture.state().settings.values;
    await fixture.configure({ permissions: { ...permissions, tools: [...permissions.tools, { id: "generated-deny", tool: "route_work", pathPrefix: "", decision: "deny" }] } });
    await fixture.routed(ask("Again.", start(fixture.api, "Denied task", "Never runs.")));
    assert.equal(fixture.feed().tasks.length, 1);
    await fixture.configure({ permissions, experiments: { singleChat: false } });
    await assert.rejects(fixture.sdk.sessions.openSingleChat(), /Turn on the single chat/);
    await fixture.routed("Ordinary question");
    assert.ok(!toolNames(fixture.requests.at(-1)!).includes("route_work"));
    assert.equal(fixture.session(fixture.feed().tasks[0]!.id).messages.at(-1)!.text, "Generated report.");
  } finally { await fixture.close(); }
});

test("at most four tasks run at once, and new messages are routed while they run", { timeout: ciTime(90_000) }, async () => {
  const fixture = await singleChatFixture();
  try {
    const hold = (name: string) => start(fixture.api, name, "HOLD");
    await fixture.routed(ask("Four.", hold("One"), hold("Two"), hold("Three"), hold("Four")));
    await fixture.routed(ask("And another.", hold("Five")));
    const running = () => fixture.feed().tasks.filter((task) => fixture.session(task.id).turnId).length;
    await waitFor(() => running() === 4);
    assert.equal(fixture.feed().tasks.length, 5);
    assert.ok(fixture.feed().tasks.every((task) => task.state === "working"));
    await waitFor(() => { assert.ok(running() <= 4); return fixture.feed().tasks.every((task) => task.state === "done"); }, ciTime(60_000));
  } finally { await fixture.close(); }
});

test("two tasks changing the same file: the later one is told in its running turn, once", { timeout: ciTime(60_000) }, async () => {
  const fixture = await singleChatFixture();
  try {
    await fixture.routed(ask("Both.", start(fixture.api, "First", "HOLD"), start(fixture.api, "Second", "HOLD")));
    const [first, second] = fixture.feed().tasks.map((task) => task.id) as [string, string];
    await waitFor(() => [first, second].every((id) => fixture.session(id).turnId));
    const workspace = (id: string) => fixture.state().managedWorkspaces.find((value) => value.id === fixture.session(id).workspaceId)!;
    const { singleChat } = fixture.service.controller as unknown as { singleChat: { checkOverlap(): Promise<void> } };
    await writeFile(join(workspace(first).path, "shared.txt"), "First change.\n"); await writeFile(join(workspace(first).path, "package-lock.json"), "{}\n");
    await writeFile(join(workspace(second).path, "package-lock.json"), "{}\n");
    assert.deepEqual(await changedFiles(workspace(first), AbortSignal.timeout(10_000)), ["shared.txt"]);
    await singleChat.checkOverlap();
    assert.ok(!shown(fixture).includes("overlap"), "a shared lockfile is not overlapping work");
    await writeFile(join(workspace(second).path, "shared.txt"), "Second change.\n");
    await singleChat.checkOverlap(); await singleChat.checkOverlap();
    assert.deepEqual(fixture.feed().entries.filter((entry) => entry.kind === "overlap").map((entry) => [entry.taskIds, entry.files]), [[[first, second], ["shared.txt"]]]);
    await fixture.settled();
    const told = (id: string) => fixture.requests.filter((request) => JSON.stringify(request.messages).includes("is changing the same files") && JSON.stringify(request.messages).includes(id)).length;
    assert.ok(told(first) > 0, "the later agent read which session it overlaps with");
    assert.ok(fixture.session(second).messages.some((message) => message.role === "notice" && message.text.includes("shared.txt")));
    assert.match(fixture.session(first).messages.find((message) => message.role === "notice")!.text, /shared\.txt.*You started first, so continue/);
  } finally { await fixture.close(); }
});

test("a Claude Agent router gets only route_work and is refused everything else", { timeout: ciTime(90_000) }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-router-"));
  const executable = generatedProgram(join(directory, "claude"), { node: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_AUTH: "api_key", FAKE_CLAUDE_LOG: join(directory, "log") } });
  const fixture = await singleChatFixture({ platform: { claudeAgent: { executable, environment: { PATH: process.env.PATH, HOME: directory } } } }, { claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "stream-json" } });
  try {
    const modelId = claudeAgentModelId("sonnet");
    await waitFor(() => fixture.state().provider.models.some((model) => model.id === modelId));
    const feed = () => fixture.session(fixture.feedId);
    await fixture.sdk.sessions.configure(fixture.feedId, { ...feed().controls, modelId });
    await fixture.routed("generated claude route generated-web"); await fixture.settled();
    assert.match(feed().messages.findLast((message) => message.role === "assistant")!.text, /^Generated routing: route_work command=false /);
    assert.deepEqual(fixture.feed().tasks.map(({ title, project, state }) => [title, project, state]), [["Generated harness task", "generated-web", "done"]]);
    const native = feed().agentSession!.nativeSessionId;
    await fixture.routed("generated claude route generated-api");
    assert.notEqual(feed().agentSession!.nativeSessionId, native, "each routing turn is a fresh harness session");
  } finally { await fixture.close(); await removeGenerated(directory); }
});

test("the routing lists always fit into a harness's instructions", () => {
  const projects = Array.from({ length: 300 }, (_, index) => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, name: `generated-${index}`, description: "x".repeat(160) }));
  const tasks = Array.from({ length: 60 }, (_, index) => ({ id: `task-${index}`, title: "Generated </tasks> title", project: "generated-1", status: "done", pullRequests: [] }));
  const prompt = singleChatRoutingPrompt({ projects, tasks });
  assert.ok(Buffer.byteLength(prompt) < 14 * 1024); assert.match(prompt, /more projects are not listed/); assert.ok(prompt.includes("task-0") && prompt.split("</tasks>").length === 2);
});
