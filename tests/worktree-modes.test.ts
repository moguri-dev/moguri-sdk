import assert from "node:assert/strict";
import test from "node:test";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture } from "./fixture.ts";
import { initializeGeneratedRepository } from "./fixtures/git-project.ts";

test("new sessions work in a home worktree by default, inside the repository or directly on it when the user chooses so", async () => {
  const f = await setupFixture({ platform: { worktreesHome: undefined } }), home = join(dirname(f.project), "generated-worktrees");
  const git = initializeGeneratedRepository(f.project), sdk = await new MoguriSdk(f.service.connection).ready();
  try {
    const projectId = f.session().projectId, project = await realpath(f.project);
    const mode = async (workspace: NonNullable<NonNullable<ReturnType<typeof sdk.settings.get>>["values"]["workspace"]>) => {
      const settings = sdk.settings.get()!;
      await sdk.settings.update({ ...settings.values, workspace }, settings.revision);
    };
    const create = async (title: string) => {
      const created = await sdk.sessions.create(projectId, title, { modelId: f.modelId }), session = sdk.sessions.get(created.id!)!;
      return { session, workspace: session.workspaceId ? await sdk.workspaces.wait(session.workspaceId) : null };
    };
    await assert.rejects(mode({ worktreesFolder: "relative/folder" }), /absolute/);

    await mode({ worktreesFolder: home });
    const first = await create("Generated home topic");
    assert.equal(first.workspace?.status, "ready");
    assert.equal(dirname(first.workspace!.path), join(await realpath(home), basename(project)));
    assert.match(basename(first.workspace!.path), /^wt-[a-z0-9-]*generated-home-topic/);
    assert.deepEqual(first.workspace!.placement, { kind: "home", parent: dirname(first.workspace!.path) });
    assert.equal(await readFile(join(first.workspace!.path, "fixture.txt"), "utf8"), "generated original\n");

    await mode({ mode: "repository" });
    const second = await create("Generated repository topic");
    assert.equal(second.workspace?.status, "ready");
    assert.equal(dirname(second.workspace!.path), join(project, ".moguri", "worktrees"));
    assert.equal(second.workspace!.placement?.kind, "repository");
    assert.match(await readFile(join(second.workspace!.path, ".gitignore"), "utf8"), /^\.moguri\/$/m);
    assert.equal(git(["status", "--porcelain"]), "");

    await mode({ mode: "direct" });
    const third = await create("Generated direct topic");
    assert.equal(third.workspace, null);
    assert.equal(third.session.workspaceOrigin, "explicit-checkout");
  } finally { sdk.disconnect(); await f.close(); }
});
