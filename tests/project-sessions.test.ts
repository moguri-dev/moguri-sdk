import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MoguriSdk, executeSlash } from "../packages/sdk/src/index.ts";
import { authorizeTool } from "../apps/service/src/permissions.ts";
import { setupFixture, waitFor } from "./fixture.ts";

async function secondProject(sdk: MoguriSdk, directory: string, name: string, modelId: string) {
  const root = join(directory, name); await mkdir(root); await writeFile(join(root, "generated.txt"), `Generated ${name}.\n`);
  const id = (await sdk.command({ type: "project.add", path: root })).id!;
  await usable(sdk, id, modelId); return id;
}
async function usable(sdk: MoguriSdk, projectId: string, modelId: string) {
  const configuration = (await sdk.projects.configuration(projectId)).configuration;
  await sdk.projects.configure(projectId, { ...configuration.values, defaults: { ...configuration.values.defaults, modelId }, repo: { ...configuration.values.repo, workspaceMode: "checkout" } }, configuration.revision);
}

test("a session starts a linked session in another project that it orchestrates, and its task waits for that session", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const other = await secondProject(sdk, fixture.directory, "generated-other", fixture.modelId);
    const source = (await sdk.sessions.create(fixture.session().projectId, "Generated orchestrator", { modelId: fixture.modelId }, undefined, "checkout")).id!;
    const started = await sdk.sessions.startInProject(source, other, "Generated task for the other project.");
    const state = () => fixture.service.controller.snapshot(), child = () => state().sessions.find((session) => session.id === started.id)!;
    assert.deepEqual([child().projectId, child().createdParentSessionId, child().coordinationParentId, child().title], [other, source, source, "Generated orchestrator (generated-other)"]);
    const link = state().coordinationLinks.find((value) => value.childId === started.id)!;
    assert.deepEqual([link.parentId, link.origin, link.kind], [source, { actor: "user" }, undefined]);
    assert.ok(state().coordinationMessages.some((message) => message.toSessionId === started.id && message.kind === "task" && message.text === "Generated task for the other project."));
    await waitFor(() => child().messages.some((message) => message.role === "assistant") ? true : null);
    await assert.rejects(() => sdk.sessions.startInProject(source, fixture.session().projectId, "Generated same project."), /already works in/);
    const slash = await executeSlash(sdk, source, "/project-session GENERATED-OTHER Generated slash task.", "desktop");
    assert.equal(slash.kind, "ok"); assert.match(slash.kind === "ok" ? slash.message : "", /linked session in generated-other/);
    await assert.rejects(() => executeSlash(sdk, source, "/project-session generated-missing Generated task.", "desktop"), /Use \/project-session PROJECT TASK/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("projects in the same group get a group-level linked session", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const other = await secondProject(sdk, fixture.directory, "generated-grouped", fixture.modelId);
    const settings = sdk.getState().snapshot!.settings;
    await sdk.settings.update({ ...settings.values, startup: { global: { modelId: fixture.modelId }, profile: {} } }, settings.revision);
    const folder = await sdk.projects.folder("Generated group");
    for (const projectId of [fixture.session().projectId!, other]) {
      const configuration = (await sdk.projects.configuration(projectId)).configuration;
      await sdk.projects.organize(projectId, { folderId: folder.id!, order: 0, color: configuration.color }, configuration.revision);
    }
    const source = (await sdk.sessions.create(fixture.session().projectId, "Generated grouped orchestrator", { modelId: fixture.modelId }, undefined, "checkout")).id!;
    const started = await sdk.sessions.startInProject(source, other, "Generated group task.");
    const child = fixture.service.controller.snapshot().sessions.find((session) => session.id === started.id)!;
    assert.equal(child.projectFolderId, folder.id); assert.deepEqual(child.repositories?.map((value) => value.projectId).sort(), [fixture.session().projectId!, other].sort());
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("starting work in another project always asks, even under automatic approvals or an allow rule", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const settings = structuredClone(fixture.service.controller.snapshot().settings.values);
    settings.permissions.tools.push({ id: "generated-allow", tool: "start_project_session", decision: "allow", pathPrefix: "" });
    const decision = authorizeTool(settings, { id: "generated", name: "start_project_session", arguments: { project: "x", prompt: "y" } }, null,
      { sessionId: "generated", projectId: null, env: "Local", autonomy: "Autopilot", automaticApprovals: true });
    assert.equal(decision.decision, "ask");
  } finally { sdk.disconnect(); await fixture.close(); }
});
