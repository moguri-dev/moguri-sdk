import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { phoneNotificationKind, PROTOCOL_VERSION, reviewAttentionText, type Attention } from "../packages/protocol/src/index.ts";
import { EventStore, pullRequestReviewsSchemaMarker, reviewInboxSchemaMarker } from "../apps/service/src/store.ts";

const entry: Attention = { id: "generated-entry", sessionId: null, projectId: "generated-project", kind: "done", reason: "review-run", source: "state", messageId: "generated-run", acknowledged: false,
  active: true, createdAt: "2030-01-01T10:00:00.000Z", review: { runId: "generated-run", status: "finished", pullRequest: { repository: "generated-owner/fixture", number: 11 }, notes: 2 } };
async function generatedStore() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-147-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { directory, raw, open: () => new EventStore(path, key, "generated-key-id") };
}

test("protocol 147 adds its marker straight from 145 and 146 without touching history", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    assert.ok(PROTOCOL_VERSION >= 147);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    for (const earlier of [145, 146]) {
      generated.raw(`DELETE FROM retention_metadata WHERE id='${reviewInboxSchemaMarker}'; PRAGMA user_version=${earlier};`);
      store = generated.open();
      const marker = (id: string) => store!.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value;
      assert.deepEqual([store.db.prepare("PRAGMA user_version").get()?.user_version, marker(reviewInboxSchemaMarker), marker(pullRequestReviewsSchemaMarker)], [PROTOCOL_VERSION, "1", "1"], `from ${earlier}`);
      assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      store.close(); store = undefined;
    }
    generated.raw(`DELETE FROM retention_metadata WHERE id='${reviewInboxSchemaMarker}'`);
    assert.throws(() => generated.open(), /Review Inbox schema marker/);
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});

test("a store with a review in its Inbox cannot go back to protocol 146", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    store.commit([{ event_type: "attention.raised", profile_id: "default", project_id: "generated-project", payload: { attention: entry } }]); store.close(); store = undefined;
    generated.raw(`DELETE FROM retention_metadata WHERE id='${reviewInboxSchemaMarker}'; PRAGMA user_version=146;`);
    assert.throws(() => generated.open(), /pre-147 lineage/);
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});

test("a review entry says what was reviewed and how it ended, and sends no phone notification", () => {
  const review = entry.review!;
  assert.equal(reviewAttentionText(review), "The review of generated-owner/fixture#11 finished with 2 notes.");
  assert.equal(reviewAttentionText({ ...review, notes: 0, pullRequest: null }), "The review of this chat's change finished without notes.");
  assert.equal(reviewAttentionText({ ...review, status: "failed" }), "The review of generated-owner/fixture#11 failed.");
  assert.equal(reviewAttentionText({ ...review, status: "interrupted" }), "The review of generated-owner/fixture#11 was interrupted before it finished.");
  assert.equal(phoneNotificationKind(entry), null);
});
