import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { ManagedWorkspaces } from "../apps/service/src/managed-workspaces.ts";
import { startService } from "../apps/service/src/server.ts";
import { setupFixture } from "./fixture.ts";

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
      assert.deepEqual([workspace.status, workspace.group?.sessionId, workspace.path, binding.root.root.startsWith(`${session.groupRoot!.root}/`)],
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
