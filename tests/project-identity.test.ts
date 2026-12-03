import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { existingProjectFor } from "../apps/service/src/project-identity.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
function repository(path: string, origin?: string) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  if (origin) git(path, "remote", "add", "origin", origin);
}

test("a second checkout, worktree or same path of a registered repository reuses its project instead of a numbered copy", () => {
  const root = mkdtempSync(join(tmpdir(), "moguri-project-identity-"));
  try {
    const original = join(root, "a", "generated-tui"), clone = join(root, "b", "generated-tui"), other = join(root, "c", "generated-tui");
    repository(original, "https://github.invalid/generated/generated-tui.git");
    repository(clone, "https://github.invalid/generated/generated-tui");
    repository(other, "https://github.invalid/generated/unrelated");
    git(original, "-c", "user.email=generated@example.invalid", "-c", "user.name=Generated", "commit", "-q", "--allow-empty", "-m", "generated");
    const worktree = join(root, "worktrees", "generated-tui");
    git(original, "worktree", "add", "-q", worktree);
    const projects = [{ id: "generated-project", name: "generated-tui", path: original }];
    assert.equal(existingProjectFor(projects, original)?.id, "generated-project");
    assert.equal(existingProjectFor(projects, clone)?.id, "generated-project");
    assert.equal(existingProjectFor(projects, worktree)?.id, "generated-project");
    assert.equal(existingProjectFor(projects, other), undefined);
    assert.equal(existingProjectFor([{ ...projects[0]!, workspaceFolderId: "generated-folder" }], clone), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
