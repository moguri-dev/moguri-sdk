import assert from "node:assert/strict";
import test from "node:test";
import { GLOBAL_PROFILE_ID, type EventInput } from "../packages/protocol/src/index.ts";
import { EventStore } from "../apps/service/src/store.ts";
import { profileFixture } from "./fixtures/profiles.ts";

const admissions = (count: number): EventInput[] => Array.from({ length: count }, (_, index) => ({
  event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID, payload: {
    deviceId: "generated-device", profileId: "default", commandId: `generated-command-${index}`, commandType: "message.send", commandDigest: "a".repeat(64) },
}));
const budget = (revision: number, tokens: number): EventInput => ({ event_type: "global.budget_changed", profile_id: GLOBAL_PROFILE_ID,
  payload: { revision, limit: { basis: "estimate", tokens } } });

test("profile snapshots and commits never decrypt the retained global history again", async (t) => {
  const f = await profileFixture(), peer = f.service.store.view(GLOBAL_PROFILE_ID);
  try {
    peer.commit(admissions(300));
    const control = await f.service.profiles.control("default");
    const decoded: EventInput["event_type"][] = [], original = EventStore.prototype.events, typed = EventStore.prototype.eventsOfTypes;
    t.mock.method(EventStore.prototype, "events", function (this: EventStore, ...args: Parameters<EventStore["events"]>) {
      const result = original.apply(this, args); if (this.profileId === GLOBAL_PROFILE_ID) decoded.push(...result.map((event) => event.event_type)); return result;
    });
    t.mock.method(EventStore.prototype, "eventsOfTypes", function (this: EventStore, ...args: Parameters<EventStore["eventsOfTypes"]>) {
      const result = typed.apply(this, args); if (this.profileId === GLOBAL_PROFILE_ID) decoded.push(...result.map((event) => event.event_type)); return result;
    });
    f.service.profiles.catalog(); decoded.length = 0;
    for (let index = 0; index < 50; index++) { control.snapshot(); f.service.profiles.hooks.globalBudget(); }
    assert.equal(decoded.length, 0, "an unchanged store is answered from the catalog already read");
    await f.service.profiles.snapshot("default");
    await f.sdk.sessions.create(null, "Generated catalog chat");
    assert.ok(!decoded.includes("application.phone_command_admitted"), "phone and update records are not part of the catalog");
  } finally { t.mock.restoreAll(); peer.close(); await f.close(); }
});

test("the profile catalog follows every writer, ignores rolled-back changes and cannot be edited by a reader", async () => {
  const f = await profileFixture(), peer = f.service.store.view(GLOBAL_PROFILE_ID);
  try {
    const limit = () => f.service.profiles.catalog().globalBudget.limit?.tokens ?? null;
    assert.equal(limit(), null);
    peer.commit([budget(1, 100)]);
    assert.equal(limit(), 100, "another connection's commit is visible at once");
    assert.throws(() => peer.commit([budget(2, 200)], undefined, undefined, () => { assert.equal(limit(), 100); throw new Error("Generated rollback."); }), /Generated rollback/);
    assert.equal(limit(), 100);
    peer.commit([budget(2, 300)]);
    assert.equal(limit(), 300, "a reused sequence number does not return the aborted value");
    const edited = f.service.profiles.catalog(); edited.globalBudget.limit = null; edited.profiles.length = 0;
    assert.equal(limit(), 300); assert.equal(f.service.profiles.catalog().profiles.length, 1);
    const created = await f.create("Generated catalog peer");
    assert.ok(f.service.profiles.catalog().profiles.some((profile) => profile.id === created.profile.id && profile.status === "ready"));
    const state = await f.service.profiles.snapshot("default");
    assert.equal(state.profileCatalogRevision, peer.events().at(-1)?.seq);
  } finally { peer.close(); await f.close(); }
});
