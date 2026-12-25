import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EventStore, inboxTriageSchemaMarker } from "../apps/service/src/store.ts";
import { likelyQuestion } from "../apps/service/src/attention.ts";
import { phoneNotices } from "../apps/service/src/phone-notifications.ts";
import { attentionSnoozeChoices, attentionSnoozed, attentionTriage, compareAttentionTriage, inboxAttention, MoguriSdk, nextAttentionWake, projectEvents, PROTOCOL_VERSION, sessionPrScope, snoozedAttention,
  type Attention, type EventInput, type PullRequestLink } from "../packages/sdk/src/index.ts";
import { executeSlash } from "../packages/sdk/src/slash.ts";
import { setupFixture } from "./fixture.ts";

const HOUR = 3_600_000;
const entry = (id: string, changes: Partial<Attention> = {}): Attention => ({ id, sessionId: "s", projectId: null, kind: "done", reason: "completed", source: "state",
  messageId: null, acknowledged: false, active: true, createdAt: "2026-01-01T00:00:00.000Z", ...changes });

test("snoozed entries leave the Inbox, wake by the clock alone and are listed by the time they return", () => {
  const now = Date.parse("2026-01-02T00:00:00.000Z"), at = (hours: number) => new Date(now + hours * HOUR).toISOString();
  const entries = [entry("plain"), entry("forever", { snooze: { until: null } }), entry("later", { snooze: { until: at(6) } }), entry("soon", { snooze: { until: at(1) } }),
    entry("due", { snooze: { until: at(-1) } }), entry("settled", { active: false, snooze: { until: at(2) } }), entry("deleted", { active: false, deleted: true })];
  assert.deepEqual(inboxAttention(entries, now).map((value) => value.id), ["due", "plain"]);
  assert.deepEqual(snoozedAttention(entries, now).map((value) => value.id), ["soon", "later", "forever"]);
  assert.equal(nextAttentionWake(entries, now), now + HOUR);
  assert.equal(nextAttentionWake(entries, now + 7 * HOUR), null);
  assert.deepEqual(snoozedAttention(entries, now + 7 * HOUR).map((value) => value.id), ["forever"]);
  assert.equal(attentionSnoozed(entries[3]!, now + HOUR), false, "it is due at exactly its time");
});

test("snooze choices are relative to now and next week is always a later Monday at nine", () => {
  for (let day = 1; day <= 7; day++) {
    const now = new Date(2026, 5, day, 21, 18), choices = attentionSnoozeChoices(now), monday = new Date(choices.find((choice) => choice.id === "next-week")!.until!);
    assert.deepEqual(choices.map((choice) => choice.id), ["1h", "6h", "20h", "next-week", "indefinitely"]);
    assert.deepEqual([monday.getDay(), monday.getHours(), monday.getMinutes()], [1, 9, 0]);
    assert.ok(monday.getTime() > now.getTime() && monday.getTime() - now.getTime() <= 7 * 24 * HOUR);
    assert.equal(Date.parse(choices[2]!.until!) - now.getTime(), 20 * HOUR); assert.equal(choices.at(-1)!.until, null);
  }
});

test("skimming order puts blocked agents first and keeps guesses apart from recorded questions", () => {
  const sources = { githubOperations: [], myWorkRefreshes: [] };
  const entries = [entry("done"), entry("ready", { reason: "pr-ready" }), entry("failed", { reason: "failed" }), entry("maybe", { reason: "question", source: "heuristic" }),
    entry("approval", { reason: "approval" }), entry("asked", { reason: "question" }), entry("new-done", { createdAt: "2026-01-03T00:00:00.000Z" })];
  assert.deepEqual(entries.toSorted(compareAttentionTriage(sources)).map((value) => value.id), ["asked", "approval", "maybe", "failed", "ready", "new-done", "done"]);
  assert.equal(attentionTriage(entries[3]!, sources), "possible-question");
});

test("possible questions include asks without a final question mark, but not courtesy closings or finished work", () => {
  for (const text of ["Want me to merge once CI passes?", "I'd still merge.\n\nWant me to merge once CI passes? The branch is green.", "Two options exist.\n\nLet me know which one you prefer.",
    "**Should I continue with the migration?**", "The plan is ready.\n\nIt's your call.", "Done with step one.\n\nPlease confirm the new port before I go on.", "I need your approval to delete the old bucket."]) {
    assert.equal(likelyQuestion(text), true, text);
  }
  for (const text of ["All checks pass and the change is committed.", "Finished.\n\nLet me know if you have any questions.", "Finished. Let me know if you need anything else!",
    "What changed?\n\nThe cache now expires after an hour.", "Fixed the parser.\n\n```sh\necho \"continue?\"\n```", "> Should I continue?\n\nThat quote is now gone.", "Users can choose which theme they like."]) {
    assert.equal(likelyQuestion(text), false, text);
  }
});

test("read, unread and snooze survive a restart, never answer a question and dismiss phone notifications", async () => {
  const f = await setupFixture(), sdk = await new MoguriSdk(f.service.connection).ready();
  let store: EventStore | undefined;
  try {
    await f.configure(); await f.send("generated structured question choices only");
    while (!f.session().pendingQuestionId) await new Promise((resolve) => setTimeout(resolve, 10));
    await sdk.refresh();
    const [question] = sdk.attention.list({ type: "question" }), id = question!.id, requests = f.requests.length;
    const current = () => f.service.controller.snapshot().attention.find((value) => value.id === id)!;
    await sdk.attention.acknowledge([id]); assert.equal(current().acknowledged, true);
    await sdk.attention.unacknowledge([id]); assert.equal(current().acknowledged, false);
    await sdk.attention.acknowledge([id]);
    const until = new Date(Date.now() + HOUR).toISOString();
    await sdk.attention.snooze([id], until); await sdk.refresh();
    assert.deepEqual([current().snooze, current().acknowledged], [{ until }, false], "a snoozed entry returns unread");
    assert.equal(sdk.attention.list().length, 0); assert.deepEqual(sdk.attention.list({ state: "snoozed" }).map((value) => value.id), [id]);
    const events = f.service.controller.events(0), snoozed = events.find((event) => event.event_type === "attention.snoozed")!;
    assert.deepEqual(phoneNotices(f.service.controller.snapshot(), [snoozed]).map((notice) => notice.dismiss), [[id]]);
    assert.deepEqual(phoneNotices(f.service.controller.snapshot(), events.filter((event) => event.event_type === "attention.raised")), []);
    await assert.rejects(sdk.attention.snooze([id], new Date(Date.now() - HOUR).toISOString()), /future/);
    await assert.rejects(sdk.attention.snooze([id], new Date(Date.now() + 400 * 24 * HOUR).toISOString()), /one year/);
    await assert.rejects(sdk.attention.snooze([id, "generated-foreign"], null), /deleted or is outside this profile/);
    assert.deepEqual(current().snooze, { until }, "a refused change leaves the earlier snooze");
    const slash = (argument: string) => executeSlash(sdk, f.sessionId, `/inbox ${argument}`, "tui");
    await slash(`unsnooze ${id}`); assert.equal(current().snooze, undefined);
    await slash(`snooze ${id} indefinitely`); assert.deepEqual(current().snooze, { until: null });
    await assert.rejects(slash(`snooze ${id} someday`), /ISO time/); await assert.rejects(slash(`snooze ${id}`), /\/inbox snooze ID/);
    await slash(`read ${id}`); assert.deepEqual([current().snooze, current().acknowledged], [undefined, true], "marking read ends the snooze");
    await slash(`snooze ${id} 20h`);
    assert.equal(f.session().pendingQuestionId, question!.messageId); assert.equal(f.requests.length, requests);
    const kept = structuredClone(current()), path = f.service.store.path;
    sdk.disconnect(); await f.service.close();
    store = new EventStore(path, f.retentionKey);
    assert.deepEqual(projectEvents(store.events()).attention.find((value) => value.id === id)?.snooze, kept.snooze);
  } finally { store?.close(); sdk.disconnect(); await f.close(); }
});

test("a settled notification cannot be snoozed, and new work in a snoozed session still notifies", async () => {
  const f = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(f.service.connection).ready();
  try {
    await f.configure(); await f.send("Generated first task."); await f.terminal(); await sdk.refresh();
    const first = sdk.attention.list()[0]!.id;
    await sdk.attention.snooze([first], null);
    await f.send("Generated second task."); await f.terminal(); await sdk.refresh();
    const next = sdk.attention.list();
    assert.equal(next.length, 1); assert.notEqual(next[0]!.id, first); assert.equal(sdk.attention.list({ state: "snoozed" }).length, 0);
    await assert.rejects(sdk.attention.snooze([first], null), /already settled/);
    await assert.rejects(sdk.attention.unacknowledge([first]), /already settled/);
  } finally { sdk.disconnect(); await f.close(); }
});

test("a mergeable pull request raises one entry per head, keeps it through turns and drops it once the PR moves on", async () => {
  const f = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(f.service.connection).ready();
  const url = "https://github.com/generated/project/pull/7", head = (digit: string) => digit.repeat(40);
  const observe = (changes: Partial<PullRequestLink>) => {
    const snapshot = f.service.controller.snapshot(), scope = sessionPrScope(f.session(), snapshot)!;
    const pullRequest: PullRequestLink = { url, repo: "generated/project", number: 7, state: "open", draft: false, checkedAt: new Date().toISOString(), diagnostic: null, ...changes };
    (f.service.controller as unknown as { commit(events: EventInput[]): void }).commit([{ event_type: "session.pr_observed", profile_id: snapshot.profileId,
      project_id: f.session().projectId, session_id: f.sessionId, payload: { observation: { version: 1, profileId: snapshot.profileId, sessionId: f.sessionId, scope, pullRequest } } }]);
  };
  const ready = () => inboxAttention(f.service.controller.snapshot().attention).filter((value) => value.reason === "pr-ready");
  try {
    await f.configure();
    await sdk.sessions.organize(f.sessionId, { prUrl: url }, f.session().revision);
    observe({ readyToMerge: false, headSha: head("a") }); assert.equal(ready().length, 0, "no entry before it is mergeable");
    observe({ readyToMerge: true, headSha: head("a") }); observe({ readyToMerge: true, headSha: head("a") });
    assert.deepEqual(ready().map((value) => value.pullRequest), [{ url, repo: "generated/project", number: 7, headSha: head("a") }]);
    await sdk.refresh(); assert.equal(sdk.attention.list({ type: "pr-ready", query: "project#7" }).length, 1);
    await f.send("Generated unrelated question."); await f.terminal(); assert.equal(ready().length, 1, "a new turn does not settle the PR");
    observe({}); observe({ readyToMerge: true, headSha: head("a"), diagnostic: "Generated read failure." }); assert.equal(ready().length, 1, "an unknown merge state changes nothing");
    const first = ready()[0]!.id;
    observe({ readyToMerge: true, headSha: head("b") }); assert.equal(ready().length, 1); assert.notEqual(ready()[0]!.id, first);
    await sdk.attention.delete([ready()[0]!.id]); observe({ readyToMerge: true, headSha: head("b") }); assert.equal(ready().length, 0, "a deleted entry stays gone for that head");
    observe({ readyToMerge: true, headSha: head("c") }); assert.equal(ready().length, 1);
    observe({ state: "merged", headSha: head("c") }); assert.equal(ready().length, 0);
    observe({ readyToMerge: true, headSha: head("d") }); assert.equal(ready().length, 1);
    await sdk.command({ type: "session.archive", sessionId: f.sessionId }); assert.equal(ready().length, 0, "archiving the session ends its reminder");
  } finally { sdk.disconnect(); await f.close(); }
});

test("protocol 139 adds its marker without touching history, and a store with snoozes cannot be relabelled older", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-inbox-triage-"))), path = join(directory, "state.sqlite"), key = randomBytes(32);
  const raw = (sql: string) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };
  let store: EventStore | undefined = new EventStore(path, key, "generated-key-id");
  try {
    store.commit([{ event_type: "attention.acknowledged", profile_id: "default", payload: { attentionIds: ["generated"] } }]);
    const rows = store.db.prepare("SELECT * FROM events ORDER BY seq").all(); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${inboxTriageSchemaMarker}'; PRAGMA user_version=138;`);
    store = new EventStore(path, key, "generated-key-id");
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(inboxTriageSchemaMarker)?.value, "1");
    assert.deepEqual(store.db.prepare("SELECT * FROM events ORDER BY seq").all(), rows);
    store.commit([{ event_type: "attention.snoozed", profile_id: "default", payload: { attentionIds: ["generated"], until: null, actor: "user" } }]); store.close(); store = undefined;
    raw(`DELETE FROM retention_metadata WHERE id='${inboxTriageSchemaMarker}'`);
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /Inbox triage schema marker/);
    raw("PRAGMA user_version=138");
    assert.throws(() => new EventStore(path, key, "generated-key-id"), /pre-139 lineage/);
  } finally { store?.close(); await rm(directory, { recursive: true, force: true }); }
});
