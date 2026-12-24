import type { Project, Snapshot } from "../../protocol/src/index.ts";
import type { ManagedWorkspace, WorkspaceInspection } from "../../protocol/src/worktrees.ts";

export interface WorktreeCleanupEntry {
  workspace: ManagedWorkspace;
  projectName: string;
  /** `ready` loses nothing, `review` would delete the ignored files its reason names, `kept` can't be removed now. */
  state: "ready" | "review" | "kept";
  reason: string;
}
type CleanupSnapshot = Pick<Snapshot, "managedWorkspaces" | "sessions" | "projects">;

/** Worktrees a cleanup can look at, for one project or all of them. */
export function cleanupWorktrees(snapshot: CleanupSnapshot, projectId?: string): ManagedWorkspace[] {
  return snapshot.managedWorkspaces.filter((workspace) => workspace.status !== "removed" && (!projectId || workspace.projectId === projectId));
}

/** What the snapshot alone rules out, or null when the worktree itself needs a look. */
export function worktreeInUse(snapshot: CleanupSnapshot, workspace: ManagedWorkspace): string | null {
  const session = snapshot.sessions.find((session) => session.workspaceId === workspace.id || session.repositories?.some((binding) => binding.workspaceId === workspace.id));
  if (session) return `Used by ${session.status === "archived" ? "the archived chat" : "the chat"} "${session.title}". Delete that chat first.`;
  if (workspace.status === "creating" || workspace.status === "removing") return `Still ${workspace.status}.`;
  return null;
}

/** A missing folder and a branch switched inside the worktree are safe: reconciling records what already happened. */
export const needsReconcile = (inspection: WorkspaceInspection): boolean => !inspection.exists && !inspection.registered || Boolean(inspection.switched);

export function cleanupEntry(workspace: ManagedWorkspace, project: Pick<Project, "name"> | undefined, inspection: WorkspaceInspection): WorktreeCleanupEntry {
  const entry = { workspace, projectName: project?.name ?? "Unknown project" };
  if (!inspection.exists && !inspection.registered) return { ...entry, state: "ready", reason: "Its folder is already gone. Only the record is cleared." };
  if (inspection.status) {
    const files = inspection.status.split("\n").length;
    return { ...entry, state: "kept", reason: `${files} uncommitted file${files === 1 ? "" : "s"}. Commit or discard the changes first.` };
  }
  if (inspection.diagnostic && !inspection.switched || workspace.status !== "ready") {
    return { ...entry, state: "kept", reason: inspection.diagnostic ?? workspace.diagnostic ?? "Inspect and reconcile it in the project's settings first." };
  }
  const ignored = inspection.ignored ?? [];
  if (ignored.length) return { ...entry, state: "review", reason: `Also deletes files Git ignores: ${ignored.slice(0, 3).join(", ")}${ignored.length > 3 ? ` and ${ignored.length - 3} more` : ""}.` };
  return { ...entry, state: "ready", reason: "No uncommitted changes." };
}
