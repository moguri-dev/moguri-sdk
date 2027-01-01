import { PHONE_EXTERNAL_QUERY_TYPES } from "./external-sessions.ts";
import { PR_ACTION_KINDS } from "./pr-actions.ts";

/**
 * Protocol 134 (D109). What the mobile client's session panes may read and change. Every entry is listed on purpose; the phone gateway
 * refuses the rest before schema validation. See "Session panes" in docs/architecture/phone-gateway.md.
 */
export const PHONE_TERMINAL_QUERY_TYPES = ["terminal.read", "activity.list", "activity.read"] as const;
/** Reads of one session's panes. They do not need the gateway's `terminals` switch. */
export const PHONE_PANE_QUERY_TYPES = [
  "session.git", "session.files", "session.file", "plan.read", "session.pr_status",
  "github.project", "github.source", "github.browse", "github.preview", "github.read",
] as const;
/**
 * Protocol 137 (D113). `attachment.staged` lists what a phone's own capture produced, for the `draft.save` or `queue.edit` that keeps
 * it. `routing.options` and `routing.modes` report the efforts, context windows and modes of a session that selected Kupo; a fixed
 * model's are in `snapshot.provider.models`. None needs the `terminals` switch.
 */
export const PHONE_SESSION_QUERY_TYPES = ["attachment.staged", "routing.options", "routing.modes"] as const;
/**
 * Protocol 142 (D126). One session's review notes and runs, the diff they are anchored on, and what a review would send and cost.
 * Protocol 146 (D131): the same for a pull request of one project's own repository, with `review.diff` as its diff.
 * None needs the `terminals` switch.
 */
export const PHONE_REVIEW_QUERY_TYPES = ["review.notes", "session.review_diff", "review.run.preview", "review.diff"] as const;
/** The one chat's inbox: open pull requests and alerts of projects in the phone's own profile (D152). */
export const PHONE_ONE_CHAT_QUERY_TYPES = ["github.feed"] as const;
export const PHONE_QUERY_TYPES = [...PHONE_ONE_CHAT_QUERY_TYPES, ...PHONE_TERMINAL_QUERY_TYPES, ...PHONE_PANE_QUERY_TYPES, ...PHONE_SESSION_QUERY_TYPES, ...PHONE_REVIEW_QUERY_TYPES, ...PHONE_EXTERNAL_QUERY_TYPES] as const;
export type PhonePaneQueryType = (typeof PHONE_PANE_QUERY_TYPES)[number];
/** A phone reads activity only as the session's agent commands: never other tools' arguments or output. */
export const PHONE_ACTIVITY_TOOL = "run_command";
/** `github.browse` resources of the Code change and Work item panes. Logs, settings and releases are refused. */
export const PHONE_GITHUB_RESOURCES = ["issues", "pulls", "search", "files", "contents", "timeline", "threads", "commits", "checks", "runs", "labels", "assignees"] as const;
/** The New branch button's steps. They act on the session's own checkout and push only to the project's remote, never with force. */
export const PHONE_GIT_ACTIONS = ["git.branch.create", "git.branch.rename", "git.push"] as const;
/** The reviewed writes behind the desktop's buttons in those panes. Other local Git writes, releases and repository settings are refused. */
export const PHONE_GITHUB_ACTIONS = [
  "github.pr.create", "github.pr.update", "github.pr.draft", "github.pr.merge", "github.pr.revert", "github.pr.reviewers",
  "github.issue.create", "github.issue.labels", "github.issue.assignees", "github.review.comment", "github.branch.delete", "github.ci.watch",
  ...PHONE_GIT_ACTIONS,
] as const;
const PHONE_WORKFLOWS: readonly string[] = [...PR_ACTION_KINDS, "pr-tour"];

type Fields = Record<string, unknown>;
const record = (value: unknown): Fields => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : {};
const listed = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);

function githubScopeViolation(value: unknown): string | null {
  const scope = record(value);
  return scope.env === "Local" && typeof scope.projectId === "string" && typeof scope.sessionId === "string" ? null :
    "A paired phone uses GitHub only from one Local project session.";
}
function githubActionViolation(value: unknown): string | null {
  const action = record(value);
  if (!listed(PHONE_GITHUB_ACTIONS, action.kind)) return "A paired phone cannot make this Git or GitHub change. Use Moguri on your computer.";
  return action.kind === "git.push" && action.forceWithLease !== false ? "A paired phone cannot force-push. Use Moguri on your computer." : null;
}

/** Why a phone may not send this read, or null when it is in scope. The gateway also checks its session and repository. */
export function phoneQueryViolation(query: Fields): string | null {
  if (!listed(PHONE_QUERY_TYPES, query.type)) return "A paired phone cannot read that. Use Moguri on your computer.";
  if ((query.type === "activity.list" || query.type === "activity.read") && query.toolName !== PHONE_ACTIVITY_TOOL) {
    return "A paired phone can read a session's agent commands, but no other activity.";
  }
  if (typeof query.type === "string" && query.type.startsWith("github.") && query.type !== "github.read" && query.type !== "github.feed") {
    const violation = githubScopeViolation(query.scope);
    if (violation) return violation;
    if (query.type === "github.browse" && !listed(PHONE_GITHUB_RESOURCES, record(query.input).resource)) return "A paired phone cannot read this part of GitHub. Use Moguri on your computer.";
    if (query.type === "github.preview") return githubActionViolation(query.action);
  }
  return null;
}

/** Per-field limits of the pane commands in `PHONE_COMMAND_TYPES`, or null when the command is in scope. */
export function phonePaneCommandViolation(command: Fields): string | null {
  switch (command.type) {
    case "workflow.start":
      return listed(PHONE_WORKFLOWS, command.kind) && command.consumeDraft === undefined ? null : "A paired phone can start only the pull request workflows: address review, fix conflicts, fix CI and the tour.";
    case "session.from-work":
      return typeof record(command.github).repository === "string" && command.issueId === undefined && command.prUrl === undefined ? null :
        "A paired phone can start a session only from a reviewed issue or pull request of its project.";
    case "session.organize": {
      const changes = record(command.changes), keys = Object.keys(changes);
      return keys.length > 0 && keys.every((key) => key === "workItemUrl" || key === "workItemId") && command.confirmDetach === undefined ? null :
        "A paired phone can link a session's work item, but cannot change how sessions are organized.";
    }
    case "github.execute":
      return githubScopeViolation(command.scope) ?? githubActionViolation(command.action);
    default: return null;
  }
}

/**
 * What a GitHub pane read or change acts on: a repository, the remote of a push, or the session's own checkout. The gateway admits only
 * the session project's own repository and remote.
 */
export function phoneGithubTarget(value: Fields): { repository: string } | { remote: string } | "checkout" | null {
  const target = value.type === "github.browse" ? record(value.input) : value.type === "session.from-work" ? record(value.github) :
    value.type === "github.preview" || value.type === "github.execute" ? record(value.action) : {};
  if (target.kind === "git.push") return typeof target.remote === "string" ? { remote: target.remote } : null;
  if (listed(PHONE_GIT_ACTIONS, target.kind)) return "checkout";
  return typeof target.repository === "string" ? { repository: target.repository } : null;
}
/** Whether a phone may read and cancel this recorded Git or GitHub operation. */
export const phoneGithubOperation = (kind: string): boolean => listed(PHONE_GITHUB_ACTIONS, kind);
