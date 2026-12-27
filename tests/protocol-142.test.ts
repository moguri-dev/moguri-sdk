import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  defaultSettings, GLOBAL_PROFILE_ID, PHONE_COMMAND_TYPES, PHONE_QUERY_TYPES, PHONE_REVIEW_COMMAND_TYPES, PHONE_REVIEW_QUERY_TYPES, PROTOCOL_VERSION, phoneQueryViolation, phoneScopeViolation,
  type EventInput, type ReviewNote, type ReviewRun,
} from "../packages/protocol/src/index.ts";
import { EventStore, reviewNotesSchemaMarker } from "../apps/service/src/store.ts";

const target = { kind: "local" as const, base: "a".repeat(40), head: null };
test("a phone's review commands and reads are listed, with only their own fields", () => {
  assert.deepEqual(PHONE_REVIEW_COMMAND_TYPES, ["review.note.add", "review.note.resolve", "review.notes.send", "review.run.start", "review.run.stop"]);
  assert.deepEqual(PHONE_REVIEW_COMMAND_TYPES.filter((type) => !PHONE_COMMAND_TYPES.includes(type)), []);
  assert.deepEqual(PHONE_REVIEW_QUERY_TYPES.filter((type) => !PHONE_QUERY_TYPES.includes(type)), []);
  for (const allowed of [{ type: "review.note.add", sessionId: "s", target, path: "generated.ts", side: "new", line: 1, endLine: 1, body: "Generated." },
    { type: "review.note.resolve", sessionId: "s", noteId: "n", resolved: false }, { type: "review.notes.send", sessionId: "s", noteIds: ["n"], delivery: "steer", expectedRevision: 2 },
    { type: "review.run.start", sessionId: "s", target: "pull-request", expectedDigest: "0".repeat(64), confirmCost: true, paths: ["generated.ts"] }, { type: "review.run.stop", runId: "r" }]) {
    assert.equal(phoneScopeViolation(allowed), null, JSON.stringify(allowed));
  }
  for (const refused of [{ type: "review.note.edit", sessionId: "s", noteId: "n", body: "Generated." }, { type: "review.note.remove", sessionId: "s", noteId: "n" },
    { type: "review.notes.from_pr", sessionId: "s", source: "threads" }, { type: "review.note.post", sessionId: "s", noteId: "n" },
    { type: "review.note.resolve", sessionId: "s", noteId: "n", generated: 1 }, { type: "review.run.start", sessionId: "s", target: "local", expectedDigest: "0".repeat(64) },
    { type: "review.run.start", sessionId: "s", target: "local", expectedDigest: "0".repeat(64), confirmCost: true, modelId: "generated-model" }]) {
    assert.ok(phoneScopeViolation(refused), JSON.stringify(refused));
  }
  for (const type of PHONE_REVIEW_QUERY_TYPES) assert.equal(phoneQueryViolation({ type, sessionId: "s" }), null, type);
});

const note: ReviewNote = { id: "generated-note", sessionId: "generated-session", target, path: "generated.ts", side: "new", line: 1, endLine: 1, anchor: { before: [], text: ["generated line"], after: [] },
  body: "Generated note.", author: { kind: "user" }, requirement: null, severity: null, state: "open", sentMessageId: null, githubCommentId: null,
  createdAt: "2030-01-01T10:00:00.000Z", updatedAt: "2030-01-01T10:00:00.000Z" };
const run: ReviewRun = { id: "generated-run", sessionId: "generated-session", target, status: "failed", modelId: "generated-model", providerId: null, inputDigest: "0".repeat(64),
  inputBytes: { diff: 1, files: 0, workItem: 0, rules: 0, total: 1 }, truncation: { omittedFiles: [], workItemBytes: null, rulesBytes: null }, result: null, findings: 0, dropped: 0, noteIds: [],
  usage: null, error: "Generated failure.", startedAt: "2030-01-01T10:00:00.000Z", finishedAt: "2030-01-01T10:00:01.000Z" };
const session = { profile_id: "default", project_id: null, session_id: "generated-session" };
const lineages: Record<string, EventInput | ((inputDigest: string) => EventInput)> = {
  "a review note": { event_type: "review.note_added", ...session, payload: { note } },
  "a review run's record": (inputDigest) => ({ event_type: "review.run_finished", ...session, payload: { run: { ...run, inputDigest } } }),
  "a review model": { event_type: "settings.updated", profile_id: "default", payload: { settings: { ...defaultSettings(), review: { model: "generated-model" } }, revision: 1, permissionRevision: 0 } },
  "a phone's review command": { event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID,
    payload: { deviceId: "generated-device", profileId: "default", commandId: "generated-command", commandDigest: "generated-digest", commandType: "review.run.start" } },
};

test("protocol 142 adds its marker without touching history", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-142-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
  try {
    assert.equal(PROTOCOL_VERSION, 142);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${reviewNotesSchemaMarker}'; PRAGMA user_version=141;`);
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(reviewNotesSchemaMarker)?.value, "1");
    assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
    store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${reviewNotesSchemaMarker}'`);
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /Review notes schema marker/);
    raw("PRAGMA user_version=141");
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION, "a store without protocol 142 history upgrades again");
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [name, event] of Object.entries(lineages)) {
  test(`a store with ${name} cannot be relabelled older than protocol 142`, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-142-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
    let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
    try {
      store.commit([typeof event === "function" ? event(store.putBlob("Generated review input.")) : event]); store.close(); store = undefined;
      const db = new DatabaseSync(path);
      try { db.exec(`DELETE FROM retention_metadata WHERE id='${reviewNotesSchemaMarker}'; PRAGMA user_version=141;`); } finally { db.close(); }
      assert.throws(() => new EventStore(path, key, "generated-key-id"), /pre-142 lineage/);
    } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
  });
}
