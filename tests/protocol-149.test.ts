import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { EventStore, terminalForegroundSchemaMarker, externalChatSchemaMarker } from "../apps/service/src/store.ts";

async function generatedStore() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-149-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { directory, raw, open: () => new EventStore(path, key, "generated-key-id") };
}

test("protocol 149 adds its marker straight from 147 and 148 without touching history", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    assert.ok(PROTOCOL_VERSION >= 149);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    for (const earlier of [147, 148]) {
      generated.raw(`DELETE FROM retention_metadata WHERE id='${terminalForegroundSchemaMarker}'; PRAGMA user_version=${earlier};`);
      store = generated.open();
      const marker = (id: string) => store!.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value;
      assert.deepEqual([store.db.prepare("PRAGMA user_version").get()?.user_version, marker(terminalForegroundSchemaMarker), marker(externalChatSchemaMarker)], [PROTOCOL_VERSION, "1", "1"], `from ${earlier}`);
      assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      store.close(); store = undefined;
    }
    generated.raw(`DELETE FROM retention_metadata WHERE id='${terminalForegroundSchemaMarker}'`);
    assert.throws(() => generated.open(), /Console foreground schema marker/);
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});
