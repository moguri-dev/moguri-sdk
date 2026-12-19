import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventStore, groupWorkSchemaMarker } from "../apps/service/src/store.ts";
import { PROTOCOL_VERSION } from "../packages/sdk/src/index.ts";
import { removeGroupWorkFixtureMarker, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { groupGithubFixture } from "./fixtures/group-github.ts";
import { GENERATED_RETENTION_KEY as key } from "./fixture.ts";

const version = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;
const marker = (db: DatabaseSync) => db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(groupWorkSchemaMarker)?.value;

test("genuine 134 state gains the group work schema without rewriting an event, and an interrupted upgrade changes nothing", async () => {
  const fixture = await groupGithubFixture(["generated-api", "generated-web"], undefined, key);
  try {
    await fixture.chat("Generated earlier group chat");
    const { path } = fixture.service.store, events = fixture.service.controller.events(0);
    fixture.sdk.disconnect(); await fixture.service.close();
    const raw = new DatabaseSync(path);
    removeGroupWorkFixtureMarker(raw, events); raw.exec("PRAGMA user_version=134");
    const original = retainedCiphertextRows(raw);
    raw.exec("CREATE TRIGGER generated_failure BEFORE INSERT ON retention_metadata WHEN NEW.id='group_work_schema' BEGIN SELECT RAISE(ABORT,'Generated interruption'); END"); raw.close();
    assert.throws(() => new EventStore(path, key), /Generated interruption/);
    const failed = new DatabaseSync(path);
    assert.deepEqual([version(failed), marker(failed), retainedCiphertextRows(failed)], [134, undefined, original]);
    failed.exec("DROP TRIGGER generated_failure"); failed.close();
    const store = new EventStore(path, key);
    try { assert.deepEqual([version(store.db), marker(store.db), retainedCiphertextRows(store.db)], [PROTOCOL_VERSION, "1", original]); } finally { store.close(); }
  } finally { await fixture.close(); }
});

test("a premature, missing or relabelled group work schema is refused and its state preserved", async (t) => {
  for (const variant of ["premature", "missing", "history"] as const) await t.test(variant, async () => {
    const fixture = await groupGithubFixture(["generated-api", "generated-web"], undefined, key);
    try {
      const id = await fixture.chat("Generated group chat");
      if (variant === "history") await fixture.sdk.sessions.orchestrate(id, true);
      const { path } = fixture.service.store; fixture.sdk.disconnect(); await fixture.service.close();
      const raw = new DatabaseSync(path);
      if (variant !== "premature") raw.prepare("DELETE FROM retention_metadata WHERE id=?").run(groupWorkSchemaMarker);
      if (variant !== "missing") raw.exec("PRAGMA user_version=134");
      const original = retainedCiphertextRows(raw); raw.close();
      assert.throws(() => new EventStore(path, key), variant === "history" ? /orchestrators or group chat pull requests/ : /group work/i);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await fixture.close(); }
  });
});
