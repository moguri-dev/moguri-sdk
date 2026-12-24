import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventStore, singleEventPayloadSchemaMarker } from "../apps/service/src/store.ts";
import { profileCipherStorage } from "../apps/service/src/operation-telemetry.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { generatedIssueRevisions } from "./fixtures/responsive-history.ts";

const column = (db: DatabaseSync) => db.prepare("SELECT count(*) AS count FROM pragma_table_info('events') WHERE name='payload'").get()?.count;

// Rebuilds the protocol-137 layout: every row also kept its sealed payload in a separate copy column.
function protocol137(path: string): void {
  const raw = new DatabaseSync(path);
  try {
    raw.exec(`BEGIN IMMEDIATE; DROP TRIGGER events_no_update; ALTER TABLE events ADD COLUMN payload TEXT NOT NULL DEFAULT '';
      UPDATE events SET payload=json_extract(data,'$.payload');
      CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
      DELETE FROM retention_metadata WHERE id='${singleEventPayloadSchemaMarker}'; PRAGMA user_version=137; COMMIT;`);
    raw.exec("VACUUM");
  } finally { raw.close(); }
}

test("protocol 138 drops the duplicated payload copy once, keeps every event and ciphertext, and shrinks the store", async () => {
  assert.equal(PROTOCOL_VERSION, 138);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-payload-migration-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  let store = new EventStore(path, key, "generated-key-id");
  try {
    store.commit(generatedIssueRevisions("generated-project", 300, 3));
    const events = store.events(), rows = store.db.prepare("SELECT seq,id,data FROM events ORDER BY seq").all(), storage = profileCipherStorage(store, "2026-01-01T00:00:00.000Z");
    store.close();
    protocol137(path);
    const before = (await stat(path)).size;
    const legacy = new DatabaseSync(path);
    assert.equal(column(legacy), 1);
    assert.throws(() => legacy.exec("UPDATE events SET payload='{}'"), /append-only/);
    legacy.close();

    store = new EventStore(path, key, "generated-key-id");
    assert.equal(column(store.db), 0);
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, 138);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(singleEventPayloadSchemaMarker)?.value, "1");
    assert.deepEqual(store.db.prepare("SELECT seq,id,data FROM events ORDER BY seq").all(), rows, "retained ciphertext and sequences are unchanged");
    assert.deepEqual(store.events(), events);
    assert.deepEqual(profileCipherStorage(store, "2026-01-01T00:00:00.000Z"), storage, "storage accounting reads the single copy with the same totals");
    assert.throws(() => store.db.exec("UPDATE events SET data='{}'"), /append-only/);
    assert.throws(() => store.db.exec("DELETE FROM events"), /append-only/);
    assert.ok((await stat(path)).size < before * 0.75, "the freed copies are returned to the file system");
    store.commit(generatedIssueRevisions("generated-project", 1, 1));
    store.close();

    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.events().length, events.length + 1, "an ordinary restart after the upgrade changes nothing");
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("a protocol-138 store that still has the copy column or lost its marker fails closed without rewriting history", async (t) => {
  for (const change of ["column", "marker"] as const) await t.test(change, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-payload-lineage-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
    try {
      const store = new EventStore(path, key, "generated-key-id");
      store.commit(generatedIssueRevisions("generated-project", 3, 1)); store.close();
      if (change === "column") { protocol137(path); const raw = new DatabaseSync(path); raw.exec(`INSERT INTO retention_metadata(id,value) VALUES ('${singleEventPayloadSchemaMarker}','1'); PRAGMA user_version=138;`); raw.close(); }
      else { const raw = new DatabaseSync(path); raw.exec(`DELETE FROM retention_metadata WHERE id='${singleEventPayloadSchemaMarker}'`); raw.close(); }
      const raw = new DatabaseSync(path), rows = raw.prepare("SELECT * FROM events ORDER BY seq").all(); raw.close();
      assert.throws(() => new EventStore(path, key, "generated-key-id"), change === "column" ? /still has the duplicated events.payload column/ : /single event payload schema marker/);
      const after = new DatabaseSync(path);
      assert.deepEqual(after.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      after.close();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
