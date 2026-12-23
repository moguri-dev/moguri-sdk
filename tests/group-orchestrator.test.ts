import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { namesProject } from "../apps/service/src/project-naming.ts";
import { envelope } from "../apps/service/src/controller.ts";
import { fixtureProvider, reviewNativeTools, setupFixture, waitFor } from "./fixture.ts";
import { groupGithubFixture } from "./fixtures/group-github.ts";
import { ciTime } from "./fixtures/time-scale.ts";

/** "CALL tool {json}" makes the generated model call that tool once and repeat its result; "HOLD" keeps the turn running until a steer arrives. */
function scripted(request: Record<string, unknown>) {
  const messages = request.messages as { role: string; content: unknown }[], latest = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
  const text = latest.map(({ content }) => typeof content === "string" ? content : JSON.stringify(content)).join("\n");
  if (latest.some((message) => message.role === "tool")) return { text: `Generated tool result: ${text}` };
  const call = /CALL (\w+) (\{.*\})/.exec(text);
  if (call) return { tool: { name: call[1]!, args: JSON.parse(call[2]!) as Record<string, unknown> } };
  if (/HOLD/.test(text)) return { tool: { name: "run_command", args: { command: `sleep ${ciTime(3)}`, timeoutMs: ciTime(10_000) } } };
  return { text: "Generated reply." };
}
type Service = Awaited<ReturnType<typeof setupFixture>>["service"];
async function sendTo({ controller }: Service, sessionId: string, text: string) {
  const draft = () => controller.snapshot().sessions.find((value) => value.id === sessionId)!.draft.revision;
  await controller.dispatch(envelope({ type: "draft.save", sessionId, expectedRevision: draft(), text, attachments: [] }));
  await controller.dispatch(envelope({ type: "message.send", sessionId, expectedRevision: draft(), delivery: "queue" }));
}
async function orchestratorFixture() {
  const fixture = await setupFixture({ respond: scripted }), sdk = await new MoguriSdk(fixture.service.connection).ready(), state = () => fixture.service.controller.snapshot();
  const project = async (name: string) => {
    const path = join(fixture.directory, name); await mkdir(path); await writeFile(join(path, "member.txt"), "Generated member.\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", path, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "Generated base");
    return (await sdk.projects.add(path)).id!;
  };
  const api = await project("generated-api"), web = await project("generated-web"), apart = await project("generated-apart");
  const revision = (id: string) => state().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
  const folderId = (await sdk.projects.group("Generated product", [api, web].map((projectId) => ({ projectId, revision: revision(projectId) })))).id!;
  await reviewNativeTools(sdk, ["run_command"]);
  const session = (id: string) => state().sessions.find((value) => value.id === id)!, controls = { modelId: fixture.modelId, autonomy: "Autopilot" as const };
  const send = (id: string, text: string) => sendTo(fixture.service, id, text);
  const settled = async (id: string) => await waitFor(() => !session(id).turnId && !session(id).queue.length && ["completed", "partial", "failed", "stopped"].includes(session(id).status) ? session(id) : null);
  return { ...fixture, sdk, state, api, web, apart, folderId, session, send, settled, controls, revision,
    lead: (await sdk.sessions.createFolder(folderId, "Generated lead", controls)).id!,
    worker: (await sdk.sessions.create(api, "Generated worker", controls)).id!,
    close: async () => { sdk.disconnect(); await fixture.close(); } };
}
const lastReply = (session: { messages: { role: string; text: string }[] }) => session.messages.findLast((message) => message.role === "assistant")?.text ?? "";

test("a prompt names a project only when it clearly means that project", () => {
  for (const [text, name] of [["Update generated-web as well", "generated-web"], ["change Generated-Web, then test", "generated-web"], ["the docs repo needs this too", "docs"], ["in project Docs", "docs"],
    ["Look at `docs`", "docs"], ["open generated/docs", "docs"], ["ask @docs", "docs"], ["fix app2", "app2"]] as const) assert.equal(namesProject(text, name), true, text);
  for (const [text, name] of [["Update generated-website", "generated-web"], ["write the docs for this", "docs"], ["a web of calls", "web"], ["open src/docs/readme.md", "docs"], ["my-generated-web-fork", "generated-web"],
    ["anything", ""], ["a.b", "a+b"]] as const) assert.equal(namesProject(text, name), false, `${text} / ${name}`);
});

test("a group has one orchestrator, the user turns it on and off, and it needs a writable Local chat in a group", { timeout: ciTime(60_000) }, async () => {
  const fixture = await orchestratorFixture();
  try {
    const { sdk, lead, worker, session, folderId } = fixture;
    await sdk.sessions.orchestrate(lead, true);
    assert.equal(session(lead).orchestrator?.projectFolderId, folderId);
    await assert.rejects(() => sdk.sessions.orchestrate(worker, true), { code: "orchestrator_exists" });
    await assert.rejects(() => sdk.sessions.orchestrate(lead, false, session(lead).revision - 1), { code: "revision_conflict" });
    await sdk.sessions.orchestrate(lead, false); assert.equal(session(lead).orchestrator ?? null, null);
    await sdk.sessions.orchestrate(worker, true);
    const outside = (await sdk.sessions.create(fixture.apart, "Generated outside", fixture.controls)).id!;
    await assert.rejects(() => sdk.sessions.orchestrate(outside, true), { code: "orchestrator_group" });
  } finally { await fixture.close(); }
});

test("an orchestrator reads its group's chats and sends them work, and nothing beyond that", { timeout: ciTime(90_000) }, async () => {
  const fixture = await orchestratorFixture();
  try {
    const { sdk, lead, worker, session, send, settled } = fixture, outside = (await sdk.sessions.create(fixture.apart, "Generated outside", fixture.controls)).id!;
    const call = async (name: string, args: Record<string, unknown>) => { await send(lead, `CALL ${name} ${JSON.stringify(args)}`); return lastReply(await settled(lead)); };
    assert.doesNotMatch(await call("session_context", { action: "list" }), /Generated worker/, "an ordinary group chat sees no other chat");
    await sdk.sessions.orchestrate(lead, true);
    const listed = await call("session_context", { action: "list" });
    assert.match(listed, /Generated worker/); assert.doesNotMatch(listed, /Generated outside/);
    assert.ok(fixture.requests.some((request) => JSON.stringify(request).includes("The user made this chat the orchestrator of the project group")));

    await call("session_control", { action: "dispatch", targetSessionId: worker, text: "Generated queued task." });
    const done = await settled(worker);
    assert.ok(done.messages.some((message) => message.text.startsWith("Delegated by") && message.text.endsWith("Generated queued task.")));
    assert.match(await call("session_context", { action: "transcript", targetSessionId: worker }), /Generated queued task/);
    const task = fixture.state().coordinationMessages.find((message) => message.toSessionId === worker && message.text === "Generated queued task.")!;
    assert.deepEqual([task.fromSessionId, task.kind, task.origin.actor], [lead, "task", "model"]);

    await send(worker, "HOLD"); await waitFor(() => session(worker).turnId);
    const turnId = session(worker).turnId; await waitFor(() => fixture.service.controller.events(0).some((event) => event.event_type === "process.started" && event.turn_id === turnId));
    await call("session_control", { action: "dispatch", targetSessionId: worker, text: "Generated steered task.", delivery: "steer" });
    const steered = await settled(worker);
    const started = fixture.service.controller.events(0).filter((event) => event.event_type === "turn.started" && event.session_id === worker).at(-1)!;
    assert.equal(started.turn_id, turnId, "the steer joins the running turn instead of starting another");
    assert.ok(steered.messages.some((message) => message.turnId === turnId && message.text.startsWith("Delegated by") && message.text.endsWith("Generated steered task.")));
    assert.ok(fixture.requests.some((request) => /sleep \d+[\s\S]*delegated-session-task[\s\S]*Generated steered task/.test(JSON.stringify(request.messages))), "the model got it in the same turn");

    for (const args of [{ action: "stop", targetSessionId: worker, expectedTurnId: null }, { action: "hold", targetSessionId: worker }, { action: "dispatch", targetSessionId: outside, text: "Generated task." }]) {
      const count = session(worker).messages.length + session(outside).messages.length;
      await call("session_control", args);
      assert.equal(session(worker).messages.length + session(outside).messages.length, count, args.action);
      assert.deepEqual([session(worker).status, session(outside).queue.length], ["completed", 0]);
    }
    // Moving the project out of the group ends what the orchestrator may do with its chats.
    const { configuration } = await sdk.projects.configuration(fixture.api);
    await sdk.projects.organize(fixture.api, { folderId: null, color: configuration.color, order: 0 }, configuration.revision);
    const messages = session(worker).messages.length;
    await call("session_control", { action: "dispatch", targetSessionId: worker, text: "Generated late task." });
    assert.equal(session(worker).messages.length, messages);
  } finally { await fixture.close(); }
});

test("a session in another project starts without a question only when the user's prompt names that project", { timeout: ciTime(90_000) }, async () => {
  const fixture = await orchestratorFixture();
  try {
    const { sdk, worker, session, send, settled } = fixture, children = () => fixture.state().sessions.filter((value) => value.createdParentSessionId === worker).length;
    const byId = `CALL start_project_session ${JSON.stringify({ project: fixture.apart, prompt: "Generated first task." })}`;
    await send(worker, byId);
    const pending = await waitFor(() => session(worker).pendingApproval);
    assert.equal(pending.call.name, "start_project_session"); assert.equal(children(), 0);
    await sdk.approvals.respond(worker, pending.id, false); await settled(worker); assert.equal(children(), 0);
    await send(worker, `Also change generated-apart. ${byId}`);
    await waitFor(() => session(worker).pendingApproval || children() === 1); assert.equal(session(worker).pendingApproval, null);
    await settled(worker); assert.equal(children(), 1);
  } finally { await fixture.close(); }
});

test("the native agent opens the group's pull requests with one tool call, under its approval rules", { timeout: ciTime(90_000) }, async () => {
  const provider = await fixtureProvider({ respond: scripted });
  const fixture = await groupGithubFixture(["generated-api", "generated-web"], provider.provider);
  try {
    const id = await fixture.chat("Generated agent change", { modelId: provider.modelId });
    await reviewNativeTools(fixture.sdk, ["open_pull_requests"]);
    await fixture.commit(id, "generated-api", "api.txt"); await fixture.commit(id, "generated-web", "web.txt");
    await sendTo(fixture.service, id, `CALL open_pull_requests ${JSON.stringify({ title: "Generated change", body: "Generated body." })}`);
    const pending = await waitFor(() => fixture.session(id).pendingApproval);
    assert.equal(pending.call.name, "open_pull_requests"); assert.deepEqual(fixture.writes, []);
    await fixture.sdk.approvals.respond(id, pending.id, true);
    const done = await waitFor(() => !fixture.session(id).turnId && fixture.session(id).status !== "idle" ? fixture.session(id) : null, 60_000);
    assert.equal(done.status, "completed", done.lastError ?? ""); assert.match(lastReply(done), /opened/);
    assert.deepEqual([...fixture.pulls.values()].map((pulls) => pulls.map((pull) => pull.draft)), [[true], [true]]);
  } finally { await fixture.close(); await provider.close(); }
});
