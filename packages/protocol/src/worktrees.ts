import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const path = Type.String({ minLength: 1, maxLength: 4096 });
const revision = Type.Integer({ minimum: 0 });
export interface ManagedWorkspace {
  id: string; projectId: string; path: string; branch: string; baseCommit: string; gitCommonDir: string;
  status: "creating" | "ready" | "removing" | "partial" | "removed";
  revision: number; createdAt: string; jobId: string | null; diagnostic: string | null;
  identity: { device: string; inode: string } | null;
  changeSetId: string;
  /** Protocol 112: set when the worktree lives on Moguri's virtual disk instead of the profile state folder. */
  volume?: { kind: "virtual-disk"; diskId: string };
  /** Protocol 112: an archived session's clean, pushed worktree was removed; restoring recreates it from here. */
  parked?: ParkedWorkspace | null;
  /** Protocol 112: the latest archive or disk-pressure cleanup decision, shown to the user. */
  cleanup?: { outcome: "removed" | "kept"; reason: string; at: string } | null;
  /**
   * Protocol 131 (D97): a member worktree of a group chat. It lives at `<state>/groups/<sessionId>/<folder>`, beside the chat's other
   * members, instead of `<state>/worktrees/<projectId>/<id>`.
   */
  group?: { sessionId: string; folder: string };
  /**
   * Protocol 132 (D99): the worktree lives at `<parent>/<its own folder name>` instead of the profile state folder: `home` under the
   * user's worktrees folder (`<folder>/<repository>`), `repository` inside the repository (`<repository>/.moguri/worktrees`).
   */
  placement?: { kind: "home" | "repository"; parent: string };
}
export interface ParkedWorkspace {
  branch: string; head: string; remoteRef: string; remote: string | null; remoteBranch: string | null;
  branchDeleted: boolean; reason: "archive" | "disk-pressure"; at: string;
}
export interface ChangeSet {
  id: string; projectId: string; workspaceId: string; branch: string; baseCommit: string;
  issueId: string | null; prUrl: string | null; createdAt: string;
}
export interface WorkspaceInspection {
  workspace: ManagedWorkspace; registered: boolean; locked: boolean; exists: boolean; canonical: boolean;
  branch: string | null; head: string | null; status: string | null; diagnostic: string | null;
  /** D120: only the branch changed, so reconciling adopts it. */
  switched?: boolean;
  /** D120: ignored files that may not be rebuildable, like `.env`. Removing the worktree deletes them. Only `workspace.inspect` reads them. */
  ignored?: string[];
}
export interface GitWorkspaceRegistration { path: string; branch: string | null; head: string | null; locked: boolean; managedId: string | null }
export const ManagedWorkspaceCommandSchema = Type.Union([
  object({ type: Type.Literal("workspace.create"), projectId: id, branch: Type.String({ minLength: 1, maxLength: 200 }), baseRef: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), issueId: Type.Optional(id), prUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })) }),
  object({ type: Type.Literal("workspace.remove"), workspaceId: id, expectedRevision: revision, confirm: Type.Literal(true) }),
  object({ type: Type.Literal("workspace.reconcile"), workspaceId: id, expectedRevision: revision }),
  object({ type: Type.Literal("session.workspace"), sessionId: id, workspaceId: Type.Union([id, Type.Null()]), expectedRevision: revision }),
]);
export type ManagedWorkspaceCommand = Static<typeof ManagedWorkspaceCommandSchema>;
export const isManagedWorkspaceCommand = (value: unknown): value is ManagedWorkspaceCommand => Value.Check(ManagedWorkspaceCommandSchema, value);
export const ManagedWorkspaceQuerySchema = Type.Union([
  object({ type: Type.Literal("workspace.discover"), projectId: id }),
  object({ type: Type.Literal("workspace.inspect"), workspaceId: id }),
  object({ type: Type.Literal("session.git"), sessionId: id, diff: Type.Boolean(), repository: Type.Optional(id) }),
  object({ type: Type.Literal("session.files"), sessionId: id, path, repository: Type.Optional(id) }),
  object({ type: Type.Literal("session.file"), sessionId: id, path, repository: Type.Optional(id) }),
  /** Protocol 132 (D99): an image or video file of the session's Local workspace, for clients to show media a model refers to in its reply. */
  object({ type: Type.Literal("session.media"), sessionId: id, path, repository: Type.Optional(id) }),
]);
export type ManagedWorkspaceQuery = Static<typeof ManagedWorkspaceQuerySchema>;
export const isManagedWorkspaceQuery = (value: unknown): value is ManagedWorkspaceQuery => Value.Check(ManagedWorkspaceQuerySchema, value);
export type ManagedWorkspaceResponse =
  | { type: "workspace.discover"; registrations: GitWorkspaceRegistration[] }
  | { type: "workspace.inspect"; inspection: WorkspaceInspection }
  | { type: "session.git"; branch: string; repository: string | null; status: string; diff: string; unpushed?: number | null }
  | { type: "session.files"; path: string; entries: string[] }
  | { type: "session.file"; path: string; text: string; digest: string; bytes: number }
  | { type: "session.media"; path: string; mimeType: string; data: string; bytes: number };
/** Media a reply may show inline, by file extension. */
export const SESSION_MEDIA_TYPES: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
export const SESSION_MEDIA_MAX_BYTES = 24 * 1024 * 1024;
export const sessionMediaType = (path: string): string | null => SESSION_MEDIA_TYPES[path.split(".").at(-1)?.toLowerCase() ?? ""] ?? null;
