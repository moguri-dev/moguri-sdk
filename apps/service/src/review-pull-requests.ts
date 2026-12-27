import {
  MoguriError, REVIEW_LIMITS, closingIssueReferences, reviewFileDiff, reviewOutdated, sessionPullRequestUrls,
  type CommandResult, type EventInput, type GithubItem, type ReviewInput, type ReviewNotesResponse, type ReviewPullRequestCommand, type ReviewPullRequestDiffResponse,
  type ReviewPullRequestQuery, type ReviewPullRequestState, type ReviewWorkItem, type Session, type Snapshot,
} from "../../../packages/protocol/src/index.ts";
import type { PullRequestOwner, ReviewNotes } from "./review-notes.ts";
import type { ProjectPullRequest, ReviewPullRequest, ReviewPullRequestReader } from "./review-pr-notes.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

const MEMBERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const UNSEEN = "GitHub shows no text diff for this file: it is binary, too large or only renamed. Its change is not part of this review.";
const LEFT_OUT = "The change of this file was left out of this review. Do not assume that it is missing.";
const pullRequestUrl = (repository: string, number: number) => `https://github.com/${repository}/pull/${number}`.toLowerCase();

/** An issue of GitHub as a work item: its text and the comments of the repository's own members. */
export async function readIssueWorkItem(read: ReviewPullRequestReader, number: number): Promise<{ item: NonNullable<ReviewInput["workItem"]>; url: string | null }> {
  const issue = (await read({ resource: "issue", number }, 1))[0];
  if (!issue) throw new MoguriError("github_response", "GitHub did not return the linked issue. The review did not start.", 502);
  const comments = (await read({ resource: "comments", number })).filter((comment) => MEMBERS.has(comment.authorAssociation ?? ""));
  return { item: { title: issue.title, body: issue.body, comments: comments.map((comment) => ({ author: comment.author ?? "member", body: comment.body })) }, url: issue.url };
}
/** The changed files of a pull request at one head: all of them, and the picked ones when `paths` is given. */
export async function readChangedFiles(target: ProjectPullRequest["target"], read: ReviewPullRequestReader, paths: readonly string[] | undefined): Promise<{ changed: GithubItem[]; picked: GithubItem[] }> {
  const changed = (await read({ resource: "files", number: target.number, headSha: target.headSha })).filter((file) => file.path);
  const unknown = paths?.filter((path) => !changed.some((file) => file.path === path)) ?? [];
  if (unknown.length) throw new MoguriError("review_diff_path", `Not part of this pull request: ${unknown.slice(0, 5).join(", ")}. Nothing was substituted.`, 409);
  return { changed, picked: paths ? changed.filter((file) => paths.includes(file.path!)) : changed };
}
export const changedFileDiff = (file: GithubItem): string => file.patch ? reviewFileDiff(file.path!, file.state, file.patch) : "";
/** The same, with a line that names a file whose change GitHub does not show, so neither the user nor the reviewer takes it for reviewed. */
export const changedFileEntry = (file: GithubItem): string => changedFileDiff(file) || `diff --git a/${file.path} b/${file.path}\n${UNSEEN}\n`;

/** Names a file the user did not pick, so the reviewer does not report its change as missing. */
export const leftOutFileEntry = (file: GithubItem): string => `diff --git a/${file.path} b/${file.path}\n${LEFT_OUT}\n`;

/** What a pull request's review is checked against: its cards and the issues its text closes. Nothing of a chat is a source. */
export interface PullRequestWorkItem { workItem: ReviewInput["workItem"]; items: ReviewWorkItem[]; skipped: string[] }

/** Notes and reviews that belong to a pull request of a project's repository, with or without a chat (D131). It never writes to GitHub. */
export class PullRequestReviews {
  constructor(private readonly host: { snapshot(): Snapshot; commit(events: EventInput[]): void }, private readonly notes: ReviewNotes, private readonly pullRequest: ReviewPullRequest) {}

  /** The pull request at its current head, or a clear reason why it cannot be reviewed. */
  async open(owner: PullRequestOwner, signal: AbortSignal): Promise<ProjectPullRequest & { state: ReviewPullRequestState }> {
    const found = await this.pullRequest.ofProject(owner.projectId, owner.pullRequest, signal), state = this.state(owner, found);
    if (state.state === "open") return { ...found, state };
    throw new MoguriError("review_pr_closed", `Pull request #${owner.pullRequest} is ${state.state === "merged" ? "already merged" : "closed"}, so it is not reviewed. Its notes and earlier reviews stay readable; no model was called.`, 409);
  }

  private state(owner: PullRequestOwner, found: ProjectPullRequest | null, diagnostic: string | null = null): ReviewPullRequestState {
    const repository = found?.target.repository ?? this.retained(owner), pull = found?.pull ?? null;
    const fork = !pull ? null : !pull.headRepository ? "deleted" : pull.headRepository.toLowerCase() === repository?.toLowerCase() ? null : pull.headRepository;
    const state = pull?.state === "open" || pull?.state === "closed" || pull?.state === "merged" ? pull.state : "unknown";
    return { repository, number: owner.pullRequest, state, draft: pull?.draft ?? false, headSha: found?.target.headSha ?? null, headRef: pull?.head || null, baseRef: pull?.base || null,
      fork, diagnostic, send: this.send(owner, repository, fork === null ? pull?.head || null : null, fork, diagnostic) };
  }
  /** The repository of the retained notes and runs, for when GitHub cannot be read. */
  private retained(owner: PullRequestOwner): string | null {
    const target = [...this.notes.runs(owner), ...this.notes.notes(owner)][0]?.target;
    return target?.kind === "pull-request" ? target.repository : null;
  }
  /** The chats that own the pull request's branch, then those linked to it. */
  private send(owner: PullRequestOwner, repository: string | null, branch: string | null, fork: string | null, diagnostic: string | null): ReviewPullRequestState["send"] {
    const snapshot = this.host.snapshot(), url = repository ? pullRequestUrl(repository, owner.pullRequest) : null;
    const chats = snapshot.sessions.filter((session) => session.kind !== "subagent" && (session.projectId === owner.projectId || session.repositories?.some((value) => value.projectId === owner.projectId)));
    const owns = (session: Session) => {
      if (!branch || session.prDetached?.some((entry) => entry.url.toLowerCase() === url)) return false;
      const ids = [session.workspaceId, ...(session.repositories ?? []).map((value) => value.workspaceId ?? null)];
      return snapshot.managedWorkspaces.some((workspace) => ids.includes(workspace.id) && workspace.projectId === owner.projectId && workspace.status !== "removed" && workspace.branch === branch);
    };
    const linked = (session: Session) => url !== null && sessionPullRequestUrls(session, snapshot).some((value) => value.toLowerCase() === url);
    const branchOwners = chats.filter(owns), found = [...branchOwners, ...chats.filter((session) => !branchOwners.includes(session) && linked(session))];
    const sessionIds = found.filter((session) => session.status !== "archived").map((session) => session.id);
    const reason = sessionIds.length ? null : found.length ? "The chat of this pull request is archived. Restore it to send these notes to it; they stay readable here." :
      diagnostic ? "GitHub could not be read, so the chat that owns this pull request's branch is not known. The notes stay readable here." :
        fork ? `This pull request comes from ${fork === "deleted" ? "a fork that no longer exists" : `the fork ${fork}`} and no chat is linked to it, so there is no chat to send these notes to. They stay readable here.` :
          `No chat owns the branch ${branch ?? "of this pull request"} or is linked to it. Start or link one to send these notes; they stay readable here.`;
    return { sessionIds, reason };
  }

  /** The pull request as GitHub shows it now, with the events that mark notes of another head outdated or bring them back. */
  private async observe(owner: PullRequestOwner, signal: AbortSignal): Promise<{ state: ReviewPullRequestState; events: EventInput[] }> {
    let found: ProjectPullRequest;
    try { found = await this.pullRequest.ofProject(owner.projectId, owner.pullRequest, signal); }
    catch (error) {
      if (signal.aborted || !(error instanceof MoguriError)) throw error;
      console.error("Review notes: the pull request was not read:", error.code);
      return { state: this.state(owner, null, error.message), events: [] };
    }
    return { state: this.state(owner, found), events: this.outdated(owner, found.target.headSha) };
  }
  outdated(owner: PullRequestOwner, headSha: string): EventInput[] {
    return this.notes.notes(owner).flatMap((note) => {
      const moved = reviewOutdated(note, headSha);
      if (note.state === "open" && moved) return [this.notes.event(owner, "review.note_outdated", { noteId: note.id })];
      return note.state === "outdated" && !moved ? [this.notes.event(owner, "review.note_moved", { noteId: note.id, line: note.line, endLine: note.endLine })] : [];
    });
  }

  async query(query: Exclude<ReviewPullRequestQuery, { type: "review.run.preview" }>, signal: AbortSignal): Promise<ReviewNotesResponse | ReviewPullRequestDiffResponse> {
    const owner = this.notes.pullRequest(query.projectId, query.pullRequest);
    if (query.type === "review.diff") return this.diff(owner, query.paths, signal);
    const { state, events } = await this.observe(owner, signal);
    if (events.length) this.host.commit(events);
    return { type: "review.notes", notes: this.notes.notes(owner), runs: this.notes.runs(owner), pullRequest: state };
  }
  private async diff(owner: PullRequestOwner, paths: readonly string[] | undefined, signal: AbortSignal): Promise<ReviewPullRequestDiffResponse> {
    const { target, read } = await this.pullRequest.ofProject(owner.projectId, owner.pullRequest, signal), files = await readChangedFiles(target, read, paths);
    const entries = files.changed.map((file) => ({ file, diff: changedFileEntry(file), picked: files.picked.includes(file) }));
    const size = (values: typeof entries) => values.reduce((total, value) => total + Buffer.byteLength(value.diff), 0), overLimit = size(entries.filter((entry) => entry.picked)) > REVIEW_LIMITS.diffBytes;
    if (paths && overLimit) throw new MoguriError("review_diff_limit", "The picked files are still larger than 512 KiB of diff. Pick fewer files; nothing was cut silently.", 409);
    return { type: "review.diff", target, totalBytes: size(entries), overLimit, diff: overLimit ? "" : entries.filter((entry) => entry.picked).map((entry) => entry.diff).join(""),
      files: entries.map(({ file, diff, picked }) => ({ path: file.path!, status: file.state === "added" ? "added" : file.state === "removed" ? "deleted" : "modified", bytes: Buffer.byteLength(diff),
        binary: !file.patch, untracked: false, included: picked && !overLimit })) };
  }

  async execute(command: Exclude<ReviewPullRequestCommand, { type: "review.run.start" }>, finish: WorkspaceFinish, signal: AbortSignal): Promise<CommandResult> {
    const owner = this.notes.pullRequest(command.projectId, command.pullRequest);
    if (command.type !== "review.notes.send") return this.notes.settle(owner, command, finish);
    const session = this.notes.session(command.sessionId);
    return this.notes.send(session, owner, command, async () => {
      const { state, events } = await this.observe(owner, signal);
      if (!state.send.sessionIds.includes(session.id)) {
        throw new MoguriError("review_send_chat", state.send.reason ?? "This chat neither owns the pull request's branch nor is linked to it. Nothing was sent.", 409);
      }
      return events;
    }, finish);
  }

  async workItem(owner: PullRequestOwner, found: ProjectPullRequest): Promise<PullRequestWorkItem> {
    const repository = found.target.repository, url = pullRequestUrl(repository, owner.pullRequest), account = repository.split("/")[0]!.toLowerCase();
    const cards = this.host.snapshot().issues.filter((issue) => issue.projectId === owner.projectId && issue.pullRequest?.url.toLowerCase() === url);
    const items: ReviewWorkItem[] = [], contents: NonNullable<ReviewInput["workItem"]>[] = [], skipped: string[] = [];
    const full = (label: string) => {
      if (items.length < REVIEW_LIMITS.workItems) return false;
      skipped.push(`${label}: only the first ${REVIEW_LIMITS.workItems} linked work items are read.`);
      return true;
    };
    for (const card of cards) {
      if (full(`Card #${card.number}`)) continue;
      items.push({ kind: "card", title: card.title, url: card.github?.url ?? card.linear?.url ?? null }); contents.push({ title: card.title, body: card.body, comments: [] });
    }
    for (const reference of closingIssueReferences(`${found.pull.title}\n${found.pull.body}`, repository)) {
      const label = `${reference.repository}#${reference.number}`;
      if (cards.some((card) => card.github?.repo.toLowerCase() === reference.repository.toLowerCase() && card.github.number === reference.number) || full(label)) continue;
      if (reference.repository.split("/")[0]!.toLowerCase() !== account) { skipped.push(`${label}: it belongs to another owner, so it is not read.`); continue; }
      try {
        const { item, url: link } = await readIssueWorkItem(await found.reader(reference.repository), reference.number);
        items.push({ kind: "issue", title: item.title, url: link }); contents.push(item);
      } catch (error) {
        const code = error instanceof MoguriError ? error.code : "";
        if (code === "github_source") skipped.push(`${label}: it is a pull request, not an issue.`);
        else if (code === "github_http_404" || code === "github_http_410") skipped.push(`${label}: GitHub has no such issue, or your account cannot see it.`);
        else throw error;
      }
    }
    const workItem = contents.length < 2 ? contents[0] ?? null : { title: contents.map((item) => item.title).join("; "),
      body: contents.map((item, index) => `Work item ${index + 1}: ${item.title}\n\n${item.body}`).join("\n\n"), comments: contents.flatMap((item) => item.comments) };
    return { workItem, items, skipped };
  }
}
