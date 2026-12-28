import {
  MoguriError, REVIEW_LIMITS, reviewAnchorFromDiff, reviewDiffFromPatch, sessionPullRequestUrl,
  type CommandResult, type EventInput, type GithubBrowse, type GithubItem, type GithubQuery, type GithubResponse, type GithubScope, type ReviewAnchor,
  type ReviewNote, type ReviewTarget, type Session, type Snapshot,
} from "../../../packages/protocol/src/index.ts";
import type { ReviewNotes } from "./review-notes.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

export interface ReviewGithubHost {
  snapshot(): Snapshot;
  /** The existing GitHub read path (`github.browse`, `github.project`), under its own account, policy and repository rules. */
  github(query: GithubQuery, signal: AbortSignal): Promise<GithubResponse>;
}
type Browse = GithubBrowse extends infer T ? T extends { resource: string } ? Omit<T, "account" | "repository" | "page" | "perPage"> : never : never;
const FAILED = new Set(["failure", "startup_failure", "action_required", "timed_out", "error"]);
const MAX_PAGES = 10, MAX_CHECK_NOTES = 20, DIAGNOSTIC_BYTES = 4 * 1024;
const tail = (text: string, limit: number) => {
  if (Buffer.byteLength(text) <= limit) return text;
  const lines = text.split("\n"), kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0 && size + Buffer.byteLength(lines[index]!) + 1 <= limit - 32; index--) { kept.unshift(lines[index]!); size += Buffer.byteLength(lines[index]!) + 1; }
  return `[earlier lines left out]\n${kept.join("\n")}`;
};

/** The linked pull request of a session, read through the existing GitHub read path. It never writes to GitHub. */
export class ReviewPullRequest {
  constructor(private readonly host: ReviewGithubHost) {}

  /** A reader of one repository under the session's project scope and the project's own GitHub account. */
  async repository(session: Session, repository: string, signal: AbortSignal): Promise<{ read: ReviewPullRequestReader }> {
    if (!session.projectId || session.controls.env !== "Local") throw new MoguriError("review_env", "GitHub is read from a Local project session. Nothing was read.", 409);
    return this.reader({ env: "Local", projectId: session.projectId, sessionId: session.id }, repository, signal);
  }
  /** A reader of `named`, or of the project's own repository. */
  private async reader(scope: GithubScope, named: string | null, signal: AbortSignal): Promise<{ read: ReviewPullRequestReader; repository: string }> {
    const project = await this.host.github({ type: "github.project", scope }, signal);
    if (project.type !== "github.project") throw new MoguriError("github_response", "GitHub's project read changed type. Nothing was adopted.", 502);
    const repository = named ?? project.repository;
    if (!repository) throw new MoguriError("github_repository", "This project has no GitHub repository. Nothing was read.", 409);
    const read: ReviewPullRequestReader = async (input, pages = MAX_PAGES) => {
      const items: GithubItem[] = [];
      for (let page = 1; page <= pages; page++) {
        const response = await this.host.github({ type: "github.browse", scope, input: { ...input, account: project.account, repository, page, perPage: 100 } as GithubBrowse }, signal);
        if (response.type !== "github.browse") throw new MoguriError("github_response", "GitHub's read changed type. Nothing was adopted.", 502);
        items.push(...response.items);
        if (!response.nextPage) return items;
      }
      throw new MoguriError("github_limit", "This pull request has more entries than a review reads. Nothing was shown as complete.", 409);
    };
    return { read, repository };
  }
  /** Any pull request of a project's own repository as GitHub shows it now, whatever chats it has. */
  async ofProject(projectId: string, number: number, signal: AbortSignal): Promise<ProjectPullRequest> {
    const scope: GithubScope = { env: "Local", projectId }, { read, repository } = await this.reader(scope, null, signal);
    let pull: GithubItem | undefined;
    try { pull = (await read({ resource: "pull", number }, 1))[0]; }
    catch (error) {
      if (!(error instanceof MoguriError) || error.code !== "github_http_404") throw error;
      throw new MoguriError("review_pr_missing", `${repository} has no pull request #${number}, or your GitHub account cannot see it. Nothing was read.`, 404);
    }
    if (!pull?.headSha || pull.number !== number) throw new MoguriError("github_head", "GitHub did not return this pull request's head. Nothing was adopted.", 409);
    return { target: { kind: "pull-request", repository, number, headSha: pull.headSha }, pull, read,
      reader: async (other) => other.toLowerCase() === repository.toLowerCase() ? read : (await this.reader(scope, other, signal)).read };
  }
  /** The session's linked pull request at its current head. */
  async target(session: Session, signal: AbortSignal): Promise<{ target: Extract<ReviewTarget, { kind: "pull-request" }>; pull: GithubItem; read: ReviewPullRequestReader }> {
    const url = sessionPullRequestUrl(session, this.host.snapshot()), match = url ? /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/.exec(url) : null;
    if (!match) throw new MoguriError("review_pr_missing", "This session has no linked pull request. Link one first; nothing was read.", 409);
    const repository = match[1]!, number = Number(match[2]), { read } = await this.repository(session, repository, signal);
    const pull = (await read({ resource: "pull", number }, 1))[0];
    if (!pull?.headSha || pull.number !== number) throw new MoguriError("github_head", "GitHub did not return this pull request's head. Nothing was adopted.", 409);
    return { target: { kind: "pull-request", repository, number, headSha: pull.headSha }, pull, read };
  }
}
export interface ProjectPullRequest {
  target: Extract<ReviewTarget, { kind: "pull-request" }>; pull: GithubItem; read: ReviewPullRequestReader;
  reader(repository: string): Promise<ReviewPullRequestReader>;
}
export type ReviewPullRequestReader = (input: Browse, pages?: number) => Promise<GithubItem[]>;

/** Review notes built from the linked pull request: one per failed check, one per unresolved review thread. */
export class ReviewPrNotes {
  constructor(private readonly notes: ReviewNotes, private readonly pullRequest: ReviewPullRequest) {}

  async build(session: Session, source: "checks" | "threads", finish: WorkspaceFinish, signal: AbortSignal): Promise<CommandResult> {
    const { target, read } = await this.pullRequest.target(session, signal);
    const existing = this.notes.notes(session), events: EventInput[] = [], added: ReviewNote[] = [];
    const add = (input: Pick<ReviewNote, "path" | "line" | "endLine" | "anchor" | "body" | "author" | "githubCommentId">, outdated = false) => {
      const note = this.notes.create(session, { ...input, target, side: "new", requirement: null, severity: null }, added.length);
      added.push(note); events.push(this.notes.event(session, "review.note_added", { note }));
      if (outdated) events.push(this.notes.event(session, "review.note_outdated", { noteId: note.id }));
    };
    const none: ReviewAnchor = { before: [], text: [], after: [] };
    if (source === "checks") {
      const failing = (await read({ resource: "checks", headSha: target.headSha })).filter((item) => FAILED.has(item.kind === "status" ? item.state : item.conclusion ?? ""));
      for (const note of existing) {
        if (note.author.kind === "pull-request-check" && note.target.kind === "pull-request" && note.target.headSha !== target.headSha && note.state === "open") {
          events.push(this.notes.event(session, "review.note_outdated", { noteId: note.id }));
        }
      }
      for (const check of failing.slice(0, MAX_CHECK_NOTES)) {
        if (existing.some((note) => note.author.kind === "pull-request-check" && note.author.checkId === check.id && note.target.kind === "pull-request" && note.target.headSha === target.headSha)) continue;
        add({ path: null, line: 0, endLine: 0, anchor: none, author: { kind: "pull-request-check", checkId: check.id }, githubCommentId: null,
          body: await this.checkBody(check, target.headSha, read) });
      }
      if (failing.length > MAX_CHECK_NOTES) console.error(`Review notes: ${failing.length - MAX_CHECK_NOTES} more failed checks were left without a note.`);
    } else {
      const threads = await read({ resource: "threads", number: target.number });
      const open = threads.filter((thread) => thread.state === "unresolved" && thread.nodeId);
      const comments = open.length ? new Map((await read({ resource: "review-comments", number: target.number })).map((comment) => [comment.id, comment])) : new Map<number, GithubItem>();
      const patches = open.length ? new Map((await read({ resource: "files", number: target.number, headSha: target.headSha })).flatMap((file) => file.path && file.patch ? [[file.path, file.patch] as const] : [])) :
        new Map<string, string>();
      for (const thread of threads) {
        const previous = existing.find((note) => note.author.kind === "pull-request-thread" && note.author.threadId === thread.nodeId);
        if (previous && thread.state === "resolved" && previous.state !== "resolved") {
          events.push(this.notes.event(session, "review.note_resolved", { note: { ...previous, state: "resolved", updatedAt: new Date().toISOString() } }));
        }
        if (previous || thread.state !== "unresolved" || !thread.nodeId) continue;
        const comment = comments.get(thread.id), path = comment?.path ?? null, line = path && comment?.line ? comment.line : 0, patch = path ? patches.get(path) : undefined;
        const anchor = path && line && patch ? reviewAnchorFromDiff(reviewDiffFromPatch(path, patch), path, "new", line, line) : null;
        const text = `${thread.author ?? "A reviewer"} wrote:\n${thread.body || "(no text)"}`;
        add({ path: path && line ? path : null, line, endLine: line, anchor: anchor ?? none, author: { kind: "pull-request-thread", threadId: thread.nodeId },
          githubCommentId: thread.id || null, body: tail(text, REVIEW_LIMITS.noteBody) }, thread.conclusion === "outdated");
      }
    }
    const what = source === "checks" ? "failed check" : "unresolved review thread";
    return finish(events, { ...(added[0] ? { id: added[0].id } : {}), notice: added.length ? `Added ${added.length} review note${added.length === 1 ? "" : "s"} from ${what}${added.length === 1 ? "" : "s"}.` :
      `No new ${what}s on this pull request.` });
  }

  private async checkBody(check: GithubItem, headSha: string, read: ReviewPullRequestReader): Promise<string> {
    const parts = [`Check "${check.title || check.id}" ended as ${check.kind === "status" ? check.state : check.conclusion}.`];
    if (check.kind === "check") {
      if (check.runId) {
        const jobs = await read({ resource: "jobs", runId: check.runId, headSha }), job = jobs.find((value) => value.id === check.id);
        const steps = (job ? [job] : jobs.filter((value) => FAILED.has(value.conclusion ?? ""))).flatMap((value) => value.steps ?? []).filter((step) => FAILED.has(step.conclusion ?? ""));
        if (steps.length) parts.push(`Failed step${steps.length === 1 ? "" : "s"}: ${steps.map((step) => step.name).join(", ")}`);
      }
      const annotations = await read({ resource: "annotations", checkRunId: check.id, headSha }, 1).catch((error: unknown) => {
        if (!(error instanceof MoguriError) || error.code !== "github_limit") throw error;
        return [];
      });
      const lines = annotations.map((item) => `${item.state}: ${item.path ? `${item.path}${item.line ? `:${item.line}` : ""}: ` : ""}${item.body}`);
      if (lines.length) parts.push(tail(lines.join("\n"), DIAGNOSTIC_BYTES));
    }
    if (check.body.trim()) parts.push(tail(check.body.trim(), DIAGNOSTIC_BYTES));
    if (check.url) parts.push(check.url);
    return tail(parts.join("\n"), REVIEW_LIMITS.noteBody);
  }
}
