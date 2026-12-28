import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  closingIssueReferences, NETWORK_QUERY_TIMEOUT_MS, phoneQueryViolation, phoneScopeViolation, PROTOCOL_VERSION, projectReviewNote, projectReviewRun, queryTimeoutMs, recentReviewRuns, REVIEW_LIMITS,
  type EventInput, type ReviewNote, type ReviewRun,
} from "../packages/protocol/src/index.ts";
import { claudeModelListSchemaMarker, EventStore, pullRequestReviewsSchemaMarker } from "../apps/service/src/store.ts";

const at = "2030-01-01T10:00:00.000Z", target = { kind: "pull-request" as const, repository: "generated-owner/fixture", number: 11, headSha: "a".repeat(40) };
const note: ReviewNote = { id: "generated-note", sessionId: null, projectId: "generated-project", target, path: "generated.ts", side: "new", line: 1, endLine: 1, anchor: { before: [], text: ["generated line"], after: [] },
  body: "Generated note.", author: { kind: "review-agent", runId: "generated-run" }, requirement: null, severity: null, state: "open", sentMessageId: null, githubCommentId: null, createdAt: at, updatedAt: at };
const run: ReviewRun = { id: "generated-run", sessionId: null, projectId: "generated-project", target, status: "failed", modelId: "generated-model", providerId: null, inputDigest: "0".repeat(64),
  inputBytes: { diff: 1, files: 0, workItem: 0, rules: 0, total: 1 }, truncation: { omittedFiles: [], workItemBytes: null, rulesBytes: null, unseenFiles: ["generated.png"] }, result: null, findings: 0, dropped: 0,
  noteIds: [], usage: null, error: "Generated failure.", startedAt: at, finishedAt: at };
const project = { profile_id: "default", project_id: "generated-project" };
async function generatedStore() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-146-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { directory, raw, open: () => new EventStore(path, key, "generated-key-id") };
}

test("protocol 146 adds its marker straight from 144 and 145 without touching history", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    assert.ok(PROTOCOL_VERSION >= 146);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    for (const earlier of [144, 145]) {
      generated.raw(`DELETE FROM retention_metadata WHERE id='${pullRequestReviewsSchemaMarker}'; PRAGMA user_version=${earlier};`);
      store = generated.open();
      const marker = (id: string) => store!.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value;
      assert.deepEqual([store.db.prepare("PRAGMA user_version").get()?.user_version, marker(pullRequestReviewsSchemaMarker), marker(claudeModelListSchemaMarker)], [PROTOCOL_VERSION, "1", "1"], `from ${earlier}`);
      assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      store.close(); store = undefined;
    }
    generated.raw(`DELETE FROM retention_metadata WHERE id='${pullRequestReviewsSchemaMarker}'`);
    assert.throws(() => generated.open(), /Pull request reviews schema marker/);
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});

for (const [name, event, refused] of [
  ["a pull request's note", () => ({ event_type: "review.note_added", ...project, payload: { note } }), true],
  ["a pull request's run", (inputDigest) => ({ event_type: "review.run_finished", ...project, payload: { run: { ...run, inputDigest } } }), true],
  ["a chat's note", () => ({ event_type: "review.note_added", ...project, session_id: "generated-session", payload: { note: { ...note, sessionId: "generated-session", projectId: undefined } } }), false],
] as [string, (inputDigest: string) => EventInput, boolean][]) {
  test(`a store with ${name} ${refused ? "cannot" : "can"} go back to protocol 145`, async () => {
    const generated = await generatedStore();
    let store: EventStore | undefined = generated.open();
    try {
      store.commit([event(store.putBlob("Generated review input."))]); store.close(); store = undefined;
      generated.raw(`DELETE FROM retention_metadata WHERE id='${pullRequestReviewsSchemaMarker}'; PRAGMA user_version=145;`);
      if (refused) assert.throws(() => generated.open(), /pre-146 lineage/); else store = generated.open();
    } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
  });
}

test("a note or run has exactly one owner and keeps it", () => {
  const running = { ...run, status: "running" as const, error: null, finishedAt: null };
  assert.doesNotThrow(() => projectReviewNote(note)); assert.doesNotThrow(() => projectReviewRun(undefined, running)); assert.doesNotThrow(() => projectReviewRun(running, run));
  for (const wrong of [{ projectId: undefined }, { sessionId: "generated-session" }, { target: { kind: "local" as const, base: "a".repeat(40), head: null } }]) {
    assert.throws(() => projectReviewNote({ ...note, ...wrong } as ReviewNote), JSON.stringify(wrong)); assert.throws(() => projectReviewRun(undefined, { ...running, ...wrong } as ReviewRun), JSON.stringify(wrong));
  }
  assert.throws(() => projectReviewRun(running, { ...run, projectId: "generated-other" }));
  const runs = [...Array.from({ length: REVIEW_LIMITS.recentRuns + 5 }, (_value, index) => ({ ...run, id: `pull-${index}` })), { ...run, id: "chat", sessionId: "generated-session", projectId: undefined, startedAt: "2029-01-01T10:00:00.000Z" }];
  const recent = recentReviewRuns(runs);
  assert.equal(recent.length, REVIEW_LIMITS.recentRuns + 1); assert.ok(recent.some((value) => value.id === "chat"), "pull request reviews never push out a chat's");
});

test("closing keywords name the linked issues, outside code and without inventing any", () => {
  const found = (text: string) => closingIssueReferences(text, "generated-owner/fixture").map((value) => `${value.repository}#${value.number}`);
  assert.deepEqual(found("Fixes #7, closes generated-owner/other#8 and Resolved: https://github.com/Generated/Third/issues/9. fixes #7"), ["generated-owner/fixture#7", "generated-owner/other#8", "Generated/Third#9"]);
  assert.deepEqual(found("See #7. prefixes #8. `fixes #9`\n```\ncloses #10\n```\nfixes https://github.com/a/b/pull/3 fix #0"), []);
});

test("a phone may read, start, stop, resolve and send on a pull request with only the listed fields", () => {
  const pull = { projectId: "p", pullRequest: 11 }, start = { type: "review.run.start", ...pull, expectedHeadSha: "a".repeat(40), expectedDigest: "0".repeat(64), confirmCost: true };
  for (const allowed of [start, { ...start, paths: ["generated.ts"] }, { type: "review.note.resolve", ...pull, noteId: "n", resolved: true },
    { type: "review.notes.send", ...pull, sessionId: "s", noteIds: ["n"], delivery: "queue", expectedRevision: 1 }]) assert.equal(phoneScopeViolation(allowed), null, JSON.stringify(allowed));
  for (const refused of [{ ...start, confirmCost: false }, { ...start, modelId: "m" }, { ...start, sessionId: "s" }, { type: "review.note.remove", ...pull, noteId: "n" }, { type: "review.note.resolve", ...pull, noteId: "n", sessionId: "s" }]) {
    assert.ok(phoneScopeViolation(refused), JSON.stringify(refused));
  }
  for (const type of ["review.notes", "review.diff", "review.run.preview"]) { assert.equal(phoneQueryViolation({ type, ...pull }), null); assert.equal(queryTimeoutMs(type), NETWORK_QUERY_TIMEOUT_MS); }
});
