import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { HANDOFF_NOTE_BYTES, MoguriSdk, executeSlash, handoffNote, handoffPrompt, handoffTarget, type Session, type Snapshot } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const message = (role: "user" | "assistant", text: string) => ({ id: `${role}-${text.slice(0, 8)}`, turnId: "t", role, text, timestamp: "2030-01-01T10:00:00.000Z" });
const chat = (changes: Partial<Session> = {}) => ({ id: "source", title: "Generated chat", messages: [message("user", "Add a generated export"), message("assistant", "The export writes CSV."), message("user", "Also write JSON")], prUrl: null, ...changes }) as unknown as Session;

test("the note holds the goal, the state, open questions and the next steps, and stays small", () => {
  const questions = [{ sessionId: "source", status: "open", question: "Which delimiter?" }, { sessionId: "source", status: "answered", question: "Old one" }, { sessionId: "other", status: "open", question: "Elsewhere" }] as unknown as Snapshot["questions"];
  const note = handoffNote(chat(), questions, { note: "Write the tests", git: { branch: "generated-branch", status: "## generated-branch\n M src/export.ts\n?? src/json.ts" } });
  for (const text of ["## Goal\nAdd a generated export", "## Latest request\nAlso write JSON", "Branch generated-branch. 2 uncommitted changes stay", "M src/export.ts", "The export writes CSV.", "- Which delimiter?", "## Next steps\nWrite the tests"]) assert.ok(note.includes(text), text);
  assert.doesNotMatch(note, /Old one|Elsewhere/);
  assert.match(handoffNote(chat({ taskPlan: { steps: [{ text: "Done step", status: "done" }, { text: "Left step", status: "pending" }] } } as never), []), /## Next steps\n- Left step/);
  assert.match(handoffNote(chat(), [], { kind: "advice" }), /## Question\nIs this the right approach/);
  const long = handoffNote(chat({ messages: [message("user", "è".repeat(9000)), message("assistant", "🙂".repeat(9000)), message("user", "x".repeat(9000))] as never }), [], { note: "n".repeat(9000), git: { branch: "b", status: Array.from({ length: 90 }, (_, index) => ` M ${"p".repeat(120)}${index}`).join("\n") } });
  assert.ok(Buffer.byteLength(long) <= HANDOFF_NOTE_BYTES); assert.ok(long.isWellFormed()); assert.match(long, /\(cut\)/); assert.match(long, /## Next steps/, "a long chat never pushes the next steps out");
  assert.match(handoffPrompt("handoff", "Generated chat", note), /not the earlier conversation/);
  assert.match(handoffPrompt("advice", "Generated chat", note), /read-only/);
});

test("a target is a harness, a model or an enabled custom agent", () => {
  const state = { provider: { models: [{ id: "codex-agent.one", name: "Generated One" }, { id: "codex-agent.two", name: "Generated Two" }, { id: "plain/model", name: "Plain" }] },
    personas: [{ id: "p1", handle: "reviewer", status: "enabled" }, { id: "p2", handle: "off", status: "paused" }], sessions: [] as unknown[] };
  const target = (name: string) => handoffTarget(state as never, name);
  assert.deepEqual(target("codex"), { modelId: "codex-agent.one" });
  state.sessions = [{ controls: { modelId: "codex-agent.two" }, updatedAt: "2030-01-01" }];
  assert.deepEqual(target("Codex-Agent"), { modelId: "codex-agent.two" }, "the model last used with it");
  assert.deepEqual(target("plain/model"), { modelId: "plain/model" });
  assert.deepEqual(target("@Reviewer"), { personaId: "p1" });
  assert.throws(() => target("@off"), /No enabled custom agent/); assert.throws(() => target("claude"), /no model available/); assert.throws(() => target("nobody"), /is no agent/);
});

test("a handoff keeps the folder, controls and budget, gives only the note, and marks the old chat until it works again", { timeout: ciTime(60_000) }, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    const state = () => fixture.service.controller.snapshot(), get = (id: string) => state().sessions.find((value) => value.id === id)!, source = fixture.session().id;
    await sdk.prompts.add(source, "GENERATED_SOURCE_SECRET_CONTEXT please");
    await waitFor(() => get(source).status !== "queued" && !get(source).turnId && get(source).messages.some((value) => value.role === "assistant"));
    await sdk.refresh();
    const controls = { ...get(source).controls, budget: { kind: "limited" as const, tokens: 900_000, basis: "estimate" as const } };
    await sdk.command({ type: "session.configure", sessionId: source, expectedRevision: get(source).revision, controls }); await sdk.refresh();
    const before = fixture.requests.length;
    const { sessionId } = await sdk.handoff.start(source, { modelId: fixture.modelId }, { full: "## Goal\nGenerated note only" });
    await waitFor(() => !get(sessionId).turnId && get(sessionId).messages.some((value) => value.role === "assistant"));
    const target = get(sessionId), sent = JSON.stringify(fixture.requests.slice(before));
    assert.match(sent, /Generated note only/); assert.doesNotMatch(sent, /GENERATED_SOURCE_SECRET_CONTEXT/, "the old conversation stays behind");
    assert.deepEqual([target.projectId, target.workspaceId, target.controls.autonomy, target.controls.env, target.mode], [get(source).projectId, get(source).workspaceId, controls.autonomy, controls.env, get(source).mode]);
    assert.deepEqual(target.handoffFrom, { sessionId: source, kind: "handoff" });
    assert.equal(get(source).handedOff?.targetSessionId, sessionId);
    const budget = await sdk.query({ type: "budget.status", sessionId });
    assert.ok(budget.type === "budget.status" && budget.status.ownerSessionId === source && budget.status.limits.some((limit) => limit.sessionId === source && limit.tokens === 900_000), "spending still counts against the first chat's budget");
    assert.equal(state().coordinationMessages.filter((value) => value.toSessionId === source).length, 0, "the old chat is not called back");
    await sdk.prompts.add(source, "Back to you"); await waitFor(() => !get(source).handedOff);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("nothing is lost silently: a waiting prompt, an archived chat or an unknown model stops the handoff", { timeout: ciTime(60_000) }, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    const source = fixture.session().id, count = () => fixture.service.controller.snapshot().sessions.length, before = count();
    await assert.rejects(() => sdk.handoff.start(source, { modelId: "generated/missing" }, { full: "Note" }), /no longer offered/);
    await assert.rejects(() => sdk.handoff.start(source, { personaId: "generated-missing" }, { full: "Note" }), /not enabled/);
    await assert.rejects(() => executeSlash(sdk, source, `/handoff ${fixture.modelId} --host generated`, "tui"), /No paired host is named "generated"/);
    await assert.rejects(() => executeSlash(sdk, source, "/advisor", "tui"), /Use \/advisor/);
    const waiting = await sdk.prompts.add(source, "Generated waiting prompt", { held: true });
    await assert.rejects(() => sdk.handoff.start(source, { modelId: fixture.modelId }, { full: "Note" }), /still waiting/);
    assert.ok(fixture.session().queue.some((item) => item.id === waiting.id), "the prompt is still there");
    await sdk.refresh(); await sdk.command({ type: "session.archive", sessionId: source, expectedRevision: fixture.session().revision } as never);
    await assert.rejects(() => sdk.handoff.start(source, { modelId: fixture.modelId }, { full: "Note" }), /[Rr]estore/);
    assert.equal(count(), before);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("an advisor is read-only, reports back, and its reply can be sent to the chat that asked", { timeout: ciTime(60_000) }, async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await sdk.refresh();
    const state = () => fixture.service.controller.snapshot(), get = (id: string) => state().sessions.find((value) => value.id === id)!, source = fixture.session().id;
    const result = await executeSlash(sdk, source, `/advisor ${fixture.modelId} Is the generated plan sound?`, "tui");
    assert.equal(result.kind, "session"); const id = (result as { sessionId: string }).sessionId;
    await waitFor(() => !get(id).turnId && get(id).messages.some((value) => value.role === "assistant"));
    assert.equal(get(id).mode, "read-only"); assert.match(get(id).messages.find((value) => value.text.includes("second opinion"))!.text, /Is the generated plan sound\?/);
    assert.equal(get(source).handedOff, undefined, "the work stays in the first chat");
    await waitFor(() => state().coordinationMessages.some((value) => value.toSessionId === source && value.kind === "result"));
    await sdk.refresh(); await sdk.handoff.useAdvice(id);
    await waitFor(() => get(source).messages.some((value) => value.role === "user" && value.text.startsWith("Second opinion from")));
    await assert.rejects(() => sdk.handoff.useAdvice(source), /gives no advice/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("the note names the branch and the uncommitted files of a Git project", { timeout: ciTime(60_000) }, async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    const path = join(fixture.directory, "generated-git"); mkdirSync(path);
    execFileSync("git", ["init", "-q", "-b", "generated-main", path]);
    execFileSync("git", ["-C", path, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "Generated"]);
    const project = await sdk.command({ type: "project.add", path }), created = await sdk.command({ type: "session.create", projectId: project.id!, workspaceMode: "checkout" });
    writeFileSync(join(path, "generated.txt"), "generated"); await sdk.refresh();
    const note = await sdk.handoff.note(created.id!);
    assert.match(note, /Branch generated-main\. 1 uncommitted change stays/); assert.match(note, /generated\.txt/);
  } finally { sdk.disconnect(); await fixture.close(); }
});
