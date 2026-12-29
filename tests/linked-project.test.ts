import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { linkedPaths, linkedProject, projectRemotes } from "../apps/service/src/linked-project.ts";
import { MoguriSdk, type Project } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";

const git = (path: string, ...args: string[]) => execFileSync("git", ["-C", path, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", ...args], { stdio: "pipe" });
async function repository(path: string, remotes: Record<string, string>): Promise<string> {
  await mkdir(path, { recursive: true });
  git(path, "init", "-q", "--initial-branch=main"); await writeFile(join(path, "generated.txt"), "generated\n");
  git(path, "add", "."); git(path, "commit", "-qm", "Generated", "--no-gpg-sign");
  for (const [name, url] of Object.entries(remotes)) git(path, "remote", "add", name, url);
  return realpath(path);
}
async function send(sdk: MoguriSdk, sessionId: string, text: string) {
  const draft = sdk.sessions.get(sessionId)!.draft;
  await sdk.command({ type: "draft.save", sessionId, expectedRevision: draft.revision, text, attachments: [] });
  await sdk.command({ type: "message.send", sessionId, expectedRevision: draft.revision + 1, delivery: "queue" });
}
const settled = (sdk: MoguriSdk, id: string) => waitFor(() => { const session = sdk.sessions.get(id); return session && !session.turnId && !session.queue.length && session.status === "completed" ? session : false; });

test("a prompt's links name a project by its own remotes, and never when several fit", async () => {
  const fixture = await setupFixture();
  try {
    const app = { id: "app", name: "app", path: await repository(join(fixture.home, "app"), { origin: "git@github.com:Generated/App.git" }) } as Project;
    const fork = { id: "fork", name: "fork", path: await repository(join(fixture.home, "fork"), { origin: "https://github.com/me/lib", upstream: "https://github.com/generated/lib.git" }) } as Project;
    const copy = { ...app, id: "copy" }, plain = { id: "plain", name: "plain", path: fixture.home } as Project;
    assert.deepEqual(projectRemotes(app.path), [{ name: "origin", identity: "github.com/generated/app" }]);
    assert.deepEqual(projectRemotes(plain.path), []);
    git(app.path, "worktree", "add", "-q", join(fixture.home, "linked"), "-b", "generated-linked");
    assert.deepEqual(projectRemotes(join(fixture.home, "linked")), projectRemotes(app.path));
    assert.deepEqual(linkedPaths("See (https://github.com/Generated/App/issues/72), then generated/lib#4. Not src/app or a/b/c#1."), ["github.com/generated/app/issues/72", "github.com/generated/lib"]);
    const find = (text: string, projects = [app, fork, plain]) => linkedProject(text, projects)?.id ?? null;
    assert.equal(find("Check if this can be done: https://github.com/generated/app/issues/72"), "app");
    assert.equal(find("generated/app#72"), "app");
    assert.equal(find("https://github.com/generated/lib/pull/4"), "fork", "another remote counts when no origin fits");
    assert.equal(find("https://github.com/generated/app-two/issues/1 and https://github.com/other/app"), null, "a longer name is another repository");
    assert.equal(find("https://github.com/generated/app/issues/1 or https://github.com/me/lib/issues/2"), null);
    assert.equal(find("https://github.com/generated/app", [app, copy]), null);
    assert.equal(find("no link here"), null);
  } finally { await fixture.close(); }
});

test("a chat whose prompt links to a project's repository moves there before its first turn", async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const projectId = (await sdk.projects.add(await repository(join(fixture.home, "generated-app"), { origin: "https://github.com/generated/app.git" }))).id!;
    const events = (id: string) => fixture.service.controller.events(0).filter((event) => event.session_id === id);
    const id = (await sdk.sessions.create(null, undefined, { modelId: fixture.modelId })).id!;
    await send(sdk, id, "Check if this can be done: https://github.com/generated/app/issues/72");
    const moved = await settled(sdk, id), workspace = sdk.getState().snapshot!.managedWorkspaces.find((value) => value.id === moved.workspaceId);
    assert.equal(moved.projectId, projectId); assert.equal(moved.homeRoot, undefined);
    assert.equal(moved.workspaceOrigin, "default-worktree"); assert.equal(workspace?.status, "ready"); assert.equal(workspace?.projectId, projectId);
    const order = events(id).map((event) => event.event_type).filter((type) => ["session.project_bound", "session.workspace_bound", "turn.started"].includes(type));
    assert.deepEqual(order, ["session.project_bound", "session.workspace_bound", "turn.started"], "nothing runs in Home first");
    assert.equal(events(id).find((event) => event.event_type === "turn.started")?.project_id, projectId);

    const configuration = sdk.settings.get()!;
    await sdk.settings.update({ ...configuration.values, workspace: { ...configuration.values.workspace, mode: "direct" } } as typeof configuration.values, configuration.revision);
    const direct = (await sdk.sessions.create(null, "Generated direct chat", { modelId: fixture.modelId })).id!;
    await send(sdk, direct, "generated/app#73");
    const folder = await settled(sdk, direct);
    assert.deepEqual([folder.projectId, folder.workspaceId, folder.workspaceOrigin], [projectId, null, "explicit-checkout"]);

    const home = (await sdk.sessions.create(null, "Generated Home chat", { modelId: fixture.modelId })).id!;
    await send(sdk, home, "Read https://github.com/generated/unknown/issues/1");
    assert.equal((await settled(sdk, home)).projectId, null, "an unknown repository keeps the chat in Home");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a chat that can't get its worktree says why and still answers in Home", async () => {
  const fixture = await setupFixture({ responseMode: "text" }), sdk = await new MoguriSdk(fixture.service.connection).ready(), errors: string[] = [], log = console.error;
  try {
    const path = await repository(join(fixture.home, "generated-app"), { origin: "https://github.com/generated/app.git" });
    await sdk.projects.add(path); git(path, "branch", "-m", "main", "generated-other");
    const id = (await sdk.sessions.create(null, "Generated chat", { modelId: fixture.modelId })).id!;
    console.error = (...values: unknown[]) => { errors.push(values.join(" ")); };
    await send(sdk, id, "https://github.com/generated/app/issues/72");
    const session = await settled(sdk, id);
    assert.equal(session.projectId, null); assert.ok(session.homeRoot);
    assert.equal(errors.filter((line) => line.includes("Moving a chat to the project its prompt links to was skipped")).length, 1);
  } finally { console.error = log; sdk.disconnect(); await fixture.close(); }
});
