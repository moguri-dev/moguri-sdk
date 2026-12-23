import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { ManagedWorkspaces } from "../apps/service/src/managed-workspaces.ts";
import { startService } from "../apps/service/src/server.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { insideHostPath } from "../packages/protocol/src/core.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
const initRepository = (path: string) => { git(path, "init", "-q", "-b", "main"); git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated base"); };

test("group member folders are path-safe and unique without case collisions", () => {
  assert.deepEqual(ManagedWorkspaces.groupFolders(["api", "API", "web app", "../escape", "api"]), ["api", "API-2", "web-app", "escape", "api-3"]);
});

test("a Local group chat gets one worktree per Git member in one Moguri folder, whatever each member's mode, and survives a restart", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  let restarted: Awaited<ReturnType<typeof startService>> | undefined, client: MoguriSdk | undefined;
  try {
    const first = fixture.session().projectId!, secondPath = join(fixture.directory, "generated-second");
    await mkdir(secondPath); await writeFile(join(secondPath, "second.txt"), "Generated second source.");
    initRepository(fixture.project); initRepository(secondPath);
    const second = (await sdk.projects.add(secondPath)).id!;
    // An explicit Original checkout choice on a member no longer blocks a group chat.
    const configuration = (await sdk.projects.configuration(first)).configuration;
    await sdk.projects.configure(first, { ...configuration.values, repo: { ...configuration.values.repo, workspaceMode: "checkout" } }, configuration.revision);
    const revision = (id: string) => fixture.service.controller.snapshot().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
    const group = await sdk.projects.group("Generated cross-repo group", [{ projectId: first, revision: revision(first) }, { projectId: second, revision: revision(second) }]);
    const created = await sdk.sessions.createFolder(group.id!, "Generated cross-repo work", { autonomy: "Autopilot" });
    const session = fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    assert.ok(session.groupRoot, "the chat captured its own group folder");
    assert.deepEqual(session.repositories?.map((binding) => binding.projectId), [first, second]);
    const workspaces = fixture.service.controller.snapshot().managedWorkspaces;
    for (const binding of session.repositories!) {
      const workspace = workspaces.find((value) => value.id === binding.workspaceId)!;
      assert.deepEqual([workspace.status, workspace.group?.sessionId, workspace.path, insideHostPath(binding.root.root, session.groupRoot!.root)],
        ["ready", session.id, binding.root.root, true]);
      assert.notEqual(workspace.branch, "main");
    }
    const tool = (await sdk.tools.catalog(created.id!, "write_file")).tools.find((value) => value.name === "write_file")!;
    const request = await sdk.tools.execute(created.id!, tool.name, { repository: second, path: "generated-group.txt", text: "Generated worktree edit.", expectedDigest: "absent" }, tool.schemaDigest);
    assert.equal((await sdk.jobs.wait(request.id!)).status, "completed");
    const secondRoot = session.repositories!.find((binding) => binding.projectId === second)!.root.root;
    assert.equal(await readFile(join(secondRoot, "generated-group.txt"), "utf8"), "Generated worktree edit.");
    assert.equal(existsSync(join(secondPath, "generated-group.txt")), false, "the original checkout is untouched");
    assert.deepEqual([git(secondPath, "status", "--porcelain").trim(), git(secondPath, "branch", "--show-current").trim()], ["", "main"]);
    assert.deepEqual([git(fixture.project, "status", "--porcelain").trim(), git(fixture.project, "branch", "--show-current").trim()], ["", "main"]);
    const bound = workspaces.find((value) => value.id === session.repositories![1]!.workspaceId)!;
    await assert.rejects(() => sdk.command({ type: "workspace.remove", workspaceId: bound.id, expectedRevision: bound.revision, confirm: true }), /sessions|bound|dirty/i);

    const current = fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    await assert.rejects(() => sdk.sessions.configure(created.id!, { ...current.controls, env: "Sandbox" }, current.revision), { code: "repository_env" });
    sdk.disconnect(); await fixture.service.close();
    restarted = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey });
    client = await new MoguriSdk(restarted.connection).ready();
    const retained = client.getState().snapshot!.sessions.find((value) => value.id === created.id)!;
    assert.deepEqual([retained.groupRoot, retained.repositories], [session.groupRoot, session.repositories]);
    assert.ok((await client.workspaces.files(retained.id, ".", second)).entries.includes("generated-group.txt"));
    assert.ok((await client.workspaces.files(retained.id, ".", first)).entries.includes("fixture.txt"));
    assert.equal(fixture.requests.length, 0);
  } finally { client?.disconnect(); sdk.disconnect(); await restarted?.close(); await fixture.close(); }
});

test("a group whose Git member can't get a worktree starts nothing, names the member and keeps the original checkout", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const first = fixture.session().projectId!, secondPath = join(fixture.directory, "generated-unborn");
    await mkdir(secondPath); await writeFile(join(secondPath, "second.txt"), "Generated unborn source.");
    initRepository(fixture.project); git(secondPath, "init", "-q", "-b", "main");
    const second = (await sdk.projects.add(secondPath)).id!;
    const revision = (id: string) => fixture.service.controller.snapshot().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
    const group = await sdk.projects.group("Generated failing group", [{ projectId: first, revision: revision(first) }, { projectId: second, revision: revision(second) }]);
    const sessions = fixture.service.controller.snapshot().sessions.length;
    await assert.rejects(() => sdk.sessions.createFolder(group.id!, "Generated failing work"), (error: Error & { code?: string }) =>
      error.code === "workspace_group_member" && error.message.includes("generated-unborn"));
    assert.equal(fixture.service.controller.snapshot().sessions.length, sessions);
    const retained = fixture.service.controller.snapshot().managedWorkspaces.filter((value) => value.group);
    assert.ok(retained.every((value) => ["ready", "partial"].includes(value.status)), "prepared and partial members stay visible");
    assert.equal(git(secondPath, "status", "--porcelain").trim(), "?? second.txt");
  } finally { sdk.disconnect(); await fixture.close(); }
});

const twoMemberGroup = async (fixture: Awaited<ReturnType<typeof setupFixture>>, sdk: MoguriSdk, options: { secondGit?: boolean; remote?: string } = {}) => {
  const first = fixture.session().projectId!, secondPath = join(fixture.directory, "generated-member");
  await mkdir(secondPath); await writeFile(join(secondPath, "member.txt"), "Generated member source.");
  initRepository(fixture.project);
  if (options.secondGit !== false) initRepository(secondPath);
  if (options.remote) { git(fixture.project, "remote", "add", "origin", options.remote); git(fixture.project, "push", "-q", "origin", "main"); }
  const second = (await sdk.projects.add(secondPath)).id!;
  const revision = (id: string) => fixture.service.controller.snapshot().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
  const group = await sdk.projects.group("Generated readiness group", [{ projectId: first, revision: revision(first) }, { projectId: second, revision: revision(second) }]);
  return { first, second, secondPath, folderId: group.id! };
};

test("a lazy group chat prepares only the repositories a prompt names, or every one when nothing is named yet", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const { first, second, secondPath, folderId } = await twoMemberGroup(fixture, sdk);
    const name = (id: string) => fixture.service.controller.snapshot().projects.find((value) => value.id === id)!.name;
    const session = (id: string) => fixture.service.controller.snapshot().sessions.find((value) => value.id === id)!;
    const idle = (id: string) => waitFor(() => !session(id).turnId && !session(id).queue.length);
    const named = (await sdk.sessions.createFolder(folderId, "Generated lazy work", { modelId: fixture.modelId }, { lazyRepositories: true })).id!;
    const created = session(named);
    assert.ok(created.groupRoot, "the chat has its own folder");
    assert.deepEqual([created.repositories, created.pendingRepositories?.map((member) => member.projectId)], [[], [first, second]]);
    assert.equal(fixture.service.controller.snapshot().managedWorkspaces.some((workspace) => workspace.group?.sessionId === named), false, "no worktree before a prompt");

    await sdk.prompts.add(named, `Generated task for the ${name(second)} repo.`);
    await idle(named);
    const prepared = session(named);
    assert.deepEqual([prepared.repositories?.map((binding) => binding.projectId), prepared.pendingRepositories?.map((member) => member.projectId)], [[second], [first]]);
    assert.ok(insideHostPath(prepared.repositories![0]!.root.root, prepared.groupRoot!.root));
    assert.ok((await sdk.workspaces.files(named, ".", second)).entries.includes("member.txt"));
    assert.deepEqual([git(secondPath, "status", "--porcelain").trim(), git(secondPath, "branch", "--show-current").trim()], ["", "main"]);

    await sdk.prompts.add(named, "Generated follow-up that names nothing.");
    await idle(named);
    assert.deepEqual(session(named).repositories?.map((binding) => binding.projectId), [second], "a later unnamed prompt prepares nothing more");
    await sdk.sessions.addRepository(named, first, session(named).revision);
    assert.deepEqual([session(named).repositories?.map((binding) => binding.projectId), session(named).pendingRepositories], [[second, first], undefined]);

    const unnamed = (await sdk.sessions.createFolder(folderId, "Generated lazy fallback", { modelId: fixture.modelId }, { lazyRepositories: true })).id!;
    await sdk.prompts.add(unnamed, "Generated first prompt that names nothing.");
    await idle(unnamed);
    assert.deepEqual([session(unnamed).repositories?.map((binding) => binding.projectId), session(unnamed).pendingRepositories], [[first, second], undefined]);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("the group readiness check names a non-Git member an agent harness can't reach, and reports every member's workspace", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const { first, second, folderId } = await twoMemberGroup(fixture, sdk, { secondGit: false });
    const own = await sdk.projects.groupReadiness(folderId);
    assert.deepEqual(own.members.map((member) => [member.projectId, member.workspace]), [[first, "worktree"], [second, "original"]]);
    assert.equal(own.blockers.some((blocker) => blocker.projectId !== null), false);
    const harness = await sdk.projects.groupReadiness(folderId, { modelId: "codex-agent.generated" });
    assert.equal(harness.ready, false);
    const member = harness.blockers.find((blocker) => blocker.projectId === second)!;
    assert.equal(member.code, "codex_agent_session");
    assert.match(member.message, /generated-member isn't a Git repository/);
    assert.equal((await sdk.projects.groupReadiness("generated-missing-folder")).blockers[0]?.code, "project_folder");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a repository added to an idle group chat gets its own worktree in the chat's folder and the original stays untouched", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const { first, second, folderId } = await twoMemberGroup(fixture, sdk), addedPath = join(fixture.directory, "generated-added");
    await mkdir(addedPath); await writeFile(join(addedPath, "added.txt"), "Generated added source.");
    initRepository(addedPath);
    const added = (await sdk.projects.add(addedPath)).id!;
    const created = await sdk.sessions.createFolder(folderId, "Generated growing work");
    const session = () => fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    const before = session();
    await sdk.sessions.addRepository(created.id!, added, before.revision);
    const after = session();
    assert.deepEqual(after.repositories?.map((binding) => binding.projectId), [first, second, added]);
    assert.deepEqual(after.repositories!.slice(0, 2), before.repositories, "earlier members are untouched");
    const binding = after.repositories![2]!;
    assert.ok(binding.workspaceId && insideHostPath(binding.root.root, after.groupRoot!.root));
    assert.ok((await sdk.workspaces.files(created.id!, ".", added)).entries.includes("added.txt"));
    assert.deepEqual([git(addedPath, "status", "--porcelain").trim(), git(addedPath, "branch", "--show-current").trim()], ["", "main"]);
    await assert.rejects(() => sdk.sessions.addRepository(created.id!, added, session().revision), { code: "repository_scope" });
    await assert.rejects(() => sdk.sessions.addRepository(created.id!, added, before.revision), { code: "revision_conflict" });
    // A plain project chat has no group folder to grow.
    await assert.rejects(() => sdk.sessions.addRepository(fixture.sessionId, added), { code: "repository_scope" });
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("an agent harness command in a group chat is checked as every member, not refused for lacking a repository", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const { folderId } = await twoMemberGroup(fixture, sdk);
    const created = await sdk.sessions.createFolder(folderId, "Generated harness command work", { autonomy: "Autopilot" });
    const session = fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    const controller = fixture.service.controller as unknown as { agentAuthorization(session: unknown, call: unknown, root: string, readOnly: boolean): { decision: string; reason: string } };
    for (const call of [{ id: "generated-bash", name: "Bash", arguments: { command: "git status" }, harness: "claude-agent" },
      { id: "generated-grep", name: "Grep", arguments: { pattern: "Generated" }, harness: "claude-agent" }]) {
      const decision = controller.agentAuthorization(session, call, session.groupRoot!.root, false);
      assert.doesNotMatch(decision.reason, /explicit repository/);
      assert.notEqual(decision.decision, "deny", decision.reason);
    }
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("archiving a group chat applies worktree cleanup to every member and keeps unpushed work", async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const { folderId } = await twoMemberGroup(fixture, sdk);
    const created = await sdk.sessions.createFolder(folderId, "Generated archived group");
    const session = fixture.service.controller.snapshot().sessions.find((value) => value.id === created.id)!;
    await sdk.command({ type: "session.archive", sessionId: created.id! });
    const workspace = (id: string) => fixture.service.controller.snapshot().managedWorkspaces.find((value) => value.id === id)!;
    const ids = session.repositories!.map((binding) => binding.workspaceId!);
    await waitFor(() => ids.every((id) => workspace(id).cleanup), 20_000);
    for (const id of ids) {
      assert.equal(workspace(id).status, "ready");
      assert.equal(workspace(id).cleanup?.outcome, "kept");
      assert.doesNotMatch(workspace(id).cleanup!.reason, /No archived session owns/);
    }
  } finally { sdk.disconnect(); await fixture.close(); }
});
