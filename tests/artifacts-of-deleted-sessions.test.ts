import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MoguriSdk, type Snapshot } from "../packages/sdk/src/index.ts";
import { ArtifactRuntime } from "../apps/service/src/artifacts.ts";
import { listedArtifacts } from "../packages/protocol/src/artifacts.ts";
import { EventStore } from "../apps/service/src/store.ts";
import { startService } from "../apps/service/src/server.ts";
import { setupFixture } from "./fixture.ts";

const note = (name: string, text: string) => ({ kind: "research-note" as const, name, text });
const stored = (fixture: Awaited<ReturnType<typeof setupFixture>>, id: string) =>
  Number(fixture.service.store.db.prepare("SELECT count(*) AS count FROM retention_keys WHERE scope=?").get(`profile/default/artifact/${id}`)?.count);
const unused = (): never => { throw new Error("This generated host capability is not part of the test."); };

test("deleting a chat deletes the artifacts it made with their stored text, and keeps artifacts made without a chat", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const projectId = fixture.session().projectId, other = await sdk.sessions.create(projectId);
    const first = await sdk.artifacts.create(fixture.sessionId, note("Generated chat note", "Generated private text of the deleted chat."));
    const second = await sdk.artifacts.create(fixture.sessionId, { kind: "plan", name: "Generated chat plan", text: "Generated private plan of the deleted chat." });
    await sdk.artifacts.update(second.id!, { text: "Generated revised private plan of the deleted chat." }, 0);
    const sibling = await sdk.artifacts.create(other.id!, note("Generated sibling chat note", "Generated text of a chat that stays."));
    const standalone = await sdk.artifacts.create(null, note("Generated profile note", "Generated text without any chat."));
    const project = await sdk.artifacts.create(null, { ...note("Generated project note", "Generated project text without any chat."), projectId });
    assert.equal(stored(fixture, first.id!), 1);
    await sdk.sessions.delete(fixture.sessionId, true);
    for (const id of [first.id!, second.id!]) {
      await assert.rejects(() => sdk.artifacts.read(id), /missing|deleted|outside/);
      assert.equal(stored(fixture, id), 0);
    }
    const snapshot = fixture.service.controller.snapshot();
    assert.deepEqual(snapshot.artifacts.map((artifact) => artifact.id).sort(), [sibling.id!, standalone.id!, project.id!].sort());
    assert.equal((await sdk.artifacts.read(sibling.id!)).text, "Generated text of a chat that stays.");
    assert.equal((await sdk.artifacts.read(standalone.id!)).artifact.originSessionId, null);
    assert.equal((await sdk.artifacts.read(project.id!)).artifact.projectId, projectId);
    const deletions = fixture.service.controller.events(0).flatMap((event) => event.event_type === "artifact.deleted" ? [event.payload.artifactId] : []);
    assert.deepEqual(deletions.sort(), [first.id!, second.id!].sort());
    const bytes = await readFile(fixture.service.store.path);
    for (const text of ["Generated private text of the deleted chat.", "Generated private plan of the deleted chat.", "Generated revised private plan of the deleted chat."]) {
      assert.equal(bytes.includes(Buffer.from(text)), false);
    }
    assert.equal(fixture.requests.length, 0);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("artifacts left behind by a chat deleted earlier are removed when the service starts", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  let restarted: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const session = fixture.session();
    const orphan = await sdk.artifacts.create(session.id, note("Generated orphan note", "Generated text orphaned by an earlier deletion."));
    const standalone = await sdk.artifacts.create(null, note("Generated kept note", "Generated text without any chat."));
    // A deletion recorded the way earlier versions did: the chat goes, its artifact stays.
    fixture.service.store.commit([{ event_type: "session.deleted", profile_id: "default", project_id: session.projectId, payload: { deletedSessionId: session.id, usage: [] } }]);
    sdk.disconnect(); await fixture.service.close();
    restarted = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey });
    const reopened = await new MoguriSdk(restarted.connection).ready();
    try {
      assert.deepEqual(restarted.controller.snapshot().artifacts.map((artifact) => artifact.id), [standalone.id!]);
      await assert.rejects(() => reopened.artifacts.read(orphan.id!), /missing|deleted|outside/);
      assert.equal(Number(restarted.store.db.prepare("SELECT count(*) AS count FROM retention_keys WHERE scope=?").get(`profile/default/artifact/${orphan.id}`)?.count), 0);
      assert.equal((await readFile(restarted.store.path)).includes(Buffer.from("Generated text orphaned by an earlier deletion.")), false);
      assert.equal((await reopened.artifacts.read(standalone.id!)).text, "Generated text without any chat.");
    } finally { reopened.disconnect(); }
  } finally { sdk.disconnect(); await restarted?.close(); await fixture.close(); }
});

test("the record of owned work is not a saved note and is left to its owner's retention rules", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const report = await sdk.artifacts.create(fixture.sessionId, note("Generated owned report", "Generated text of owned work."));
    const plain = await sdk.artifacts.create(fixture.sessionId, note("Generated plain note", "Generated text with no owner."));
    const real = fixture.service.controller.snapshot();
    const sequence = { id: report.id!, status: "completed" } as unknown as Snapshot["roleSequences"][number];
    const snapshot: Snapshot = { ...real, roleSequences: [...real.roleSequences, sequence] };
    const runtime = new ArtifactRuntime(fixture.service.store, { snapshot: () => snapshot, events: () => fixture.service.controller.events(0), closingProject: () => false,
      wake: () => {}, root: unused, assertRoot: unused, projects: unused, foreignRootBusy: () => false, job: unused });
    const removal = runtime.sessionRemoval([fixture.sessionId]);
    assert.deepEqual(removal.forget, [plain.id!]);
    assert.deepEqual(removal.events.map((event) => event.event_type === "artifact.deleted" ? event.payload.artifactId : null), [plain.id!]);
    assert.deepEqual(runtime.sessionRemoval(["generated-other-chat"]), { events: [], forget: [] });
    assert.deepEqual(runtime.sessionRemoval(), { events: [], forget: [] });
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("the record of owned work stays stored but is not listed once its chat is gone", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const report = await sdk.artifacts.create(fixture.sessionId, note("Generated owned report", "Generated text of owned work."));
    const plain = await sdk.artifacts.create(fixture.sessionId, note("Generated plain note", "Generated text with no owner."));
    const profile = await sdk.artifacts.create(null, note("Generated profile note", "Generated text made without a chat."));
    const real = fixture.service.controller.snapshot();
    const sequence = { id: report.id!, status: "completed" } as unknown as Snapshot["roleSequences"][number];
    const live: Snapshot = { ...real, roleSequences: [...real.roleSequences, sequence] };
    assert.deepEqual(listedArtifacts(live).map((artifact) => artifact.id).sort(), [report.id!, plain.id!, profile.id!].sort());
    const gone: Snapshot = { ...live, sessions: live.sessions.filter((session) => session.id !== fixture.sessionId) };
    assert.deepEqual(listedArtifacts(gone).map((artifact) => artifact.id).sort(), [plain.id!, profile.id!].sort());
    assert.equal(gone.artifacts.some((artifact) => artifact.id === report.id), true);
    assert.equal((await sdk.artifacts.read(report.id!)).text, "Generated text of owned work.");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a start that cannot remove left-behind artifacts says so, keeps them and still starts", async (context) => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  let restarted: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const session = fixture.session();
    const orphan = await sdk.artifacts.create(session.id, note("Generated stuck note", "Generated text that could not be removed."));
    fixture.service.store.commit([{ event_type: "session.deleted", profile_id: "default", project_id: session.projectId, payload: { deletedSessionId: session.id, usage: [] } }]);
    sdk.disconnect(); await fixture.service.close();
    const commit = EventStore.prototype.commit, logged: string[] = [];
    context.mock.method(EventStore.prototype, "commit", function (this: EventStore, ...values: Parameters<EventStore["commit"]>) {
      if (values[0].some((event) => event.event_type === "artifact.deleted")) throw new Error("Generated storage failure.");
      return commit.apply(this, values);
    });
    context.mock.method(console, "error", (...values: unknown[]) => { logged.push(values.map(String).join(" ")); });
    restarted = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey });
    assert.deepEqual(restarted.controller.snapshot().artifacts.map((artifact) => artifact.id), [orphan.id!]);
    assert.equal(logged.filter((line) => /Artifacts of deleted chats could not be removed.*Generated storage failure/.test(line)).length, 1);
  } finally { sdk.disconnect(); await restarted?.close(); await fixture.close(); }
});
