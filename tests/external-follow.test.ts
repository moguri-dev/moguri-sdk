import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { phoneNotices } from "../apps/service/src/phone-notifications.ts";
import { EventStore, protocol152SchemaMarker } from "../apps/service/src/store.ts";
import { PROTOCOL_VERSION, defaultSettings, externalAnswerProblem, externalApprovalStatusLabel, externalFollowed, hasExternalFollowHistory, readExternalQuestions,
  type ExternalSessionCommand, type Snapshot } from "../packages/protocol/src/index.ts";
import { externalSummary, parseExternalAnswers } from "../packages/sdk/src/index.ts";
import { NATIVE, externalFixture, listed } from "./fixtures/external-sessions.ts";

type Fixture = Awaited<ReturnType<typeof externalFixture>>;
const INPUT = { questions: [
  { question: "Which generated store?", header: "Store", multiSelect: false, options: [{ label: "SQLite", description: "One file" }, { label: "Postgres", description: "A server", preview: "generated-preview-body" }] },
  { question: "Which generated checks?", header: "Checks", multiSelect: true, options: [{ label: "Lint", description: "" }, { label: "Types" }, { label: "Tests" }] },
], metadata: { source: "generated" } };
const QUESTION = { session_id: NATIVE.terminal, cwd: "/generated/work/app", tool_name: "AskUserQuestion", tool_input: INPUT };
const waiting = (fixture: Fixture) => fixture.until(() => fixture.external().approvals.find((approval) => approval.status === "waiting"));
const run = (fixture: Fixture, command: ExternalSessionCommand) => fixture.runtime.execute(command, fixture.finish);
const shown = (fixture: Fixture) => ({ ...fixture.snapshot(), settings: { values: { ...fixture.snapshot().settings.values, notifications: { ...defaultSettings().notifications, previewContent: true } } } }) as unknown as Snapshot;

test("an external question is answered with options and own words, in the shape Claude Code documents", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), call = fixture.hook(port, "PermissionRequest", QUESTION), approval = await waiting(fixture);
    assert.deepEqual(approval.questions?.map(({ question, header, multiSelect, options }) => [question, header, multiSelect, options.map((option) => option.label)]),
      [["Which generated store?", "Store", false, ["SQLite", "Postgres"]], ["Which generated checks?", "Checks", true, ["Lint", "Types", "Tests"]]]);
    assert.equal(fixture.external().sessions[0]?.waitingFor, "your answer");
    await assert.rejects(run(fixture, { type: "external.approval.respond", requestId: approval.id, allow: true }), /Choose an answer; nothing was sent/);
    for (const [answers, reason] of [[[{ choices: [0] }], /one answer for each question/], [[{ choices: [0, 1] }, { choices: [] }], /takes one answer/], [[{ choices: [2] }, { choices: [] }], /offered options/],
      [[{ choices: [] }, { choices: [] }], /at least one question/], [[{ choices: [], text: "  " }, { choices: [0] }], /Write your own answer/]] as const) {
      await assert.rejects(run(fixture, { type: "external.question.answer", requestId: approval.id, answers: answers.map((answer) => ({ ...answer, choices: [...answer.choices] })) }), reason);
    }
    await run(fixture, { type: "external.question.answer", requestId: approval.id, answers: [{ choices: [1] }, { choices: [2, 0], text: " and a smoke run " }] });
    assert.deepEqual(JSON.parse((await call).body), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow",
      updatedInput: { ...INPUT, answers: { "Which generated store?": "Postgres", "Which generated checks?": "Lint, Tests, and a smoke run" } } } } });
    assert.equal(externalApprovalStatusLabel(fixture.external().approvals[0]!), "Answered");
    assert.ok(!JSON.stringify(fixture.events).includes("generated-preview-body"), "only what is shown is recorded");
    await assert.rejects(run(fixture, { type: "external.question.answer", requestId: approval.id, answers: [{ choices: [0] }, { choices: [0] }] }), /already answered/);

    const skipped = fixture.hook(port, "PermissionRequest", QUESTION), second = await waiting(fixture);
    await run(fixture, { type: "external.question.answer", requestId: second.id, answers: [{ choices: [] }, { choices: [1] }] });
    assert.deepEqual(JSON.parse((await skipped).body).hookSpecificOutput.decision.updatedInput.answers, { "Which generated checks?": "Types" });

    const declined = fixture.hook(port, "PermissionRequest", QUESTION), third = await waiting(fixture);
    await run(fixture, { type: "external.approval.respond", requestId: third.id, allow: false });
    assert.match(JSON.parse((await declined).body).hookSpecificOutput.decision.message, /declined to answer/);
    assert.deepEqual(await fixture.hook(port, "PermissionRequest", { ...QUESTION, tool_input: { questions: [{ question: "" }] } }), { status: 200, body: "" }, "a question Moguri can't show stays in the terminal");
    const permission = fixture.hook(port, "PermissionRequest", { ...QUESTION, tool_name: "Bash", tool_input: { command: "generated" } }), fourth = await waiting(fixture);
    await assert.rejects(run(fixture, { type: "external.question.answer", requestId: fourth.id, answers: [{ choices: [0] }] }), /asks for permission/);
    await run(fixture, { type: "external.approval.respond", requestId: fourth.id, allow: true }); await permission;
  } finally { await fixture.close(); }
});

test("questions are bounded, masked and answered from typed text", () => {
  assert.equal(readExternalQuestions({ questions: [] }), null); assert.equal(readExternalQuestions("generated"), null);
  assert.equal(readExternalQuestions({ questions: [INPUT.questions[0], INPUT.questions[0]] }), null, "two equal questions share one answer key");
  assert.equal(readExternalQuestions({ questions: [{ question: "q".repeat(4001) }] }), null);
  const questions = readExternalQuestions(INPUT, (text) => text.replace("generated", "masked"))!;
  assert.equal(questions[0]!.question, "Which masked store?");
  assert.deepEqual(parseExternalAnswers(questions, "2; 1, 3"), [{ choices: [1] }, { choices: [0, 2] }]);
  assert.deepEqual(parseExternalAnswers(questions, "; neither"), [{ choices: [] }, { choices: [], text: "neither" }]);
  assert.deepEqual(parseExternalAnswers(questions.slice(0, 1), "9; or both"), [{ choices: [], text: "9; or both" }]);
  assert.equal(externalAnswerProblem(questions, [{ choices: [0] }, { choices: [] }]), null);
});

test("phones hear about followed sessions only: one, or all of an agent", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    await fixture.list([listed()]); await fixture.runtime.poll();
    const session = () => fixture.external().sessions[0]!, since = (seq: number) => phoneNotices(shown(fixture), fixture.events.slice(seq));
    const settle = async (status: string) => { const seq = fixture.events.length; await fixture.list([listed({ status })]); await fixture.runtime.poll(); return since(seq); };
    assert.deepEqual(await settle("idle"), [], "off by default"); await settle("busy");
    await run(fixture, { type: "external.follow", id: session().id, follow: true }); assert.equal(session().follow, true);
    const count = fixture.events.length; await run(fixture, { type: "external.follow", id: session().id, follow: true }); assert.equal(fixture.events.length, count, "the same choice again records nothing");
    assert.deepEqual((await settle("idle")).map(({ notification }) => [notification?.id, notification?.kind, notification?.externalSessionId, notification?.title]), [[`external-state:${session().id}`, "finished", session().id, "Generated terminal session"]]);
    assert.equal(session().follow, true, "a new listing keeps the choice");
    assert.deepEqual((await settle("busy")).map(({ dismiss }) => dismiss), [[`external-state:${session().id}`]]);
    assert.equal((await settle("waiting"))[0]?.notification?.kind, "needs-input");
    await settle("busy"); await fixture.configure({ followAgents: ["claude-code"] });
    const seq = fixture.events.length; await run(fixture, { type: "external.follow", id: session().id, follow: false });
    assert.deepEqual(since(seq).map(({ dismiss }) => dismiss), [[`external-state:${session().id}`]]); assert.deepEqual(await settle("idle"), [], "the choice for one session wins over the setting");
    assert.deepEqual([externalFollowed({ agent: "claude-code" }, { externalSessions: { enabled: true, followAgents: ["claude-code"] } }), externalFollowed({ agent: "claude-code" }, {})], [true, false]);
  } finally { await fixture.close(); }
});

test("a followed session's request waits for the phone with nobody connected, and the end of its turn shows the reply", async () => {
  const fixture = await externalFixture({ clients: () => 0, phones: () => true });
  try {
    fixture.runtime.start();
    const port = await fixture.installed();
    assert.deepEqual(await fixture.hook(port, "PermissionRequest", QUESTION), { status: 200, body: "" }, "not followed: Claude Code asks in its terminal at once");
    const id = fixture.external().sessions[0]!.id; await run(fixture, { type: "external.follow", id, follow: true });
    const seq = fixture.events.length, call = fixture.hook(port, "PermissionRequest", QUESTION), approval = await waiting(fixture);
    assert.equal(Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt), 120_000);
    assert.deepEqual(phoneNotices(shown(fixture), fixture.events.slice(seq)).flatMap(({ notification }) => notification ? [[notification.kind, notification.body]] : []), [["needs-input", "Which generated store? Which generated checks?"]]);
    assert.match(externalSummary(fixture.external(), true), /asks in [\s\S]*1\. Which generated store\?\n\s+1\) SQLite: One file[\s\S]*\/external answer/);
    await run(fixture, { type: "external.question.answer", requestId: approval.id, answers: [{ choices: [0] }, { choices: [] }] }); await call;
    await fixture.hook(port, "PostToolUse", { ...QUESTION, tool_response: {} });
    const before = fixture.events.length; await fixture.hook(port, "Stop", { session_id: NATIVE.terminal, cwd: "/generated/work/app", last_assistant_message: "The generated store is ready." });
    assert.deepEqual(phoneNotices(shown(fixture), fixture.events.slice(before)).map(({ notification }) => [notification?.kind, notification?.body]), [["finished", "The generated store is ready."]]);
  } finally { await fixture.close(); }
});

test("protocol 152 adds its marker from 151 and refuses an older label on what only it knows", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-152-"))), path = join(directory, "state.sqlite"), key = randomBytes(32), open = () => new EventStore(path, key, "generated-key-id");
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  let store: EventStore | undefined = open();
  try {
    assert.ok(PROTOCOL_VERSION >= 152); store.close();
    raw(`DELETE FROM retention_metadata WHERE id='${protocol152SchemaMarker}'; PRAGMA user_version=151;`); store = open();
    assert.deepEqual([store.db.prepare("PRAGMA user_version").get()?.user_version, store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(protocol152SchemaMarker)?.value], [PROTOCOL_VERSION, "1"]);
    store.commit([{ event_type: "external.session_followed", profile_id: "default", payload: { externalSessionId: "ext_generated", follow: true, at: "2030-01-01T10:00:00.000Z" } }]); store.close(); store = undefined;
    raw("PRAGMA user_version=151;"); assert.throws(open, /pre-152 lineage/);
    raw(`PRAGMA user_version=152; DELETE FROM retention_metadata WHERE id='${protocol152SchemaMarker}'`); assert.throws(open, /Protocol 152 schema marker/);
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
  assert.ok(hasExternalFollowHistory({ event_type: "settings.updated", payload: { settings: { externalSessions: { enabled: true, followAgents: [] } } } }));
  assert.ok(!hasExternalFollowHistory({ event_type: "settings.updated", payload: { settings: { externalSessions: { enabled: true } } } }));
});
