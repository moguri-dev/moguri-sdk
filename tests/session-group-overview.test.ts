import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { EventStore, harnessTitlesSchemaMarker, otlpGenAiSchemaMarker, harnessLimitsSchemaMarker, workspacePreferencesSchemaMarker, groupRepositoriesSchemaMarker, settingsFileSchemaMarker, groupWorkSchemaMarker, tokenlessUpdatesSchemaMarker, phoneGatewaySchemaMarker, sessionGroupStopSchemaMarker } from "../apps/service/src/store.ts";
import type { BudgetEntry, EventInput, Session, Snapshot, StoredEvent } from "../packages/protocol/src/index.ts";
import { MoguriSdk, groupSlash, sessionGroupSummary } from "../packages/sdk/src/index.ts";
import { budgetTotals } from "../apps/service/src/budgets.ts";
import { groupStopDigest, sessionGroupOverview } from "../apps/service/src/session-groups.ts";
import { startService } from "../apps/service/src/server.ts";
import { setupFixture, waitFor } from "./fixture.ts";

const minute = 60_000, base = Date.parse("2030-01-01T10:00:00.000Z"), at = (minutes: number) => new Date(base + minutes * minute).toISOString();
let seq = 0;
const event = (event_type: string, payload: unknown, minutes: number, extra: Record<string, unknown> = {}) =>
  ({ event_type, payload, profile_id: "default", timestamp: at(minutes), schema_version: 1, id: `generated-${++seq}`, seq, ...extra }) as unknown as StoredEvent;
const move = (sessionId: string, groupId: string | null, minutes: number) => event("session.organized", { changes: { groupId } }, minutes, { session_id: sessionId });
const entry = (id: string, sessionId: string, tokens: number | null, usdMicros: number | null): BudgetEntry => ({
  id, sessionId, ownerSessionId: sessionId, projectId: "generated-project", folderId: null, turnId: null, modelId: "generated-model", providerId: null, apiModelId: null,
  role: "solver", env: "Local", createdAt: at(0), imported: false, status: "settled", inputEstimate: null, outputLimit: null, reservedTokens: null,
  reportedTokens: tokens, reservedUsdMicros: null, estimatedUsdMicros: usdMicros, rate: null, requestMs: 100, outcome: "stop", diagnostic: null,
}) as BudgetEntry;
const usage = (budget: BudgetEntry, minutes: number) => event("budget.recorded", { entry: budget }, minutes);
const session = (id: string, changes: Partial<Session> = {}): Session => ({ id, title: `Generated ${id}`, projectId: "generated-project", groupId: "generated-group",
  status: "idle", turnId: null, pendingApproval: null, queue: [], controls: { env: "Local" }, createdAt: at(0), ...changes }) as unknown as Session;

test("group totals are exactly the usage each chat had while it was a member, including chats moved in, out and deleted", () => {
  seq = 0;
  const entries = [entry("a-before", "a", 50, 500), entry("a-in", "a", 100, 1_000), entry("b-in", "b", 200, 2_000), entry("b-after", "b", 400, 4_000),
    entry("c-in", "c", null, null), entry("d-in", "d", 30, 300)];
  const events = [
    usage(entries[0]!, 0), move("a", "generated-group", 1), move("b", "generated-group", 1), move("c", "generated-group", 1), move("d", "generated-group", 1),
    event("turn.started", {}, 2, { session_id: "a" }), usage(entries[1]!, 2), event("turn.finished", { outcome: "completed" }, 12, { session_id: "a" }),
    event("turn.started", {}, 5, { session_id: "b" }), usage(entries[2]!, 5), event("turn.finished", { outcome: "completed" }, 20, { session_id: "b" }),
    usage(entries[4]!, 6), usage(entries[5]!, 6),
    move("b", null, 25), usage(entries[3]!, 30),
    event("session.deleted", { deletedSessionId: "d", usage: [] }, 31),
    event("turn.started", {}, 40, { session_id: "c" }),
  ];
  const snapshot = { seq, sessionGroups: [{ id: "generated-group", name: "Generated group", projectId: "generated-project", order: 0, revision: 0 }],
    sessions: [session("a", { status: "completed" }), session("b", { groupId: null }),
      session("c", { status: "running", turnId: "generated-turn", pendingApproval: { id: "generated-approval", call: { name: "write_file" } } as Session["pendingApproval"] })],
    budgetEntries: entries } as unknown as Snapshot;
  const overview = sessionGroupOverview(snapshot, events, "generated-group", base + 50 * minute);
  assert.deepEqual(overview.members.map((member) => [member.sessionId, member.status]), [["a", "completed"], ["c", "waiting_approval"]]);
  assert.deepEqual(overview.former.map((member) => [member.sessionId, member.title, member.leftAt]), [["b", "Generated b", at(25)], ["d", null, at(31)]]);
  const all = [...overview.members, ...overview.former];
  assert.deepEqual(overview.totals, budgetTotals([entries[1]!, entries[2]!, entries[4]!, entries[5]!]), "before joining and after leaving never count");
  assert.equal(overview.totals.calls, all.reduce((total, member) => total + member.totals.calls, 0));
  assert.equal(overview.totals.knownReportedTokens, all.reduce((total, member) => total + member.totals.knownReportedTokens, 0));
  assert.equal(overview.totals.knownEstimatedUsd, all.reduce((total, member) => total + member.totals.knownEstimatedUsd, 0));
  assert.equal(overview.totals.reportedTokens, null, "unknown telemetry is not zero usage");
  assert.equal(overview.totals.unknownTokenCalls, 1);
  assert.deepEqual(all.map((member) => [member.sessionId, member.elapsedMs / minute]), [["a", 10], ["c", 10], ["b", 15], ["d", 0]]);
  assert.equal(overview.elapsedMs, 35 * minute);
  assert.equal(overview.wallMs, 28 * minute, "wall time is the union of overlapping member runs");
  assert.deepEqual(overview.pendingApprovals, [{ sessionId: "c", title: "Generated c", approvalId: "generated-approval", toolName: "write_file" }]);
  assert.equal(overview.membershipRevision, 6);
  assert.deepEqual(overview.stop, { digest: groupStopDigest("generated-group", 6, ["a", "c"]), sessionIds: ["a", "c"], active: ["c"] });
  const moved = sessionGroupOverview(snapshot, [...events, move("a", null, 51), move("a", "generated-group", 52)], "generated-group", base + 53 * minute);
  assert.notEqual(moved.stop.digest, overview.stop.digest, "any membership change invalidates a reviewed stop, even when the set looks the same");
  assert.match(sessionGroupSummary(overview), /Generated group[\s\S]*Waiting for approval[\s\S]*unreported call[\s\S]*\(deleted chat\)/);
});

test("a stop is reported per chat from actual outcomes and settles only when every member ended", () => {
  seq = 0;
  const events = [move("a", "generated-group", 0), move("b", "generated-group", 0), move("c", "generated-group", 0), move("d", "generated-group", 0),
    event("session.group_stop_requested", { stopId: "generated-stop", groupId: "generated-group", membershipRevision: 4, sessionIds: ["a", "b", "c", "d"] }, 1),
    event("session.group_stop_recorded", { stopId: "generated-stop", groupId: "generated-group", sessionId: "a", outcome: "stop_requested", diagnostic: null }, 1),
    event("session.group_stop_recorded", { stopId: "generated-stop", groupId: "generated-group", sessionId: "b", outcome: "already_idle", diagnostic: null }, 1),
    event("session.group_stop_recorded", { stopId: "generated-stop", groupId: "generated-group", sessionId: "c", outcome: "stop_requested", diagnostic: null }, 1),
    event("turn.finished", { outcome: "partial" }, 2, { session_id: "c" })];
  const snapshot = { seq, sessionGroups: [{ id: "generated-group", name: "Generated group", projectId: "generated-project", order: 0, revision: 0 }],
    sessions: ["a", "b", "c", "d"].map((id) => session(id, id === "a" ? { status: "stopping", turnId: "generated-turn" } : {})), budgetEntries: [] } as unknown as Snapshot;
  let stop = sessionGroupOverview(snapshot, events, "generated-group").lastStop!;
  assert.deepEqual(stop.members.map((member) => [member.sessionId, member.outcome]), [["a", "stopping"], ["b", "already_idle"], ["c", "failed"], ["d", "stopping"]]);
  assert.match(stop.members[2]!.diagnostic!, /partial/, "a partial cancellation is never shown as stopped");
  assert.equal(stop.settled, false);
  const settled = [...events, event("turn.finished", { outcome: "stopped" }, 3, { session_id: "a" }),
    event("session.group_stop_recorded", { stopId: "generated-stop", groupId: "generated-group", sessionId: "d", outcome: "failed", diagnostic: "Generated failure." }, 3)];
  stop = sessionGroupOverview({ ...snapshot, sessions: snapshot.sessions.map((value) => ({ ...value, turnId: null })) }, settled, "generated-group").lastStop!;
  assert.deepEqual(stop.members.map((member) => [member.sessionId, member.outcome]), [["a", "stopped"], ["b", "already_idle"], ["c", "failed"], ["d", "failed"]]);
  assert.equal(stop.settled, true);
});

const reopen = (fixture: Awaited<ReturnType<typeof setupFixture>>) =>
  startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey });

test("Stop group stops exactly the reviewed members through session.stop, refuses stale reviews and survives a restart without replay", { skip: process.platform !== "darwin" }, async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  let sdk = await new MoguriSdk(fixture.service.connection).ready(), service: Awaited<ReturnType<typeof reopen>> | undefined;
  try {
    await fixture.configure(); await sdk.refresh();
    const projectId = fixture.session().projectId, group = await sdk.sessions.group(projectId, "Generated group");
    const idle = await sdk.sessions.create(projectId, "Generated idle chat", { modelId: fixture.modelId });
    const extra = await sdk.sessions.create(projectId, "Generated extra chat", { modelId: fixture.modelId });
    for (const id of [fixture.sessionId, idle.id!, extra.id!]) await sdk.sessions.organize(id, { groupId: group.id! });
    await fixture.send("Please answer generated slow group task.");
    await waitFor(() => fixture.requests.length === 1 && fixture.session().turnId !== null);
    const reviewed = await sdk.sessionGroups.overview(group.id!);
    assert.deepEqual(reviewed.stop.active, [fixture.sessionId]);
    assert.equal(reviewed.members.find((member) => member.sessionId === fixture.sessionId)?.status, "running");
    assert.match((await groupSlash(sdk, group.id!, "stop") as { text: string }).text, /Stop group Generated group will stop running and queued work in 3 chats/);
    await sdk.sessions.organize(extra.id!, { groupId: null });
    await assert.rejects(() => sdk.sessionGroups.stop(reviewed, true), /changed after review/);
    assert.ok(fixture.session().turnId, "a refused review stops nothing");
    const current = await sdk.sessionGroups.overview(group.id!);
    assert.deepEqual(current.former.map((member) => member.sessionId), [extra.id]);
    await sdk.sessionGroups.stop(current, true);
    await waitFor(() => fixture.session().turnId === null);
    let stopped = await sdk.sessionGroups.overview(group.id!);
    for (const deadline = Date.now() + 20_000; !stopped.lastStop?.settled && Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 20))) stopped = await sdk.sessionGroups.overview(group.id!);
    assert.deepEqual(stopped.lastStop!.members.map((member) => [member.sessionId, member.outcome]).sort(),
      [[fixture.sessionId, "stopped"], [idle.id!, "already_idle"]].sort());
    assert.equal(fixture.requests.length, 1);
    // While a stop has a member still stopping, moving chats in or out and a second stop are refused rather than applied to a changed set.
    await fixture.send("Please answer generated slow second group task.");
    await waitFor(() => fixture.requests.length === 2 && fixture.session().turnId !== null);
    const settling = await sdk.sessionGroups.overview(group.id!);
    (fixture.service.controller as unknown as { commit(events: EventInput[]): void }).commit([
      { event_type: "session.group_stop_requested", profile_id: "default", project_id: projectId, payload: { stopId: "generated-settling-stop", groupId: group.id!, membershipRevision: settling.membershipRevision, sessionIds: [fixture.sessionId] } },
      { event_type: "session.group_stop_recorded", profile_id: "default", project_id: projectId, payload: { stopId: "generated-settling-stop", groupId: group.id!, sessionId: fixture.sessionId, outcome: "stop_requested", diagnostic: null } }]);
    await sdk.refresh();
    await assert.rejects(() => sdk.sessions.organize(extra.id!, { groupId: group.id! }), /still settling/);
    await assert.rejects(() => sdk.sessions.organize(idle.id!, { groupId: null }), /still settling/);
    await assert.rejects(() => sdk.sessionGroups.stop(settling, true), /still settling/);
    await sdk.command({ type: "session.stop", sessionId: fixture.sessionId });
    await waitFor(() => fixture.session().turnId === null);
    assert.equal((await sdk.sessionGroups.overview(group.id!)).lastStop?.members[0]?.outcome, "stopped");
    // A crash between the request and the member outcomes: the restart records "not stopped" and never re-sends cancellation.
    fixture.service.store.commit([{ event_type: "session.group_stop_requested", profile_id: "default", project_id: projectId,
      payload: { stopId: "generated-interrupted-stop", groupId: group.id!, membershipRevision: current.membershipRevision, sessionIds: current.stop.sessionIds } }]);
    sdk.disconnect();
    await fixture.service.close();
    service = await reopen(fixture);
    sdk = await new MoguriSdk(service.connection).ready();
    const recovered = await sdk.sessionGroups.overview(group.id!);
    assert.equal(recovered.lastStop!.id, "generated-interrupted-stop");
    assert.ok(recovered.lastStop!.settled);
    assert.ok(recovered.lastStop!.members.every((member) => member.outcome === "failed" && /restarted/.test(member.diagnostic ?? "")));
    assert.equal(fixture.requests.length, 2, "nothing was replayed");
    await sdk.sessions.organize(idle.id!, { groupId: null });
    assert.deepEqual((await sdk.sessionGroups.overview(group.id!)).members.map((member) => member.sessionId), [fixture.sessionId]);
  } finally { sdk.disconnect(); await service?.close(); await fixture.close(); }
});

test("protocol 126 adds the session group stop marker and refuses Stop group history relabelled as older", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-group-stop-")), path = join(directory, "state.sqlite"), key = Buffer.alloc(32, 0x5c);
  try {
    new EventStore(path, key).close();
    let raw = new DatabaseSync(path);
    raw.exec(`DELETE FROM retention_metadata WHERE id IN ('${sessionGroupStopSchemaMarker}','${phoneGatewaySchemaMarker}','${harnessTitlesSchemaMarker}','${otlpGenAiSchemaMarker}','${tokenlessUpdatesSchemaMarker}','${harnessLimitsSchemaMarker}','${workspacePreferencesSchemaMarker}','${groupRepositoriesSchemaMarker}','${settingsFileSchemaMarker}','${groupWorkSchemaMarker}','lazy_group_schema','phone_session_schema','repository_creation_schema','kupo_decision_schema'); PRAGMA user_version=125;`); raw.close();
    const store = new EventStore(path, key);
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(sessionGroupStopSchemaMarker)?.value, "1");
    store.commit([{ event_type: "session.group_stop_requested", profile_id: "default", payload: { stopId: "generated-stop", groupId: "generated-group", membershipRevision: 1, sessionIds: ["generated-chat"] } }]);
    store.close();
    raw = new DatabaseSync(path); raw.exec("PRAGMA user_version=125;"); raw.close();
    assert.throws(() => new EventStore(path, key), /Premature session group stop schema marker/);
    raw = new DatabaseSync(path); raw.exec(`DELETE FROM retention_metadata WHERE id='${sessionGroupStopSchemaMarker}';`); raw.close();
    assert.throws(() => new EventStore(path, key), /pre-126 lineage/);
    raw = new DatabaseSync(path); raw.exec(`PRAGMA user_version=${PROTOCOL_VERSION};`); raw.close();
    assert.throws(() => new EventStore(path, key), /Missing or invalid session group stop schema marker/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
