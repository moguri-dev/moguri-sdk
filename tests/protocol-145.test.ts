import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defaultClaudeAgentSettings, defaultSettings, factoryControls, GLOBAL_PROFILE_ID, PROTOCOL_VERSION, type EventInput } from "../packages/protocol/src/index.ts";
import { claudeModelListSchemaMarker, EventStore, harnessAccountsSchemaMarker } from "../apps/service/src/store.ts";

const pinned = "claude-agent.claude-opus-9-1";
const settings = (change: object): EventInput => ({ event_type: "settings.updated", profile_id: "default", payload: { settings: { ...defaultSettings(), ...change }, revision: 1 } } as EventInput);
const lineages: Record<string, EventInput> = {
  "a pinned startup model": settings({ startup: { global: { modelId: pinned }, profile: {} } }),
  "the automatic update setting": settings({ claudeAgent: { ...defaultClaudeAgentSettings(), autoUpdate: true } }),
  "a pinned global default": { event_type: "global.controls_changed", profile_id: GLOBAL_PROFILE_ID, payload: { revision: 1, values: { modelId: pinned } } } as EventInput,
  "a chat on a pinned version": { event_type: "session.configured", profile_id: "default", project_id: null, session_id: "generated-session", payload: { controls: { ...factoryControls(), modelId: pinned } } } as EventInput,
};
async function generatedStore() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-145-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { directory, raw, open: () => new EventStore(path, key, "generated-key-id") };
}

test("protocol 145 adds its marker straight from 143 and 144 without touching history", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    assert.ok(PROTOCOL_VERSION >= 145);
    const version = () => store!.db.prepare("PRAGMA user_version").get()?.user_version;
    const marker = (id: string) => store!.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value;
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    for (const earlier of [143, 144]) {
      generated.raw(`DELETE FROM retention_metadata WHERE id='${claudeModelListSchemaMarker}'; PRAGMA user_version=${earlier};`);
      store = generated.open();
      assert.deepEqual([version(), marker(claudeModelListSchemaMarker), marker(harnessAccountsSchemaMarker)], [PROTOCOL_VERSION, "1", "1"], `from ${earlier}`);
      assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      store.close(); store = undefined;
    }
    generated.raw(`DELETE FROM retention_metadata WHERE id='${claudeModelListSchemaMarker}'`);
    assert.throws(() => generated.open(), /Claude model list schema marker/);
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});

for (const [name, event] of Object.entries(lineages)) {
  test(`a store with ${name} cannot be relabelled older than protocol 145`, async () => {
    const generated = await generatedStore();
    let store: EventStore | undefined = generated.open();
    try {
      store.commit([event]); store.close(); store = undefined;
      generated.raw(`DELETE FROM retention_metadata WHERE id='${claudeModelListSchemaMarker}'; PRAGMA user_version=144;`);
      assert.throws(() => generated.open(), /pre-145 lineage/);
    } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
  });
}
