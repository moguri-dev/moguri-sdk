import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Session, Snapshot } from "../packages/protocol/src/index.ts";
import { artifactLibrary } from "../apps/service/src/artifact-library.ts";

const at = (iso: string) => new Date(iso);
async function file(path: string, modified: string) { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, "generated"); await utimes(path, at(modified), at(modified)); }
const session = (id: string, extra: Record<string, unknown> = {}) => ({ id, projectId: "project", controls: { env: "Local" }, createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-03T00:00:00.000Z",
  messages: [], ...extra }) as unknown as Session;
const call = (name: string, argumentsValue: Record<string, unknown>) => ({ role: "assistant", toolCalls: [{ id: "generated", name, arguments: argumentsValue }] });

test("the artifact library lists only files a session made, and reports a missing folder only for a session that still uses it", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-artifact-library-"))), project = join(directory, "project");
  const owned = join(directory, "worktrees", "owned"), orphan = join(directory, "worktrees", "orphan"), gone = join(directory, "worktrees", "gone"), lost = join(directory, "worktrees", "lost");
  try {
    await file(join(project, "dist", "before-any-session.dmg"), "2026-01-01T00:00:00.000Z");
    await file(join(project, "dist", "during-checkout-session.dmg"), "2026-01-02T12:00:00.000Z");
    await file(join(project, "dist", "after-every-session.dmg"), "2026-01-05T00:00:00.000Z");
    await file(join(project, "docs", "written-by-harness.pdf"), "2026-01-02T13:00:00.000Z");
    await file(join(project, "docs", "written-by-nobody.pdf"), "2026-01-02T13:00:00.000Z");
    await file(join(owned, "dist", "worktree-build.zip"), "2026-01-01T00:00:00.000Z");
    await file(join(orphan, "dist", "deleted-session-build.zip"), "2026-01-02T12:00:00.000Z");
    const sessions = [
      session("checkout", { messages: [call("Write", { file_path: join(project, "docs", "written-by-harness.pdf") }), call("Edit", { file_path: join(directory, "outside.pdf") })] }),
      session("worktree", { workspaceId: "owned" }), session("lost", { workspaceId: "lost" }),
    ];
    const roots = new Map([["checkout", project], ["worktree", owned]]);
    const snapshot = { projects: [{ id: "project", path: project }], sessions, managedWorkspaces: [
      { id: "owned", projectId: "project", status: "ready", path: owned }, { id: "orphan", projectId: "project", status: "ready", path: orphan },
      { id: "gone", projectId: "project", status: "ready", path: gone }, { id: "lost", projectId: "project", status: "ready", path: lost }] } as unknown as Snapshot;
    const library = await artifactLibrary({ snapshot: () => snapshot, sessionRoot: (value) => roots.get(value.id) ?? null }, "project", new AbortController().signal);
    assert.deepEqual(library.files.map((entry) => [entry.relativePath, entry.sessionId, entry.origin]).sort(), [
      ["dist/during-checkout-session.dmg", "checkout", "output"], ["dist/worktree-build.zip", "worktree", "output"], ["docs/written-by-harness.pdf", "checkout", "agent"]]);
    assert.ok(library.files.every((entry) => entry.sessionId), "every listed file has its chat");
    assert.deepEqual(library.roots.map((root) => [root.path, root.sessionId, root.status]), [[project, null, "scanned"], [owned, "worktree", "scanned"], [lost, "lost", "missing"]],
      "a worktree without a session is neither scanned nor reported");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
