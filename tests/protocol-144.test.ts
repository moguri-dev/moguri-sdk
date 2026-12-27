import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GLOBAL_PROFILE_ID, HARNESS_ACCOUNTS_SCHEMA, PHONE_ACCOUNT_COMMAND_TYPES, PHONE_COMMAND_TYPES, PROTOCOL_VERSION, projectEvents, type EventInput, type StoredEvent } from "../packages/protocol/src/index.ts";
import { EventStore, harnessAccountsSchemaMarker, resetStarsUltracodeSchemaMarker } from "../apps/service/src/store.ts";

const account = { id: "acct-generated", harness: "claude-agent" as const, label: "Work", createdAt: "2030-01-01T10:00:00.000Z" };
const accountsChanged: EventInput = { event_type: "harness.accounts_changed", profile_id: "default",
  payload: { state: { revision: 1, accounts: [account], active: {}, defaultLabels: {} }, change: { kind: "added", harness: "claude-agent", accountId: account.id } } };
const lineages: Record<string, EventInput> = {
  "a harness account": accountsChanged,
  "a phone's limit alternative": { event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID,
    payload: { deviceId: "generated-device", profileId: "default", commandId: "generated-command", commandDigest: "generated-digest", commandType: "session.limit.switch" } },
  "a turn that ran on an account": { event_type: "agent.session_bound", profile_id: "default", project_id: null, session_id: "generated-session", turn_id: "generated-turn",
    payload: { binding: { harness: "claude-agent", nativeSessionId: "generated-native", modelId: "claude-agent.sonnet", transport: "stream-json",
      executable: { path: "/generated/claude", version: "1.0.0" }, authMethod: "claude.ai", root: "/generated/root", resumed: false, accountId: account.id } } },
};
async function generatedStore() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-protocol-144-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  return { directory, path, key, raw, open: () => new EventStore(path, key, "generated-key-id") };
}

test("protocol 144 adds its marker straight from 141 without touching history", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    assert.ok(PROTOCOL_VERSION >= 144);
    assert.equal(harnessAccountsSchemaMarker, HARNESS_ACCOUNTS_SCHEMA);
    assert.ok(PHONE_ACCOUNT_COMMAND_TYPES.every((type) => PHONE_COMMAND_TYPES.includes(type)));
    const version = () => store!.db.prepare("PRAGMA user_version").get()?.user_version;
    const marker = (id: string) => store!.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(id)?.value;
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    // A protocol 141 store: no 144 marker, and none of the markers protocols 142 and 143 add.
    generated.raw(`DELETE FROM retention_metadata WHERE id='${harnessAccountsSchemaMarker}'; PRAGMA user_version=141;`);
    store = generated.open();
    assert.deepEqual([version(), marker(harnessAccountsSchemaMarker), marker(resetStarsUltracodeSchemaMarker)], [PROTOCOL_VERSION, "1", "1"]);
    assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
    store.close(); store = undefined;
    // A store another branch already moved to 142 or 143 takes the same step.
    for (const earlier of [142, 143]) {
      generated.raw(`DELETE FROM retention_metadata WHERE id='${harnessAccountsSchemaMarker}'; PRAGMA user_version=${earlier};`);
      store = generated.open();
      assert.deepEqual([version(), marker(harnessAccountsSchemaMarker)], [PROTOCOL_VERSION, "1"], `from ${earlier}`);
      store.close(); store = undefined;
    }
    generated.raw(`DELETE FROM retention_metadata WHERE id='${harnessAccountsSchemaMarker}'`);
    assert.throws(() => generated.open(), /Harness account schema marker/);
    generated.raw("PRAGMA user_version=141");
    store = generated.open();
    assert.equal(version(), PROTOCOL_VERSION, "a store without protocol 144 history upgrades again");
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});

for (const [name, event] of Object.entries(lineages)) {
  test(`a store with ${name} cannot be relabelled older than protocol 144`, async () => {
    const generated = await generatedStore();
    let store: EventStore | undefined = generated.open();
    try {
      store.commit([event]); store.close(); store = undefined;
      generated.raw(`DELETE FROM retention_metadata WHERE id='${harnessAccountsSchemaMarker}'; PRAGMA user_version=141;`);
      assert.throws(() => generated.open(), /pre-144 lineage/);
    } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
  });
}

test("recorded accounts survive a reopen and stay in their own profile", async () => {
  const generated = await generatedStore();
  let store: EventStore | undefined = generated.open();
  try {
    store.commit([accountsChanged]); store.close();
    store = generated.open();
    const events: StoredEvent[] = store.events(0);
    assert.deepEqual(projectEvents(events, "default").harnessAccountState?.accounts, [account]);
    assert.equal(projectEvents(events, "generated-other").harnessAccountState, undefined, "another profile's projection never holds the account");
  } finally { store?.close(); await rm(generated.directory, { recursive: true, force: true }); }
});
