import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventStore, lazyGroupSchemaMarker } from "../apps/service/src/store.ts";
import { PROTOCOL_VERSION } from "../packages/sdk/src/index.ts";
import { removeLazyGroupFixtureMarker, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { groupGithubFixture } from "./fixtures/group-github.ts";
import { GENERATED_RETENTION_KEY as key } from "./fixture.ts";

const version = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;
const marker = (db: DatabaseSync) => db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(lazyGroupSchemaMarker)?.value;

test("genuine 135 state gains the lazy group schema without rewriting an event, and an interrupted upgrade changes nothing", async () => {
  const fixture = await groupGithubFixture(["generated-api", "generated-web"], undefined, key);
  try {
    await fixture.chat("Generated earlier group chat");
    const { path } = fixture.service.store, events = fixture.service.controller.events(0);
    fixture.sdk.disconnect(); await fixture.service.close();
    const raw = new DatabaseSync(path);
    removeLazyGroupFixtureMarker(raw, events); raw.exec("PRAGMA user_version=135");
    const original = retainedCiphertextRows(raw);
    raw.exec("CREATE TRIGGER generated_failure BEFORE INSERT ON retention_metadata WHEN NEW.id='lazy_group_schema' BEGIN SELECT RAISE(ABORT,'Generated interruption'); END"); raw.close();
    assert.throws(() => new EventStore(path, key), /Generated interruption/);
    const failed = new DatabaseSync(path);
    assert.deepEqual([version(failed), marker(failed), retainedCiphertextRows(failed)], [135, undefined, original]);
    failed.exec("DROP TRIGGER generated_failure"); failed.close();
    const store = new EventStore(path, key);
    try { assert.deepEqual([version(store.db), marker(store.db), retainedCiphertextRows(store.db)], [PROTOCOL_VERSION, "1", original]); } finally { store.close(); }
  } finally { await fixture.close(); }
});

test("a premature, missing or relabelled lazy group schema is refused and its state preserved", async (t) => {
  for (const variant of ["premature", "missing", "history"] as const) await t.test(variant, async () => {
    const fixture = await groupGithubFixture(["generated-api", "generated-web"], undefined, key);
    try {
      if (variant === "history") await fixture.sdk.sessions.createFolder(fixture.folderId, "Generated lazy chat", undefined, { lazyRepositories: true });
      else await fixture.chat("Generated group chat");
      const { path } = fixture.service.store; fixture.sdk.disconnect(); await fixture.service.close();
      const raw = new DatabaseSync(path);
      if (variant !== "premature") raw.prepare("DELETE FROM retention_metadata WHERE id=?").run(lazyGroupSchemaMarker);
      if (variant !== "missing") raw.exec("PRAGMA user_version=135");
      const original = retainedCiphertextRows(raw); raw.close();
      assert.throws(() => new EventStore(path, key), variant === "history" ? /lazy group chats cannot become/ : /lazy group/i);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await fixture.close(); }
  });
});
