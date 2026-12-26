import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GLOBAL_PROFILE_ID, PHONE_COMMAND_TYPES, PROTOCOL_VERSION, phoneScopeViolation, type Snapshot } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { EventStore, phoneSessionLifecycleSchemaMarker } from "../apps/service/src/store.ts";
import { globalEvents, setupFixture } from "./fixture.ts";
import { call, command, enable, errorCode, pair } from "./fixtures/phone.ts";

test("a phone may archive, restore, delete and continue a session, with only the fields the computer's own dialogs send", () => {
  for (const type of ["session.archive", "session.restore", "session.delete", "session.continue"] as const) assert.ok(PHONE_COMMAND_TYPES.includes(type), type);
  const children = { action: "archive", expected: [] };
  for (const allowed of [{ type: "session.archive", sessionId: "s" }, { type: "session.archive", sessionId: "s", expectedRevision: 3, children, confirmRunning: true },
    { type: "session.restore", sessionId: "s" }, { type: "session.continue", sessionId: "s" },
    { type: "session.delete", sessionId: "s", expectedRevision: 3, confirm: true }, { type: "session.delete", sessionId: "s", expectedRevision: 3, confirm: true, children, confirmRunning: true }]) {
    assert.equal(phoneScopeViolation(allowed), null, JSON.stringify(allowed));
  }
  for (const refused of [{ type: "session.delete", sessionId: "s", expectedRevision: 3 }, { type: "session.delete", sessionId: "s", expectedRevision: 3, confirm: false },
    { type: "session.delete", sessionId: "s", expectedRevision: 3, confirm: true, skipCleanup: true }, { type: "session.archive", sessionId: "s", generated: 1 },
    { type: "session.restore", sessionId: "s", generated: 1 }, { type: "session.continue", sessionId: "s", generated: 1 }, { type: "session.resume", sessionId: "s" }]) {
    assert.ok(phoneScopeViolation(refused), JSON.stringify(refused));
  }
});

test("a paired phone archives, restores and deletes its own chat through the gateway, and cannot skip the project's cleanup", async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    const origin = await enable(sdk), device = await pair(sdk, origin);
    const created = await command(origin, device.token, { type: "session.create", projectId: fixture.session().projectId });
    const { id } = await created.json() as { id: string };
    const chat = () => fixture.service.controller.snapshot().sessions.find((session) => session.id === id);
    assert.equal((await command(origin, device.token, { type: "session.archive", sessionId: id, expectedRevision: chat()!.revision })).status, 200);
    assert.equal(chat()!.status, "archived");
    const snapshot = await (await call(origin, "/phone/v1/snapshot", { token: device.token })).json() as Snapshot;
    assert.equal(snapshot.sessions.find((session) => session.id === id)?.status, "archived", "an archived chat stays readable, so the phone can restore it");
    assert.equal((await command(origin, device.token, { type: "session.restore", sessionId: id })).status, 200);
    assert.notEqual(chat()!.status, "archived");
    const skipped = await command(origin, device.token, { type: "session.delete", sessionId: id, expectedRevision: chat()!.revision, confirm: true, skipCleanup: true });
    assert.deepEqual([skipped.status, await errorCode(skipped)], [403, "phone_scope"]);
    const unconfirmed = await command(origin, device.token, { type: "session.delete", sessionId: id, expectedRevision: chat()!.revision });
    assert.deepEqual([unconfirmed.status, await errorCode(unconfirmed)], [403, "phone_scope"]);
    assert.ok(chat(), "a refused delete removes nothing");
    assert.equal((await command(origin, device.token, { type: "session.delete", sessionId: id, expectedRevision: chat()!.revision, confirm: true })).status, 200);
    assert.equal(chat(), undefined);
    assert.ok(fixture.session(), "the other session is untouched");
    const admitted = globalEvents(fixture.service.store).flatMap((event) => event.event_type === "application.phone_command_admitted" ? [event.payload.commandType] : []);
    assert.deepEqual(admitted, ["session.create", "session.archive", "session.restore", "session.delete"], "each change records the device that asked for it");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("protocol 140 adds its marker without touching history, and a store with phone lifecycle commands cannot be relabelled older", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-phone-lifecycle-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
  try {
    assert.ok(PROTOCOL_VERSION >= 140);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${phoneSessionLifecycleSchemaMarker}'; PRAGMA user_version=139;`);
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(phoneSessionLifecycleSchemaMarker)?.value, "1");
    assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
    store.commit([{ event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID,
      payload: { deviceId: "generated-device", profileId: "default", commandId: "generated-command", commandType: "session.delete", commandDigest: "generated-digest" } }]); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${phoneSessionLifecycleSchemaMarker}'`);
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /Phone session lifecycle schema marker/);
    raw("PRAGMA user_version=139");
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /pre-140 lineage/);
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});
