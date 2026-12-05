import assert from "node:assert/strict";
import test from "node:test";
import { MoguriSdk, executeSlash, type Snapshot, type StoredEvent } from "../packages/sdk/src/index.ts";
import { dashboardInsights } from "../apps/service/src/dashboard-insights.ts";
import { setupFixture } from "./fixture.ts";

const at = "2026-03-02T10:00:00.000Z";
const event = (event_type: string, payload: Record<string, unknown>, session_id: string | null = "generated-session") =>
  ({ event_type, payload, session_id, timestamp: at, profile_id: "default" }) as unknown as StoredEvent;
const write = (id: string, path: string) => event("tool.started", { call: { id, name: "write_file", arguments: { path, text: "GENERATED_PRIVATE_CONTENT" } } });

test("languages come from file-writing calls by extension only, and skills count user and model loads per session", () => {
  const snapshot = { sessions: [], projects: [] } as unknown as Snapshot;
  const events = [
    write("a", "src/generated-private/app.ts"), write("b", "src/view.tsx"), write("c", "notes/readme.md"), write("d", "Makefile"),
    event("tool.started", { call: { id: "e", name: "read_file", arguments: { path: "ignored.py" } } }),
    event("tool.completed", { call: { id: "b", name: "write_file", arguments: {} }, text: "", isError: true, outcome: "failed" }),
    event("skill.loaded", { name: "generated-review", actor: "model" }), event("skill.loaded", { name: "generated-review", actor: "user" }, "generated-other"),
    event("skill.used", { name: "generated-deploy", actor: "user" }),
    { ...write("old", "old.py"), timestamp: "2025-01-01T00:00:00.000Z" } as StoredEvent,
  ];
  const insights = dashboardInsights(snapshot, events, [], [], (timestamp) => timestamp === at);
  assert.deepEqual(insights.languages, [
    { language: "TypeScript", extensions: [".ts", ".tsx"], edits: 2, failed: 1, sessions: 1 },
    { language: "Markdown", extensions: [".md"], edits: 1, failed: 0, sessions: 1 },
    { language: "No extension", extensions: ["(none)"], edits: 1, failed: 0, sessions: 1 },
  ]);
  assert.deepEqual(insights.skills, [
    { name: "generated-review", loads: 2, userLoads: 1, modelLoads: 1, sessions: 2 },
    { name: "generated-deploy", loads: 1, userLoads: 1, modelLoads: 0, sessions: 1 },
  ]);
  assert.equal(JSON.stringify(insights).includes("generated-private"), false);
  assert.equal(JSON.stringify(insights).includes("GENERATED_PRIVATE_CONTENT"), false);
  assert.deepEqual(insights.outcomes, { sessions: 0, merged: 0, open: 0, draft: 0, closed: 0, unknown: 0, withoutPullRequest: 0 });
});

test("dashboard insights group actual ledger calls by session and workspace, and PR-less sessions are not counted as unmerged", async () => {
  const f = await setupFixture({ responseMode: "text", replyText: "Generated dashboard reply." }), sdk = await new MoguriSdk(f.service.connection).ready();
  try {
    await f.configure(); await f.send("Generated dashboard turn."); await f.terminal();
    const { dashboard } = await sdk.dashboard.overview({ range: { kind: "days", days: 7 } });
    const row = dashboard.insights.sessions.find((value) => value.sessionId === f.sessionId);
    assert.ok(row); assert.equal(row.deleted, false); assert.equal(row.totals.calls, f.requests.length);
    const total = dashboard.insights.workspaces.reduce((sum, value) => sum + value.totals.calls, 0);
    assert.equal(total, dashboard.totals.calls);
    const project = dashboard.insights.workspaces.find((value) => value.sessions > 0)!;
    assert.ok(["project", "worktree"].includes(project.kind)); assert.equal(project.projectId, f.session().projectId);
    assert.equal(dashboard.insights.outcomes.sessions, dashboard.work.total);
    assert.equal(dashboard.insights.outcomes.withoutPullRequest, dashboard.insights.outcomes.sessions);
    assert.equal(dashboard.insights.outcomes.merged + dashboard.insights.outcomes.open + dashboard.insights.outcomes.closed, 0);
  } finally { sdk.disconnect(); await f.close(); }
});

test("the policy dry run reports the actual tool decision without recording, approving or running anything", async () => {
  const f = await setupFixture(), sdk = await new MoguriSdk(f.service.connection).ready();
  try {
    await f.configure();
    const before = JSON.stringify(f.session());
    const write = (await sdk.permissions.check(f.sessionId, "write_file", { path: "generated.ts" })).check;
    assert.deepEqual([write.decision, write.source, write.ruleId, write.env], ["allow", "policy", "native:write_file", "Local"]);
    assert.equal(write.root !== null, true);
    const command = (await sdk.permissions.check(f.sessionId, "run_command", { command: "npm test" })).check;
    assert.deepEqual([command.decision, command.source], ["ask", "default"]);
    const outside = (await sdk.permissions.check(f.sessionId, "write_file", { path: "../generated-outside.ts" })).check;
    assert.equal(outside.decision, "deny");
    const slash = await executeSlash(sdk, f.sessionId, "/dashboard policy run_command {\"command\":\"npm test\"}", "cli");
    assert.equal(slash.kind, "text"); assert.match(slash.kind === "text" ? slash.text : "", /"decision": "(ask|deny)"/);
    await assert.rejects(() => executeSlash(sdk, f.sessionId, "/dashboard policy", "cli"), /dashboard policy TOOL/);
    await assert.rejects(() => sdk.permissions.check("generated-missing-session", "read_file", {}), /session/i);
    assert.equal(JSON.stringify(f.session()), before);
    assert.equal(f.session().pendingApproval, null);
    assert.equal(f.requests.length, 0);
  } finally { sdk.disconnect(); await f.close(); }
});
