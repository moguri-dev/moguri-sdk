import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GLOBAL_PROFILE_ID, PROTOCOL_VERSION, defaultSettings, type EventInput } from "../packages/protocol/src/index.ts";
import { EventStore, externalSessionsSchemaMarker } from "../apps/service/src/store.ts";

const at = "2030-01-01T10:00:00.000Z";
const lineages: Record<string, EventInput> = {
  "an observed external session": { event_type: "external.session_observed", profile_id: "default", payload: { session: { id: "ext_generated", agent: "claude-code",
    nativeId: "00000000-0000-4000-8000-000000000001", shortId: null, cwd: "/generated/project", name: "Generated", state: "idle", waitingFor: null, background: false,
    source: { listed: true, hooked: false }, projectId: null, startedAt: at, lastSeenAt: at, transcriptPath: null } } },
  "a recorded hook install": { event_type: "external.hooks_recorded", profile_id: "default", payload: { hooks: { installed: true, settingsPath: "/generated/home/.claude/settings.json",
    port: 47_843, tokenDigest: "a".repeat(64), blockDigest: "b".repeat(64), fileDigest: "c".repeat(64), events: ["Stop"], at } } },
  "a phone's answer to an external permission request": { event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID,
    payload: { deviceId: "generated-device", profileId: "default", commandId: "generated-command", commandDigest: "generated-digest", commandType: "external.approval.respond" } },
  "the external sessions setting": { event_type: "settings.updated", profile_id: "default", payload: { settings: { ...defaultSettings(), externalSessions: { enabled: true } }, revision: 1, permissionRevision: 0 } },
};

for (const from of [141, 142]) {
  test(`protocol 143 adds its marker from ${from} without touching history`, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-143-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
    const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
    let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
    try {
      assert.equal(PROTOCOL_VERSION, 143);
      const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
      raw(`DELETE FROM retention_metadata WHERE id='${externalSessionsSchemaMarker}'; PRAGMA user_version=${from};`);
      store = new EventStore(path, key, "generated-key-id");
      assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
      assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(externalSessionsSchemaMarker)?.value, "1");
      assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
      store.close(); store = undefined;
      raw(`DELETE FROM retention_metadata WHERE id='${externalSessionsSchemaMarker}'`);
      assert.throws(() => new EventStore(path, key, "generated-key-id"), /External sessions schema marker/);
      raw(`PRAGMA user_version=${from}`);
      store = new EventStore(path, key, "generated-key-id");
      assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION, "a store without protocol 143 history upgrades again");
    } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

for (const [name, event] of Object.entries(lineages)) {
  test(`a store with ${name} cannot be relabelled older than protocol 143`, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-143-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
    let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
    try {
      store.commit([event]); store.close(); store = undefined;
      const db = new DatabaseSync(path);
      try { db.exec(`DELETE FROM retention_metadata WHERE id='${externalSessionsSchemaMarker}'; PRAGMA user_version=141;`); } finally { db.close(); }
      assert.throws(() => new EventStore(path, key, "generated-key-id"), /pre-143 lineage/);
    } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
  });
}
