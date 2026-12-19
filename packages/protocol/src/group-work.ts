import { Type, type Static, type TSchema } from "typebox";
import type { Session, Snapshot } from "./index.ts";
import type { PullRequestLink } from "./workspace.ts";

/** Protocol 135 (D111): draft pull requests for the changed repositories of a group chat, and a session that coordinates its project group. */
const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const title = Type.String({ minLength: 1, maxLength: 256 }), body = Type.String({ maxLength: 60_000 });

/**
 * `ready`: commits that no pull request has yet. `open`: an open pull request exists. `uncommitted`: changes that still need a commit.
 * `unchanged`: nothing to publish. `unavailable`: this repository can't get a pull request from here, see `reason`.
 */
export type GroupRepositoryState = "ready" | "open" | "uncommitted" | "unchanged" | "unavailable";
export interface GroupRepositoryPr {
  projectId: string; name: string; workspaceId: string | null; branch: string | null; head: string | null;
  /** Commits on this branch that are on neither its starting point nor the remote's default branch. */
  commits: number;
  state: GroupRepositoryState; reason: string | null;
  /** The GitHub repository and the branch the pull request targets; null until a changed repository was looked up. */
  repository: string | null; base: string | null;
  /** True when the open pull request doesn't have the newest commit yet. */
  behind: boolean;
  pullRequest: PullRequestLink | null;
}
export type GroupPrOutcome = { projectId: string; name: string; url: string | null; result: "opened" | "updated" | "current" | "unchanged" | "failed"; reason: string | null };

export const GroupPrsQuerySchema = object({ type: Type.Literal("session.group_prs"), sessionId: id });
export type GroupPrsQuery = Static<typeof GroupPrsQuerySchema>;
export type GroupPrsResponse = { type: "session.group_prs"; repositories: GroupRepositoryPr[] };

const repositories = Type.Array(object({ repository: id, title: Type.Optional(title), body: Type.Optional(body) }), { minItems: 1, maxItems: 50 });
/** The agent's and the user's input: one title and body for all, or a repository's own. Without `repositories`, every changed repository. */
export const OpenPullRequestsSchema = object({ title, body, repositories: Type.Optional(repositories) });
export type OpenPullRequestsInput = Static<typeof OpenPullRequestsSchema>;
export const GroupWorkCommandSchema = Type.Union([
  object({ type: Type.Literal("session.group_prs.open"), sessionId: id, expectedRevision: Type.Integer({ minimum: 0 }), input: OpenPullRequestsSchema, confirm: Type.Literal(true) }),
  /** User only. An orchestrator reads its project group's other chats and sends them work; it can't stop them or answer for the user. */
  object({ type: Type.Literal("session.orchestrator"), sessionId: id, expectedRevision: Type.Integer({ minimum: 0 }), enabled: Type.Boolean() }),
]);
export type GroupWorkCommand = Static<typeof GroupWorkCommandSchema>;
export const OPEN_PULL_REQUESTS_DESCRIPTION = "Open one draft pull request for each repository of this group chat that has commits, and link the related pull requests to each other. Commit your work in every changed repository first. Moguri pushes each branch; repositories without commits get no pull request, and one that already has a pull request only gets the new commits. title and body apply to every repository; repositories limits the call to some of them and can give each its own title and body. Returns the result for each repository.";

export const SessionOrchestratorSchema = object({ projectFolderId: id, at: Type.String({ minLength: 1, maxLength: 64 }) });
export type SessionOrchestrator = Static<typeof SessionOrchestratorSchema>;
type GroupSources = Pick<Snapshot, "projectConfigurations">;
/** The project group a chat belongs to: its own for a group chat, its project's otherwise. */
export function sessionProjectFolder(session: Pick<Session, "projectId" | "projectFolderId">, snapshot: GroupSources): string | null {
  return session.projectFolderId ?? (session.projectId ? snapshot.projectConfigurations.find((value) => value.projectId === session.projectId)?.folderId ?? null : null);
}
/** Whether `source` coordinates `target` now. Membership is read live, so moving a project out of the group ends it. */
export function orchestrates(source: Session, target: Session, snapshot: GroupSources): boolean {
  const folder = source.orchestrator?.projectFolderId;
  return Boolean(folder) && source.id !== target.id && source.status !== "archived" && target.status !== "archived" && target.kind === "agent" &&
    sessionProjectFolder(source, snapshot) === folder && sessionProjectFolder(target, snapshot) === folder;
}
