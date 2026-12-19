import { createHash } from "node:crypto";
import {
  defaultProjectConfiguration, MoguriError, sessionPrScope, sessionPullRequestUrls, type EventInput, type GroupPrOutcome, type GroupRepositoryPr,
  type ModelAdviceSource, type OpenPullRequestsInput, type PullRequestLink, type Session, type Snapshot,
} from "../../../packages/protocol/src/index.ts";
import type { GithubAction, GithubScope } from "../../../packages/protocol/src/github-workflows.ts";
import type { GitHubWorkflows, GitToolAuthority } from "./github-workflows.ts";
import type { ManagedWorkspaces } from "./managed-workspaces.ts";
import { gitUpstreamRemote, readGit } from "./project-git.ts";
import { pullRequestLink, type ProjectIntegrations } from "./project-integrations.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

interface Host {
  snapshot(): Snapshot;
  commit(events: EventInput[]): void;
  finish(id: string, digest: string): WorkspaceFinish;
  github: GitHubWorkflows;
  integrations: ProjectIntegrations;
  managed: Pick<ManagedWorkspaces, "inspect">;
}
/** An approved agent call, under its own guard. Without one, the user asked. */
export interface GroupPrAgent { source: ModelAdviceSource; authority: GitToolAuthority }
type ProjectContext = Awaited<ReturnType<GitHubWorkflows["projectContext"]>>;
interface Entry extends GroupRepositoryPr { context: ProjectContext | null }
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const message = (error: unknown) => error instanceof MoguriError ? error.message : "It failed for an unknown reason. The Moguri log has the details.";
const names = (entries: readonly { name: string }[]) => entries.map((entry) => entry.name).join(", ");

const START = "<!-- related-pull-requests -->", END = "<!-- /related-pull-requests -->";
/** The body with its "Related pull requests" list replaced, or added at the end. Text outside that list is never touched. */
export function withRelatedPullRequests(body: string, related: readonly Pick<PullRequestLink, "repo" | "number">[]): string {
  const start = body.indexOf(START), end = start < 0 ? -1 : body.indexOf(END, start);
  const section = related.length ? `${START}\n### Related pull requests\n\n${related.map((link) => `- ${link.repo}#${link.number}`).join("\n")}\n${END}` : "";
  if (end >= 0) return `${body.slice(0, start)}${section}${body.slice(end + END.length)}`;
  return section ? `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${section}` : body;
}

/** Protocol 135 (D111): one draft pull request for every changed repository of a Local group chat, each linked to the others. */
export class GroupPullRequests {
  private readonly opening = new Set<string>();
  constructor(private readonly host: Host) {}
  private group(sessionId: string): Session & { repositories: NonNullable<Session["repositories"]> } {
    const session = this.host.snapshot().sessions.find((value) => value.id === sessionId);
    if (!session) throw new MoguriError("session_missing", "Choose an existing chat.", 404);
    if (!session.repositories || session.controls.env !== "Local" || session.status === "archived") {
      throw new MoguriError("group_prs_scope", "Only an open Local group chat can open pull requests for its repositories. Nothing was pushed.", 409);
    }
    return { ...session, repositories: session.repositories };
  }
  async read(sessionId: string, requested?: AbortSignal): Promise<GroupRepositoryPr[]> {
    const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(requested ? [requested] : [])]);
    return (await this.entries(this.group(sessionId), signal)).map(({ context: _context, ...entry }) => entry);
  }
  private entries(session: ReturnType<GroupPullRequests["group"]>, signal: AbortSignal): Promise<Entry[]> {
    return Promise.all(session.repositories.map(async (binding): Promise<Entry> => {
      const entry: Entry = { projectId: binding.projectId, name: binding.name, workspaceId: binding.workspaceId ?? null, branch: null, head: null, commits: 0,
        state: "unavailable", reason: null, repository: null, base: null, behind: false, pullRequest: null, context: null };
      if (!binding.workspaceId) return { ...entry, reason: "It isn't a Git repository with its own worktree in this chat." };
      try { return await this.entry(entry, binding.workspaceId, session.id, signal); }
      catch (error) {
        if (signal.aborted) throw error;
        console.error(`Pull request state of ${binding.name} could not be read:`, error instanceof MoguriError ? error.code : error);
        return { ...entry, reason: message(error) };
      }
    }));
  }
  private async entry(entry: Entry, workspaceId: string, sessionId: string, signal: AbortSignal): Promise<Entry> {
    const { workspace, branch, head, status, diagnostic } = await this.host.managed.inspect(workspaceId, signal);
    entry.branch = branch; entry.head = head;
    if (!branch || !head) { entry.reason = diagnostic ?? "Its worktree has no branch checked out."; return entry; }
    const remote = await gitUpstreamRemote(workspace.path, signal), known = this.configuration(entry.projectId).values.repo.mainBranch;
    const published = remote ? (await readGit(workspace.path, ["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}/${known}`], signal)).trim() : "";
    entry.commits = Number((await readGit(workspace.path, ["rev-list", "--count", head, `^${workspace.baseCommit}`, ...(published ? [`^${published}`] : [])], signal)).trim());
    if (!Number.isSafeInteger(entry.commits)) throw new MoguriError("group_prs_git", "Git returned no commit count. Nothing was guessed.", 409);
    entry.state = status ? "uncommitted" : "unchanged";
    if (status) entry.reason = "It has changes that aren't committed yet.";
    if (!entry.commits) return entry;
    const context = await this.host.github.projectContext(this.scope(entry, sessionId), undefined, undefined, undefined, signal);
    entry.context = context; entry.repository = context.repository; entry.base = context.defaultBranch;
    if ([context.defaultBranch, "main", "master"].includes(branch)) return { ...entry, state: "unavailable", reason: `Its worktree is on ${branch}. A pull request needs its own branch.` };
    const links = await this.host.integrations.branchPullRequests(context.repository, branch, this.access(entry.projectId), workspace.path, signal, "all");
    const open = links.find((link) => link.state === "open"), ended = links.find((link) => link.headSha === head);
    if (open) { entry.pullRequest = open; entry.behind = open.headSha !== head; }
    if (status) return entry;
    if (open) return { ...entry, state: "open" };
    return ended ? { ...entry, state: "unchanged", pullRequest: ended, reason: `Pull request #${ended.number} with these commits is already ${ended.state}.` } : { ...entry, state: "ready" };
  }
  private configuration(projectId: string) {
    return this.host.snapshot().projectConfigurations.find((value) => value.projectId === projectId) ?? defaultProjectConfiguration(projectId);
  }
  private access(projectId: string) {
    return this.host.github.controllerAccountAllowed() ? "gh-cli" as const : this.configuration(projectId).values.repo.githubAccess;
  }
  private scope(entry: Pick<Entry, "projectId" | "workspaceId">, sessionId: string): GithubScope {
    return { env: "Local", projectId: entry.projectId, workspaceId: entry.workspaceId!, sessionId };
  }
  /** One result per selected repository. A failure in one never hides what happened in the others. */
  async open(sessionId: string, input: OpenPullRequestsInput, intentId: string, requested: AbortSignal, agent?: GroupPrAgent): Promise<GroupPrOutcome[]> {
    const session = this.group(sessionId), signal = AbortSignal.any([requested, AbortSignal.timeout(15 * 60_000)]);
    if (!agent && session.turnId) throw new MoguriError("group_prs_busy", "Wait for the running turn to end, or stop it. Nothing was pushed.", 409);
    if (this.opening.has(sessionId)) throw new MoguriError("group_prs_busy", "This chat's pull requests are already being opened.", 409);
    this.opening.add(sessionId);
    try {
      const entries = await this.entries(session, signal), selected = this.selected(entries, input);
      const uncommitted = selected.filter(({ entry }) => entry.state === "uncommitted").map(({ entry }) => entry);
      if (uncommitted.length) throw new MoguriError("group_prs_uncommitted", `Commit or discard the changes in ${names(uncommitted)} first. Nothing was pushed.`, 409);
      const outcomes: GroupPrOutcome[] = [];
      for (const { entry, title, body } of selected) outcomes.push(await this.publish(session.id, entry, { title, body }, intentId, signal, agent));
      await this.relate(session.id, entries, outcomes, intentId, signal, agent);
      return outcomes;
    } finally { this.opening.delete(sessionId); }
  }
  private selected(entries: Entry[], input: OpenPullRequestsInput): { entry: Entry; title: string; body: string }[] {
    if (!input.repositories) return entries.map((entry) => ({ entry, title: input.title, body: input.body }));
    const selected = input.repositories.map((value) => {
      const matches = entries.filter((entry) => entry.projectId === value.repository || entry.name.toLowerCase() === value.repository.trim().toLowerCase());
      if (matches.length !== 1) throw new MoguriError("group_prs_repository", `This chat has no repository ${value.repository}. It has ${names(entries)}.`, 404);
      return { entry: matches[0]!, title: value.title ?? input.title, body: value.body ?? input.body };
    });
    if (new Set(selected.map(({ entry }) => entry.projectId)).size !== selected.length) throw new MoguriError("group_prs_repository", "Name each repository once.", 409);
    return selected;
  }
  private async publish(sessionId: string, entry: Entry, text: { title: string; body: string }, intentId: string, signal: AbortSignal, agent?: GroupPrAgent): Promise<GroupPrOutcome> {
    const outcome = (result: GroupPrOutcome["result"], reason: string | null = null): GroupPrOutcome =>
      ({ projectId: entry.projectId, name: entry.name, url: entry.pullRequest?.url ?? null, result, reason });
    if (entry.state === "unchanged") return outcome("unchanged", entry.reason);
    if (entry.state === "unavailable") return outcome(entry.commits ? "failed" : "unchanged", entry.reason);
    try {
      const context = entry.context!, scope = this.scope(entry, sessionId), run = (stage: string, action: GithubAction) => this.act(scope, action, [intentId, entry.projectId, stage], signal, agent);
      if (entry.pullRequest && !entry.behind) { this.link(sessionId, entry); return outcome("current"); }
      const pushed = await run("push", { kind: "git.push", remote: context.remote.name, branch: entry.branch!, forceWithLease: false });
      if (pushed.result?.head !== entry.head) throw new MoguriError("group_prs_head", "The pushed commit isn't the one that was reviewed. Inspect the branch before trying again.", 409);
      if (entry.pullRequest) {
        entry.pullRequest = { ...entry.pullRequest, headSha: entry.head! };
        this.link(sessionId, entry); return outcome("updated");
      }
      const created = (await run("pull-request", { kind: "github.pr.create", repository: context.repository, account: context.account, ...text,
        base: context.defaultBranch, head: entry.branch!, draft: true })).result?.resource;
      if (!created?.url || created.kind !== "pull" || created.state !== "open") throw new MoguriError("group_prs_response", "GitHub did not confirm the new pull request. Check the repository before trying again.", 409);
      entry.pullRequest = { ...pullRequestLink(created.url), state: "open", draft: created.draft ?? null, headSha: entry.head!, checkedAt: new Date().toISOString(), diagnostic: null };
      this.link(sessionId, entry);
      return outcome("opened");
    } catch (error) {
      console.error(`Opening a pull request for ${entry.name} failed:`, error instanceof MoguriError ? error.code : error);
      return outcome("failed", message(error));
    }
  }
  private link(sessionId: string, entry: Entry): void {
    const snapshot = this.host.snapshot(), session = this.group(sessionId), pull = entry.pullRequest!;
    if (sessionPullRequestUrls(session, snapshot).includes(pull.url)) return;
    const scope = sessionPrScope({ ...session, prUrl: pull.url }, snapshot, entry.projectId);
    if (!scope) throw new MoguriError("group_prs_link", `${pull.url} is open, but its repository changed in this chat, so it wasn't linked here.`, 409);
    this.host.commit([{ event_type: "session.pr_detected", profile_id: snapshot.profileId, project_id: session.projectId, session_id: session.id,
      payload: { actor: "service", detection: { version: 1, profileId: snapshot.profileId, sessionId: session.id, scope, pullRequest: pull, branch: entry.branch!, headSha: entry.head! } } }]);
  }
  /** Every open pull request of the chat names the others, so a reviewer of one finds the rest of the change. */
  private async relate(sessionId: string, entries: Entry[], outcomes: GroupPrOutcome[], intentId: string, signal: AbortSignal, agent?: GroupPrAgent): Promise<void> {
    const open = entries.filter((entry) => entry.context && entry.pullRequest?.state === "open");
    if (open.length < 2 || !outcomes.some((outcome) => outcome.result !== "unchanged" && outcome.result !== "failed")) return;
    for (const entry of open) {
      const { repository, account, accountId } = entry.context!, scope = this.scope(entry, sessionId), number = entry.pullRequest!.number;
      try {
        const { item } = await this.host.github.projectItem(scope, { repository, account, accountId, kind: "pull", number }, signal);
        const current = item.body ?? "", body = withRelatedPullRequests(current, open.filter((other) => other !== entry).map((other) => other.pullRequest!));
        if (body !== current) await this.act(scope, { kind: "github.pr.update", repository, account, number, body }, [intentId, entry.projectId, "related"], signal, agent);
      } catch (error) {
        console.error(`Linking the related pull requests of ${entry.name} failed:`, error instanceof MoguriError ? error.code : error);
        const outcome = outcomes.find((value) => value.projectId === entry.projectId);
        if (outcome) outcome.reason = `Its pull request is open, but doesn't list the related ones: ${message(error)}`;
      }
    }
  }
  /** The same reviewed operation the pull request view and git_write use, so policy, deny rules, leases and records apply unchanged. */
  private async act(scope: GithubScope, action: GithubAction, intent: string[], signal: AbortSignal, agent?: GroupPrAgent) {
    const { github } = this.host;
    signal.throwIfAborted(); agent?.authority.guard();
    const preview = agent ? await github.toolPreview(scope, action, agent.authority) : await this.preview(scope, action, signal);
    const admitted = await github.execute({ type: "github.execute", scope, action, expectedDigest: preview.digest, confirmations: preview.document.confirmations, confirm: true },
      this.host.finish(`group-pr-${digest(intent)}`, digest([intent, action, preview.digest])), agent?.source, undefined, agent?.authority);
    const read = await github.settled(admitted.id!, 150_000, signal);
    if (!read) throw new MoguriError("group_prs_unsettled", "GitHub or Git has not finished yet. Check the repository before trying again.", 409);
    if (read.operation.status !== "completed") throw new MoguriError("group_prs_failed", read.operation.diagnostic ?? "The operation did not complete. Check the repository before trying again.", 409);
    return read;
  }
  private async preview(scope: GithubScope, action: GithubAction, signal: AbortSignal) {
    const value = await this.host.github.query({ type: "github.preview", scope, action }, signal);
    if (value.type !== "github.preview") throw new MoguriError("group_prs_response", "The Git review changed its response type. Nothing was published.", 409);
    return value.preview;
  }
}
