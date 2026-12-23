import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { ExtraWorktrees, extraWorktreeDenial, extraWorktreeRoot, worktreeAddTargets } from "../apps/service/src/extra-worktrees.ts";
import { authorizeTool } from "../apps/service/src/permissions.ts";
import { defaultSettings } from "../packages/protocol/src/index.ts";
import { posixPaths } from "./fixtures/windows.ts";
import { slashed } from "../packages/client/src/host-paths.ts";

const env = { HOME: "/home/generated" };

test("a session may create its own worktree only at <root>/<repository>/wt-<topic>", posixPaths, () => {
  assert.equal(extraWorktreeRoot(env), "/home/generated/.moguri/worktrees");
  assert.equal(extraWorktreeRoot({ ...env, MOGURI_WORKTREES_DIR: "/data/generated-trees" }), "/data/generated-trees");
  for (const allowed of [
    "git worktree add /home/generated/.moguri/worktrees/sample/wt-nodegyp -b fix/nodegyp",
    "git -C /work/sample worktree add -b topic \"$HOME/.moguri/worktrees/sample/wt-topic\" origin/main",
    "mkdir -p ~/.moguri/worktrees/sample && git worktree add ~/.moguri/worktrees/sample/wt-a && git status",
    "git worktree list", "git worktree remove /work/sample-wt-old", "echo worktree add ../x",
  ]) assert.equal(extraWorktreeDenial(allowed, env), null, allowed);
  for (const refused of [
    "git worktree add ../sample-wt-nodegyp -b fix/nodegyp",
    "git worktree add /work/sample-wt-nodegyp",
    "cd /work/sample && git worktree add --detach /work/.moguri/sample-wt-x HEAD",
    "git worktree add \"$TARGET\"",
    "git worktree add $(mktemp -d)",
    "git worktree add /home/generated/.moguri/worktrees/sample/topic",
    "git worktree add /home/generated/.moguri/worktrees/wt-topic",
    "git worktree add /home/generated/.moguri/worktrees/sample/wt-a/../../../escape/wt-b",
    "bash -c 'git worktree add /work/sample-wt-x'",
    "git worktree add /home/generated/.moguri/worktrees/sample/wt-a\ngit worktree add /work/other",
  ]) assert.match(extraWorktreeDenial(refused, env) ?? "", /\.moguri\/worktrees\/<repository>\/wt-<topic>/, refused);
  assert.equal(extraWorktreeDenial("git worktree add /data/trees/sample/wt-a", env, { worktreesFolder: "/data/trees" }), null);
  assert.match(extraWorktreeDenial("git worktree add /home/generated/.moguri/worktrees/sample/wt-a", env, { worktreesFolder: "/data/trees" }) ?? "", /\/data\/trees/);
  assert.equal(extraWorktreeDenial("git worktree add /work/sample/.moguri/worktrees/wt-a", env, { mode: "repository" }), null);
  assert.match(extraWorktreeDenial("git worktree add /work/sample/.moguri/worktrees/wt-a", env, { mode: "home" }) ?? "", /wt-<topic>/);
  assert.deepEqual(worktreeAddTargets("git worktree add ~/.moguri/worktrees/sample/wt-a", env), ["/home/generated/.moguri/worktrees/sample/wt-a"]);
});

test("a misplaced worktree is denied by policy even with automatic approvals, and never asks", () => {
  const settings = defaultSettings(), call = { id: "call-1", name: "run_command", arguments: { command: "git worktree add ../sample-wt-nodegyp" } };
  const context = { sessionId: "session-1", projectId: "project-1", env: "Local" as const, autonomy: "Autopilot" as const, automaticApprovals: true };
  const denied = authorizeTool(settings, call, "/work/sample", context);
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /wt-<topic>/);
  assert.equal(authorizeTool(settings, { ...call, arguments: { command: "git worktree list" } }, "/work/sample", context).decision, "allow");
});

test("ending a session removes its own clean extra worktrees and keeps ones with uncommitted work", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "moguri-extra-worktrees-"))), home = join(base, "home"), repo = join(base, "sample");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "file.txt"), "generated\n"); git(repo, "add", "."); git(repo, "commit", "-qm", "Generated base");
    const local = { HOME: home }, root = extraWorktreeRoot(local), clean = join(root, "sample", "wt-clean"), dirty = join(root, "sample", "wt-dirty"), other = join(root, "sample", "wt-other");
    const worktrees = new ExtraWorktrees(local, () => undefined);
    for (const [session, path] of [["session-a", clean], ["session-a", dirty], ["session-b", other]] as const) {
      const command = `git worktree add ${slashed(path)} -b ${basename(path)}`;
      worktrees.note(session, command); git(repo, ...command.split(" ").slice(1));
    }
    worktrees.note("session-a", "git worktree add /elsewhere/wt-x");
    writeFileSync(join(dirty, "unsaved.txt"), "generated uncommitted work\n");
    assert.deepEqual(await worktrees.cleanup("session-a"), { removed: [clean], kept: [dirty] });
    assert.equal(existsSync(clean), false);
    assert.equal(existsSync(dirty), true);
    assert.equal(existsSync(other), true);
    assert.doesNotMatch(git(repo, "worktree", "list").toString(), /wt-clean/);
    rmSync(join(dirty, "unsaved.txt"));
    assert.deepEqual(await worktrees.cleanup("session-a"), { removed: [dirty], kept: [] });
    assert.deepEqual(await worktrees.cleanup("session-a"), { removed: [], kept: [] });
    assert.deepEqual(await worktrees.sweep(14), []);
    assert.deepEqual(await worktrees.sweep(0, Date.now() + 30 * 86_400_000), []);
    assert.deepEqual(await worktrees.sweep(14, Date.now() + 30 * 86_400_000), [other]);
    assert.equal(existsSync(other), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
