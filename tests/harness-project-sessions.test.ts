import assert from "node:assert/strict";
import test from "node:test";
import { envelope } from "../apps/service/src/controller.ts";
import { MOGURI_HARNESS_WORK_RULES } from "../apps/service/src/agent-harness-protocol.ts";
import { harnessSessionCallName, harnessSessionTool } from "../apps/service/src/harness-session-tools.ts";
import { waitFor } from "./fixture.ts";
import { harnesses, harnessFixture, type Harness } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

test("the shared work rule starts linked sessions and only asks for missing projects", () => {
  assert.match(MOGURI_HARNESS_WORK_RULES, /never edit another repository/);
  assert.match(MOGURI_HARNESS_WORK_RULES, /start_project_session/);
  assert.match(MOGURI_HARNESS_WORK_RULES, /only when that tool says the project is not in Moguri/);
  assert.match(MOGURI_HARNESS_WORK_RULES, /create_repository tool of the moguri_session MCP server, not with gh repo create/);
  assert.equal(harnessSessionTool(harnessSessionCallName("wait_session")), "wait_session");
  for (const name of ["wait_session", "mcp__moguri_session__run_command", "mcp__other__wait_session", "mcp__moguri_session__toString"]) assert.equal(harnessSessionTool(name), null);
});

for (const harness of Object.keys(harnesses) as Harness[]) {
  test(`${harness}: a running turn starts and follows a linked session without touching the unsent draft`, { timeout: ciTime(90_000) }, async () => {
    const fixture = await harnessFixture(harness), { controller } = fixture.service;
    try {
      await fixture.send(`generated ${fixture.kind} project-session unnamed`);
      const pending = await waitFor(() => fixture.session().pendingApproval, 20_000);
      assert.equal(pending.call.name, "mcp__moguri_session__start_project_session");
      assert.deepEqual(pending.call.arguments, { project: "generated-other", prompt: "Generated linked task." });
      await controller.dispatch(envelope({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text: "Generated unsent draft.", attachments: [] }));
      const draft = structuredClone(fixture.session().draft);
      await fixture.approve();
      const parent = await fixture.terminal(), [child] = fixture.children();
      assert.equal(parent.status, "completed", parent.lastError ?? "");
      assert.deepEqual(parent.draft, draft);
      assert.deepEqual([fixture.children().length, child!.projectId, child!.coordinationParentId], [1, fixture.other, fixture.sessionId]);
      const reply = child!.messages.findLast((message) => message.role === "assistant")!.text;
      assert.ok(reply); assert.ok(parent.messages.some((message) => message.text === `Generated linked result: ${reply}`), parent.messages.map((message) => message.text).join("\n"));
      const task = controller.snapshot().coordinationMessages.find((message) => message.toSessionId === child!.id && message.kind === "task")!;
      assert.equal(task.text, "Generated linked task."); assert.equal(task.origin.actor, "model");
      assert.deepEqual(parent.messages.filter((message) => message.role === "tool" && message.toolCalls?.[0]?.name.startsWith("mcp__moguri_session__")).map((message) => message.outcome), ["completed", "completed"]);
      if (fixture.kind === "claude") assert.deepEqual((await fixture.log()).find((entry) => entry.tools),
        { tools: ["start_project_session", "wait_session", "session_context", "session_watch", "session_control", "create_repository"], unapproved: { text: "Moguri did not approve this exact call. Nothing was run.", isError: true } });
      if (fixture.kind === "codex") assert.equal((await fixture.log()).find((entry) => entry.foreign)?.foreign, "decline");
    } finally { await fixture.close(); }
  });
}

for (const harness of Object.keys(harnesses) as Harness[]) {
  test(`${harness}: a prompt that names the project starts its linked session without another question`, { timeout: ciTime(90_000) }, async () => {
    const fixture = await harnessFixture(harness);
    try {
      await fixture.send(`generated ${fixture.kind} project-session generated-other`);
      const parent = await fixture.terminal();
      assert.equal(parent.status, "completed", parent.lastError ?? "");
      assert.deepEqual(fixture.children().map((child) => child.projectId), [fixture.other]);
      assert.equal(fixture.service.controller.events(0).some((event) => event.event_type === "tool.decided" && event.session_id === fixture.sessionId && event.payload.actor === "user"), false);
    } finally { await fixture.close(); }
  });
}

test("policy, the user and unknown projects all refuse without creating a session", { timeout: ciTime(120_000) }, async () => {
  const fixture = await harnessFixture("claude stream-json");
  const refusal = async (project: string) => {
    const before = fixture.session().messages.length;
    await fixture.send(`generated claude project-session ${project}`);
    return () => waitFor(() => !fixture.session().turnId && fixture.session().messages.slice(before).find((message) => message.text.startsWith("Generated linked session refused: "))?.text, 20_000);
  };
  try {
    const missing = await refusal("generated-missing");
    await fixture.approve();
    assert.match(await missing(), /No project in Moguri is named generated-missing\. Known projects: .*generated-other/);
    const denied = await refusal("unnamed");
    await fixture.approve(false);
    assert.match(await denied(), /denied/);
    const { permissions } = fixture.service.controller.snapshot().settings.values;
    await fixture.update({ permissions: { ...permissions, tools: [...permissions.tools, { id: "generated-deny", tool: "start_project_session", decision: "deny", pathPrefix: "" }] } });
    assert.match(await (await refusal("generated-other"))(), /denied/);
    assert.equal(fixture.session().pendingApproval, null);
    assert.equal(fixture.children().length, 0);
  } finally { await fixture.close(); }
});
