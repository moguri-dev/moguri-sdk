import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { envelope } from "../apps/service/src/controller.ts";
import { EventStore, singleChatSchemaMarker } from "../apps/service/src/store.ts";
import { PROTOCOL_VERSION } from "../packages/sdk/src/index.ts";
import { removeSingleChatFixtureMarker, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { GENERATED_RETENTION_KEY as key, setupFixture } from "./fixture.ts";

const version = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;
const marker = (db: DatabaseSync) => db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(singleChatSchemaMarker)?.value;
async function state(singleChat: boolean) {
  const fixture = await setupFixture(), { controller } = fixture.service;
  if (singleChat) {
    const { revision, values } = controller.snapshot().settings;
    await controller.dispatch(envelope({ type: "settings.update", expectedRevision: revision, acknowledgePromptRisk: false, settings: { ...values, experiments: { singleChat: true } } }));
    await controller.dispatch(envelope({ type: "single_chat.open" }));
  } else await controller.dispatch(envelope({ type: "session.create", projectId: null, title: "Generated earlier chat" }));
  const { path } = fixture.service.store, events = controller.events(0);
  await fixture.service.close();
  return { path, events, close: fixture.close };
}

test("genuine 137 state gains the single chat schema without rewriting an event, and an interrupted upgrade changes nothing", async () => {
  const { path, events, close } = await state(false);
  try {
    const raw = new DatabaseSync(path);
    removeSingleChatFixtureMarker(raw, events); raw.exec("PRAGMA user_version=137");
    const original = retainedCiphertextRows(raw);
    raw.exec("CREATE TRIGGER generated_failure BEFORE INSERT ON retention_metadata WHEN NEW.id='single_chat_schema' BEGIN SELECT RAISE(ABORT,'Generated interruption'); END"); raw.close();
    assert.throws(() => new EventStore(path, key), /Generated interruption/);
    const failed = new DatabaseSync(path);
    assert.deepEqual([version(failed), marker(failed), retainedCiphertextRows(failed)], [137, undefined, original]);
    failed.exec("DROP TRIGGER generated_failure"); failed.close();
    const store = new EventStore(path, key);
    try { assert.deepEqual([version(store.db), marker(store.db), retainedCiphertextRows(store.db)], [PROTOCOL_VERSION, "1", original]); } finally { store.close(); }
  } finally { await close(); }
});

test("a premature, missing or relabelled single chat schema is refused and its state preserved", async (t) => {
  for (const variant of ["premature", "missing", "history"] as const) await t.test(variant, async () => {
    const { path, close } = await state(variant === "history");
    try {
      const raw = new DatabaseSync(path);
      if (variant !== "premature") raw.prepare("DELETE FROM retention_metadata WHERE id=?").run(singleChatSchemaMarker);
      if (variant !== "missing") raw.exec("PRAGMA user_version=137");
      const original = retainedCiphertextRows(raw); raw.close();
      assert.throws(() => new EventStore(path, key), variant === "history" ? /actual single chat or experiment setting/ : /single chat/i);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await close(); }
  });
});
