import { Type, type Static } from "typebox";
import type { Session, Snapshot } from "./index.ts";
import { PullRequestLinkSchema, type PullRequestLink } from "./workspace.ts";
import { defaultProjectConfiguration } from "./sessions.ts";
import { colorContrast } from "./preferences.ts";
import { GithubSessionOriginSchema, type GithubSessionOrigin } from "./github-workflows.ts";

const nullableId = Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]);
export const SessionPrScopeSchema = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2048 }), projectId: nullableId, workspaceId: nullableId,
  root: Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
  workspaceRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  access: Type.Union([Type.Literal("public"), Type.Literal("gh-cli")]),
  configurationRevision: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
}, { additionalProperties: false });
export type SessionPrScope = Static<typeof SessionPrScopeSchema>;
export const SessionPrObservationSchema = Type.Object({
  version: Type.Literal(1), profileId: Type.String({ minLength: 1, maxLength: 128 }),
  sessionId: Type.String({ minLength: 1, maxLength: 128 }), scope: SessionPrScopeSchema, pullRequest: PullRequestLinkSchema,
}, { additionalProperties: false });
export type SessionPrObservation = Static<typeof SessionPrObservationSchema>;
export const SessionPrAssociationSchema = Type.Object({ ...SessionPrObservationSchema.properties,
  source: Type.Optional(GithubSessionOriginSchema),
}, { additionalProperties: false });
export type SessionPrAssociation = SessionPrObservation & { source?: GithubSessionOrigin };
/**
 * Protocol 131. The service found exactly one open PR whose head is this session's own managed-worktree branch (opened by the agent with
 * `gh pr create`, by the user on GitHub or through Moguri) and linked it. Read-only evidence; it never authorizes a push, merge or review.
 */
export const SessionPrDetectionSchema = Type.Object({ ...SessionPrObservationSchema.properties,
  branch: Type.String({ minLength: 1, maxLength: 255 }), headSha: Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" }),
}, { additionalProperties: false });
export type SessionPrDetection = Static<typeof SessionPrDetectionSchema>;
/**
 * Protocol 134 (D110). A pull request the user, or the detach-after-merge setting, took off this session. It stays off until it is linked
 * again: neither its worktree branch, its card nor its change set brings it back. `mergedAt` keeps when Moguri first saw it merged.
 */
export const SessionPrDetachedSchema = Type.Object({ url: Type.String({ minLength: 1, maxLength: 2048 }), at: Type.String({ minLength: 1, maxLength: 64 }),
  actor: Type.Union([Type.Literal("user"), Type.Literal("service")]), mergedAt: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
}, { additionalProperties: false });
export type SessionPrDetached = Static<typeof SessionPrDetachedSchema>;
export const SESSION_PR_DETACHED_LIMIT = 100;
type PrSources = Pick<Snapshot, "issues" | "managedWorkspaces" | "changeSets" | "projects" | "projectConfigurations">;
type PrOwner = Pick<Session, "projectId" | "workspaceId" | "workItemId" | "prUrl" | "prDetached" | "repositories" | "prAssociations">;
/**
 * Protocol 135 (D111): a group chat's pull request belongs to one of its repositories: `projectId` for a new link, otherwise the one its
 * association recorded. Any other chat is its own owner.
 */
function prRoot(session: PrOwner, url: string, projectId?: string): Pick<Session, "projectId" | "workspaceId"> {
  const member = projectId ?? session.prAssociations?.find((association) => association.scope.url === url)?.scope.projectId;
  const binding = member ? session.repositories?.find((repository) => repository.projectId === member) : undefined;
  return binding ? { projectId: binding.projectId, workspaceId: binding.workspaceId ?? null } : session;
}
export function sessionPullRequestUrl(session: PrOwner, snapshot: Pick<PrSources, "issues" | "managedWorkspaces" | "changeSets">): string | null {
  const workspace = snapshot.managedWorkspaces.find((workspace) => workspace.id === session.workspaceId && workspace.projectId === session.projectId && workspace.status !== "removed");
  if (session.prUrl) return session.prUrl;
  return [snapshot.issues.find((issue) => issue.id === session.workItemId && issue.projectId === session.projectId)?.pullRequest?.url,
    workspace && snapshot.changeSets.find((change) => change.id === workspace.changeSetId && change.workspaceId === workspace.id && change.projectId === session.projectId)?.prUrl]
    .find((url) => url && !session.prDetached?.some((entry) => entry.url === url)) ?? null;
}
export function sessionPrScope(session: PrOwner, snapshot: PrSources, repository?: string): SessionPrScope | null {
  const url = sessionPullRequestUrl(session, snapshot);
  if (!url) return null;
  const { projectId, workspaceId } = prRoot(session, url, repository);
  if (projectId === null) return workspaceId === null ?
    { url, projectId: null, workspaceId: null, root: null, workspaceRevision: null, access: "public", configurationRevision: null } : null;
  const project = snapshot.projects.find((project) => project.id === projectId);
  const workspace = workspaceId === null ? null :
    snapshot.managedWorkspaces.find((workspace) => workspace.id === workspaceId && workspace.projectId === projectId && workspace.status !== "removed");
  if (!project || workspaceId !== null && !workspace) return null;
  const configuration = snapshot.projectConfigurations.find((value) => value.projectId === project.id) ?? defaultProjectConfiguration(project.id);
  return { url, projectId: project.id, workspaceId, root: workspace?.path ?? project.path, workspaceRevision: workspace?.revision ?? null,
    access: configuration.values.repo.githubAccess, configurationRevision: configuration.revision };
}
/** A group chat's pull requests of one repository, newest link last. */
export const repositoryPullRequests = (session: Pick<Session, "prAssociations">, projectId: string): PullRequestLink[] =>
  (session.prAssociations ?? []).filter((association) => association.scope.projectId === projectId).map((association) => association.pullRequest);
/** Whether a repository of a group chat has no unfinished pull request, so a newly opened one is linked by itself. */
export const repositoryPrSettled = (session: Pick<Session, "prAssociations">, projectId: string): boolean =>
  repositoryPullRequests(session, projectId).every((link) => !link.diagnostic && (link.state === "merged" || link.state === "closed"));
export const sameSessionPrScope = (left: SessionPrScope, right: SessionPrScope): boolean =>
  left.url === right.url && left.projectId === right.projectId && left.workspaceId === right.workspaceId &&
  left.root === right.root && left.workspaceRevision === right.workspaceRevision && left.access === right.access && left.configurationRevision === right.configurationRevision;
export function sessionPullRequest(session: Session, snapshot: PrSources & Pick<Snapshot, "profileId">): PullRequestLink | null {
  const scope = sessionPrScope(session, snapshot), observed = session.prObservation;
  if (!scope) return null;
  const workItem = snapshot.issues.find((issue) => issue.id === session.workItemId && issue.projectId === session.projectId &&
    issue.pullRequest?.url === scope.url)?.pullRequest;
  if (workItem) return workItem;
  if (observed?.profileId === snapshot.profileId && observed.sessionId === session.id &&
    sameSessionPrScope(observed.scope, scope) && observed.pullRequest.url === scope.url) return observed.pullRequest;
  return null;
}
export function sessionPullRequestUrls(session: Session, snapshot: PrSources): string[] {
  const primary = sessionPullRequestUrl(session, snapshot);
  return [...new Set([...(primary ? [primary] : []), ...(session.prAssociations ?? []).map((association) => association.scope.url)])];
}
/** The command of a tool call that runs one, whichever agent ran it. */
function shellCommand(input: Record<string, unknown>): string {
  const raw = input.rawInput && typeof input.rawInput === "object" ? Reflect.get(input.rawInput, "command") : undefined, value = input.command ?? raw;
  return typeof value === "string" ? value : Array.isArray(value) ? value.join(" ") : "";
}
/**
 * D145. The pull requests this chat itself opened with `gh pr create`, latest last, for a chat that has no repository to link them to.
 * Only that command's own successful output counts: an address somebody mentioned or listed is not this chat's work.
 */
export function createdPullRequests(session: Pick<Session, "messages">): string[] {
  const calls = new Set(session.messages.flatMap((message) => message.role === "assistant" ? (message.toolCalls ?? []).filter((call) => /\bgh\s+pr\s+create\b/.test(shellCommand(call.arguments))).map((call) => call.id) : []));
  const urls: string[] = [];
  for (const message of session.messages) if (message.role === "tool" && calls.has(message.id) && (message.outcome ?? "completed") === "completed") {
    const url = message.text.match(/https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}\/pull\/[1-9]\d*\b/g)?.at(-1);
    if (!url) continue;
    if (urls.includes(url)) urls.splice(urls.indexOf(url), 1);
    urls.push(url);
  }
  return urls;
}
/** When Moguri first saw a pull request of this session merged, if it has none left; its merge stays known after it was detached. */
export function detachedMergeAt(session: Session, snapshot: PrSources): string | null {
  return sessionPullRequestUrls(session, snapshot).length ? null : session.prDetached?.findLast((entry) => entry.mergedAt)?.mergedAt ?? null;
}
export function sessionPriority(session: Session, snapshot: Snapshot): number {
  if (session.pendingQuestionId || session.pendingApproval || session.status === "waiting_input") return 0;
  const pr = sessionPullRequest(session, snapshot);
  const checked = pr?.checkedAt ? Date.now() - Date.parse(pr.checkedAt) : NaN;
  if (session.status === "completed" || !session.turnId && pr && !pr.diagnostic &&
    (pr.state === "merged" || pr.readyToMerge === true && checked >= 0 && checked <= 120000)) return 1;
  if (session.status === "failed" || session.status === "partial" || session.wait?.status === "blocked") return 2;
  if (session.turnId || session.status === "running" || session.status === "stopping") return 3;
  if (session.status === "queued" || session.queue.length) return 4;
  return 5;
}
export function compareSessionPriority(a: Session, b: Session, snapshot: Snapshot): number {
  return Number(b.pinned) - Number(a.pinned) || sessionPriority(a, snapshot) - sessionPriority(b, snapshot) ||
    (a.order ?? 0) - (b.order ?? 0) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}
export type SessionIndicatorKind = "running" | "question" | "approval" | "completed" | "merged" | "failed" | "partial" | "stopped" | "queued" | "idle" | "archived";
export type SessionPrIndicatorKind = "unknown" | "open" | "draft" | "closed" | "merged";
/** The newest known state of each PR a session has, primary first. Unverified PRs are absent, never guessed. */
export function sessionPullRequestStates(session: Session, snapshot: PrSources & Pick<Snapshot, "profileId">): PullRequestLink[] {
  const states = new Map<string, PullRequestLink>(), primary = sessionPullRequest(session, snapshot);
  const add = (link: PullRequestLink) => {
    const previous = states.get(link.url);
    if (!previous || Date.parse(link.checkedAt ?? "") > Date.parse(previous.checkedAt ?? "")) states.set(link.url, link);
  };
  if (primary) add(primary);
  for (const association of session.prAssociations ?? []) {
    if (association.profileId === snapshot.profileId && association.sessionId === session.id) add(association.pullRequest);
  }
  return [...states.values()];
}
/**
 * One mark for all of a session's PRs: open (green) when any is open and ready, draft (grey) when the open ones are drafts, merged
 * (purple) once every PR is closed or merged. A PR without a verified state keeps the mark unknown unless another is open.
 */
export function aggregatePullRequestState(links: readonly PullRequestLink[]): { state: SessionPrIndicatorKind; open: number; draft: number; closed: number; merged: number } {
  const verified = links.filter((link) => !link.diagnostic && link.state !== "unknown" && !(link.state === "open" && link.draft == null));
  const open = verified.filter((link) => link.state === "open" && !link.draft).length, draft = verified.filter((link) => link.state === "open" && link.draft).length;
  const merged = verified.filter((link) => link.state === "merged").length, closed = verified.filter((link) => link.state === "closed").length;
  const state: SessionPrIndicatorKind = open ? "open" : draft ? "draft" : links.length && verified.length === links.length ? "merged" : "unknown";
  return { state, open, draft, closed, merged };
}
export function sessionIndicator(session: Session, snapshot: Snapshot): {
  kind: SessionIndicatorKind; label: string; pr: PullRequestLink | null; prUrl: string | null; prState: SessionPrIndicatorKind; prLabel: string; prCount: number;
} {
  const pr = sessionPullRequest(session, snapshot), prUrl = sessionPullRequestUrl(session, snapshot), urls = sessionPullRequestUrls(session, snapshot);
  const known = sessionPullRequestStates(session, snapshot), total = Math.max(urls.length, known.length);
  const summary = aggregatePullRequestState([...known, ...Array.from({ length: total - known.length }, (): PullRequestLink =>
    ({ url: "", repo: "", number: 1, state: "unknown", checkedAt: null, diagnostic: "Not observed yet." }))]);
  const prState = summary.state;
  const prLabel = total > 1 ? prState === "open" ? `${summary.open} of ${total} pull requests open` : prState === "draft" ? `${summary.draft} of ${total} pull requests in draft` :
    prState === "merged" ? summary.closed ? `All ${total} pull requests closed (${summary.merged} merged)` : `All ${total} pull requests merged` :
    `Not every pull request's status is verified` :
    prState === "draft" ? "Attached pull request is draft" : prState === "open" ? "Attached pull request is open" :
    prState === "merged" ? summary.closed ? "Attached pull request is closed, not merged" : "Attached pull request merged" :
    `Attached pull request status is not verified${pr?.diagnostic ? `: ${pr.diagnostic}` : ""}`;
  const result = (kind: SessionIndicatorKind, label: string) => ({
    kind, label: kind === "completed" && prUrl ? `${label}; ${prLabel}` : label, pr, prUrl, prState, prLabel, prCount: urls.length,
  });
  if (session.pendingQuestionId) return result("question", "Question needs your answer");
  if (session.pendingApproval) return result("approval", "Permission or approval needed");
  if (session.status === "waiting_input") return result("approval", "Waiting for your input");
  if (session.turnId !== null && ["running", "stopping"].includes(session.status)) return result("running", session.status === "stopping" ? "Stopping active work" : "Session in progress");
  const question = snapshot.settings.values.notifications.inApp && snapshot.attention.findLast((entry) =>
    entry.sessionId === session.id && entry.active && entry.kind === "question" && entry.source === "heuristic");
  if (question) return result("question", "Possible question; no structured answer requested");
  if (prState === "merged") return result("merged", prLabel);
  if (session.status === "completed") return result("completed", "Session completed");
  if (session.status === "failed") return result("failed", "Session failed");
  if (session.status === "partial") return result("partial", "Session partially completed");
  if (session.status === "stopped") return result("stopped", "Session stopped");
  if (session.status === "queued" || session.queue.length) return result("queued", session.queue.length && session.queue.every((item) => item.held) ? "Prompts held; no work running" : "Session queued");
  return result(session.status === "archived" ? "archived" : "idle", session.status === "archived" ? "Session archived" : "Session idle");
}
export function sessionIndicatorColors(background: string) {
  const choices = {
    running: ["#60a5fa", "#2563eb", "#bfdbfe", "#172554"],
    attention: ["#facc15", "#a16207", "#fef08a", "#422006"],
    completed: ["#4ade80", "#15803d", "#bbf7d0", "#052e16"],
    merged: ["#c084fc", "#7e22ce", "#e9d5ff", "#3b0764"],
    draft: ["#94a3b8", "#475569", "#e2e8f0", "#0f172a"],
  };
  const select = (values: string[]) => {
    const value = values.find((value) => colorContrast(value, background) >= 3);
    if (!value) throw new Error("Session indicator palette cannot meet non-text contrast for this background.");
    return value;
  };
  return { running: select(choices.running), attention: select(choices.attention), completed: select(choices.completed),
    merged: select(choices.merged), draft: select(choices.draft) };
}
