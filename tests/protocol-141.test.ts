import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { defaultSettings, GLOBAL_PROFILE_ID, PHONE_CHOICE_COMMAND_TYPES, PHONE_COMMAND_TYPES, PROTOCOL_VERSION, phoneScopeViolation, type EventInput } from "../packages/protocol/src/index.ts";
import { EventStore, resetStarsUltracodeSchemaMarker } from "../apps/service/src/store.ts";

test("a phone may dismiss an interruption, choose continue-at-reset and star a model, with only their own fields", () => {
  assert.deepEqual(PHONE_CHOICE_COMMAND_TYPES.filter((type) => !PHONE_COMMAND_TYPES.includes(type)), []);
  for (const type of ["session.continue", "session.interruption.dismiss", "session.limit.continue_at_reset", "models.favorite.set"] as const) assert.ok(PHONE_COMMAND_TYPES.includes(type), type);
  for (const allowed of [{ type: "session.interruption.dismiss", sessionId: "s" }, { type: "session.limit.continue_at_reset", sessionId: "s", automatic: true },
    { type: "session.limit.continue_at_reset", sessionId: "s", automatic: false }, { type: "models.favorite.set", modelId: "generated-model", favorite: true, expectedRevision: 3 }]) {
    assert.equal(phoneScopeViolation(allowed), null, JSON.stringify(allowed));
  }
  for (const refused of [{ type: "session.interruption.dismiss", sessionId: "s", generated: 1 }, { type: "session.limit.continue_at_reset", sessionId: "s", automatic: true, generated: 1 },
    { type: "models.favorite.set", modelId: "generated-model", favorite: true, expectedRevision: 3, generated: 1 }, { type: "models.source.select", apiModelId: "generated", modelId: "generated-model", expectedRevision: 3 },
    { type: "models.model.set", apiModelId: "generated", enabled: false, expectedRevision: 3 }]) {
    assert.ok(phoneScopeViolation(refused), JSON.stringify(refused));
  }
});

const admitted = (commandType: (typeof PHONE_CHOICE_COMMAND_TYPES)[number]): EventInput => ({ event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID,
  payload: { deviceId: "generated-device", profileId: "default", commandId: "generated-command", commandDigest: "generated-digest", commandType } });
const lineages: Record<string, EventInput> = {
  "a phone's continue-at-reset choice": admitted("session.limit.continue_at_reset"),
  "a phone's starred model": admitted("models.favorite.set"),
  "a starred model": { event_type: "settings.updated", profile_id: "default", payload: { settings: { ...defaultSettings(), favoriteModels: ["generated-model"] }, revision: 1, permissionRevision: 0 } },
  "one disabled offering": { event_type: "settings.updated", profile_id: "default", payload: { settings: { ...defaultSettings(),
    modelPreferences: { disabledProviders: [], disabledModels: [], disabledOfferings: ["generated-model"], sources: [] } }, revision: 1, permissionRevision: 0 } },
  "a chat with Ultracode": { event_type: "session.configured", profile_id: "default", project_id: null, session_id: "generated-session",
    payload: { controls: { env: "Local", modelId: "claude-agent.sonnet", autonomy: "Manual", budget: { kind: "unlimited" }, ultracode: true } } },
  "an Ultracode default": { event_type: "global.controls_changed", profile_id: GLOBAL_PROFILE_ID, payload: { revision: 1, values: { ultracode: true } } },
  "a chat's own continue-at-reset choice": { event_type: "session.interruption_recorded", profile_id: "default", project_id: null, session_id: "generated-session", payload: { actor: "user",
    interruption: { cause: "limit", turnId: "generated-turn", queuedItemIds: [], at: "2030-01-01T10:00:00.000Z",
      limit: { harness: "claude-agent", resetsAt: "2030-01-01T12:00:00.000Z", resumeAt: "2030-01-01T12:01:00.000Z", automatic: false } } } },
};

test("protocol 141 adds its marker without touching history", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-141-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
  try {
    assert.equal(PROTOCOL_VERSION, 141);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${resetStarsUltracodeSchemaMarker}'; PRAGMA user_version=140;`);
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(resetStarsUltracodeSchemaMarker)?.value, "1");
    assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
    store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${resetStarsUltracodeSchemaMarker}'`);
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /Limit reset, starred model and Ultracode schema marker/);
    raw("PRAGMA user_version=140");
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION, "a store without protocol 141 history upgrades again");
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const [name, event] of Object.entries(lineages)) {
  test(`a store with ${name} cannot be relabelled older than protocol 141`, async () => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-141-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
    let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
    try {
      store.commit([event]); store.close(); store = undefined;
      const db = new DatabaseSync(path);
      try { db.exec(`DELETE FROM retention_metadata WHERE id='${resetStarsUltracodeSchemaMarker}'; PRAGMA user_version=140;`); } finally { db.close(); }
      assert.throws(() => new EventStore(path, key, "generated-key-id"), /pre-141 lineage/);
    } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
  });
}
