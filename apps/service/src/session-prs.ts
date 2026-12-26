import {
  defaultBoard, MoguriError, repositoryPrSettled, sameSessionPrScope, sessionPrScope, sessionPullRequestStates, type EventInput, type PullRequestLink, type Session,
  type SessionPrObservation, type SessionPrScope, type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { samePullRequestContent } from "./observation-content.ts";
import { ProjectIntegrations, pullRequestLink } from "./project-integrations.ts";

interface Host {
  snapshot(): Snapshot;
  commit(events: EventInput[]): void;
  assertRoot(root: Pick<SessionPrScope, "projectId" | "workspaceId">, signal: AbortSignal): Promise<void>;
  /** The GitHub read access for this scope: the PR view's CLI account unless hard policy excludes it, else the project's own setting. */
  access?(scope: SessionPrScope): SessionPrScope["access"];
  /** A session's own managed-worktree checkout: GitHub repository (owner/name), current branch and head, or null when detached or unreadable. */
  branch?(root: Root, signal: AbortSignal): Promise<{ repository: string; branch: string; head: string } | null>;
}
/** A managed worktree a session owns: its own, or one per repository of a group chat (D111). */
interface Root { projectId: string; workspaceId: string }
const roots = (session: Session): Root[] => (session.repositories ?? [session]).flatMap(({ projectId, workspaceId }) => projectId && workspaceId ? [{ projectId, workspaceId }] : []);
const relevant = new Set(["session.created", "session.organized", "session.pr_associated", "session.pr_detected", "session.pr_detached", "turn.finished", "session.workspace_bound", "session.deleted", "session.archived",
  "session.restored", "workspace.saved", "change_set.saved", "project.configured", "project.relocated", "project.removed", "board.saved", "issue.saved",
  "github.operation_recorded"]);
export const verifiedMergeAt = (link: PullRequestLink | null | undefined): string | null => link?.state === "merged" && !link.diagnostic ? link.checkedAt : null;
/**
 * With `interactions.detachMergedPrs` on, the events that take a PR off every session that had it linked before this commit saw it merged (D110).
 * A PR that was already merged when it was linked, or when the setting was turned on, stays.
 */
export function mergedPrDetachments(previous: Snapshot, next: Snapshot, primary: readonly StoredEvent[]): EventInput[] {
  if (!next.settings.values.interactions.detachMergedPrs || !primary.some((event) => event.event_type === "session.pr_observed" || event.event_type === "issue.saved")) return [];
  const before = new Map(previous.sessions.map((session) => [session.id, session]));
  return next.sessions.flatMap((session) => {
    const old = before.get(session.id);
    if (!old || session.status === "archived") return [];
    const issue = previous.issues.find((value) => value.id === old.workItemId && value.projectId === old.projectId)?.pullRequest;
    const known = [old.prObservation?.pullRequest, ...(old.prAssociations ?? []).map((value) => value.pullRequest), issue];
    return sessionPullRequestStates(session, next).flatMap((link): EventInput[] => {
      const mergedAt = verifiedMergeAt(link), seen = known.filter((value) => value?.url === link.url);
      return !mergedAt || !seen.length || seen.some((value) => value?.state === "merged") ? [] :
        [{ event_type: "session.pr_detached", profile_id: next.profileId, project_id: session.projectId, session_id: session.id, payload: { url: link.url, actor: "service", mergedAt } }];
    });
  });
}
interface Target { scope: SessionPrScope; primary: boolean; previous?: { scope: SessionPrScope; pullRequest: PullRequestLink } }
/** The primary PR and, since protocol 118 (D65), every associated PR, each bound to its own current scope. */
function targets(session: Session, snapshot: Snapshot): Target[] {
  const primary = sessionPrScope(session, snapshot), observed = session.prObservation;
  const values: Target[] = primary ? [{ scope: primary, primary: true, ...(observed ? { previous: observed } : {}) }] : [];
  for (const association of session.prAssociations ?? []) {
    if (association.profileId !== snapshot.profileId || association.sessionId !== session.id || values.some((value) => value.scope.url === association.scope.url)) continue;
    const scope = sessionPrScope({ ...session, prUrl: association.scope.url }, snapshot);
    if (scope) values.push({ scope, primary: false, previous: association });
  }
  return values;
}
const key = (sessionId: string, url: string) => `${sessionId}\n${url}`;
export class SessionPrObserver {
  private readonly active = new Map<string, { sessionId: string; scope: SessionPrScope; abort: AbortController }>();
  private readonly detecting = new Map<string, AbortController>();
  /** PRs whose project-setting read failed and whose PR-view account read worked. */
  private readonly authenticated = new Set<string>();
  /** Worktree id to the last detection attempt; a finished turn clears its session's, so a PR the agent just opened links at once. */
  private readonly detected = new Map<string, number>();
  private readonly attempted = new Map<string, { sessionId: string; scope: SessionPrScope; at: number; failures: number }>();
  /** PRs to read at the next scan whatever their last read says: a GitHub write Moguri made in their project has just ended. */
  private readonly due = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private queued = false;
  private closed = false;
  private started = false;
  constructor(private readonly host: Host, private readonly integrations: ProjectIntegrations, private readonly interval = 60_000) {}
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.timer = setInterval(() => this.changed(), this.interval); this.timer.unref();
    this.changed();
  }
  close(): void {
    this.closed = true; clearInterval(this.timer);
    for (const value of this.active.values()) value.abort.abort();
    for (const value of this.detecting.values()) value.abort();
    this.active.clear(); this.detecting.clear();
  }
  changed(events?: StoredEvent[]): void {
    if (this.closed || !this.started || events && !events.some((event) => relevant.has(event.event_type))) return;
    const snapshot = this.host.snapshot();
    for (const event of events ?? []) if (event.event_type === "turn.finished") {
      const session = snapshot.sessions.find((value) => value.id === event.session_id);
      for (const root of session ? roots(session) : []) this.detected.delete(root.workspaceId);
    } else if (event.event_type === "github.operation_recorded" && event.payload.operation.status !== "running") {
      // A merge, a push or a review made here changes the PR at once; waiting for the next poll would show the old state for minutes.
      const { projectId, originSessionId } = event.payload.operation;
      for (const session of snapshot.sessions) {
        if (session.id !== originSessionId && session.projectId !== projectId && !session.repositories?.some((value) => value.projectId === projectId)) continue;
        for (const { scope } of targets(session, snapshot)) { const id = key(session.id, scope.url); this.due.add(id); this.attempted.delete(id); }
      }
    }
    for (const [id, attempt] of this.attempted) {
      if (!this.target(snapshot, attempt.sessionId, attempt.scope)) { this.attempted.delete(id); this.due.delete(id); }
    }
    for (const value of this.active.values()) {
      const target = this.target(snapshot, value.sessionId, value.scope);
      if (!target || target.session.status === "archived" || !this.enabled(value.scope, snapshot)) value.abort.abort();
    }
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => { this.queued = false; if (!this.closed) this.scan(); });
  }
  private scan(): void {
    const snapshot = this.host.snapshot();
    this.detect(snapshot);
    for (const session of snapshot.sessions) {
      if (session.status === "archived") continue;
      for (const { scope, primary, previous } of targets(session, snapshot)) {
        if (this.active.size >= 4) return;
        const id = key(session.id, scope.url);
        if (this.active.has(id)) continue;
        const attempted = this.attempted.get(id);
        // Failed reads back off (2, 4, 8 ... up to 30 minutes) so an unreadable PR never floods GitHub or the CLI.
        if (attempted && sameSessionPrScope(attempted.scope, scope) && Date.now() - attempted.at < Math.min(120_000 * 2 ** attempted.failures, 1_800_000)) continue;
        if (!this.enabled(scope, snapshot)) continue;
        if (primary && snapshot.issues.some((issue) => issue.id === session.workItemId && issue.projectId === session.projectId && issue.pullRequest?.url === scope.url)) continue;
        if (previous && sameSessionPrScope(previous.scope, scope) && (previous.pullRequest.state === "merged" && !previous.pullRequest.diagnostic ||
          !this.due.has(id) && previous.pullRequest.checkedAt && Date.now() - Date.parse(previous.pullRequest.checkedAt) < 120_000)) continue;
        const abort = new AbortController(), owned = { sessionId: session.id, scope, abort };
        this.active.set(id, owned); this.due.delete(id);
        const failures = attempted && sameSessionPrScope(attempted.scope, scope) ? attempted.failures : 0;
        this.attempted.set(id, { sessionId: session.id, scope, at: Date.now(), failures });
        void this.read(session, scope, abort.signal).then((ok) => {
          const entry = this.attempted.get(id);
          if (entry && sameSessionPrScope(entry.scope, scope)) entry.failures = ok ? 0 : Math.min(failures + 1, 4);
        }, (error: unknown) => {
          if (!abort.signal.aborted && !this.closed) console.error("Session PR observation failed:", error instanceof MoguriError ? error.code : "session_pr_observation");
        }).finally(() => {
          if (this.active.get(id) === owned) this.active.delete(id);
          if (!this.closed) this.changed();
        });
      }
    }
  }
  /**
   * Links the one open PR whose head is a recently active session's own managed-worktree branch. Shared project checkouts are never
   * matched (several chats share their branch), and a session that already has a PR keeps it. A group chat gets one per repository.
   */
  private detect(snapshot: Snapshot): void {
    if (!this.host.branch) return;
    const now = Date.now();
    for (const session of snapshot.sessions) for (const root of roots(session)) {
      if (this.detecting.size >= 2) return;
      const key = root.workspaceId;
      if (!this.detectable(session, root, snapshot, now) || this.detecting.has(key) || now - (this.detected.get(key) ?? 0) < 120_000) continue;
      const abort = new AbortController();
      this.detecting.set(key, abort); this.detected.set(key, now);
      void this.detectOne(session, root, snapshot, abort.signal).catch((error: unknown) => {
        if (!abort.signal.aborted && !this.closed) console.error(`Session PR detection failed for ${session.id}:`, error instanceof MoguriError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "session_pr_detect");
      }).finally(() => {
        if (this.detecting.get(key) === abort) this.detecting.delete(key);
        if (!this.closed) this.changed();
      });
    }
  }
  private detectable(session: Session, root: Root, snapshot: Snapshot, now: number): boolean {
    return session.status !== "archived" && session.controls.env === "Local" && now - Date.parse(session.updatedAt) < 6 * 3_600_000 &&
      (session.repositories ? repositoryPrSettled(session, root.projectId) : session.prUrl === null && sessionPrScope(session, snapshot) === null) &&
      roots(session).some((value) => value.workspaceId === root.workspaceId) &&
      snapshot.managedWorkspaces.some((workspace) => workspace.id === root.workspaceId && workspace.status === "ready");
  }
  private async detectOne(session: Session, root: Root, snapshot: Snapshot, cancelled: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(30_000)]);
    const checkout = await this.host.branch!(root, signal);
    if (!checkout) return;
    const probe = sessionPrScope({ ...session, prUrl: `https://github.com/${checkout.repository}/pull/1` }, snapshot, root.projectId);
    if (!probe?.root) return;
    const fallback = this.host.access?.(probe);
    let pulls: PullRequestLink[];
    try { pulls = await this.integrations.branchPullRequests(checkout.repository, checkout.branch, probe.access, probe.root, signal); }
    catch (error) {
      if (signal.aborted || !fallback || fallback === probe.access) throw error;
      pulls = await this.integrations.branchPullRequests(checkout.repository, checkout.branch, fallback, probe.root, signal);
    }
    // A PR that was detached from this chat is not linked again by itself, and a group chat may already have this one.
    const known = (value: Session, pull: PullRequestLink) => [...value.prDetached?.map((entry) => entry.url) ?? [], ...value.prAssociations?.map((entry) => entry.scope.url) ?? []].includes(pullRequestLink(pull.url).url);
    pulls = pulls.filter((pull) => !known(session, pull));
    if (pulls.length !== 1) return;
    const [pull] = pulls;
    const current = this.host.snapshot(), latest = current.sessions.find((value) => value.id === session.id);
    if (cancelled.aborted || this.closed || !latest || !this.detectable(latest, root, current, Date.now())) return;
    const after = await this.host.branch!(root, signal);
    if (!after || after.branch !== checkout.branch || after.repository !== checkout.repository) return;
    const scope = sessionPrScope({ ...latest, prUrl: pull!.url }, this.host.snapshot(), root.projectId);
    if (!scope || cancelled.aborted || this.closed) return;
    const fresh = this.host.snapshot(), owner = fresh.sessions.find((value) => value.id === session.id);
    if (!owner || known(owner, pull!) || !this.detectable(owner, root, fresh, Date.now())) return;
    this.host.commit([{ event_type: "session.pr_detected", profile_id: fresh.profileId, project_id: owner.projectId, session_id: session.id,
      payload: { actor: "service", detection: { version: 1, profileId: fresh.profileId, sessionId: session.id, scope, pullRequest: { ...pull!, url: scope.url },
        branch: checkout.branch, headSha: pull!.headSha ?? checkout.head } } }]);
  }
  /** The session and its PR target, only while that target still has exactly this scope. */
  private target(snapshot: Snapshot, sessionId: string, scope: SessionPrScope): { session: Session; target: Target } | null {
    const session = snapshot.sessions.find((session) => session.id === sessionId);
    const target = session && targets(session, snapshot).find((value) => sameSessionPrScope(value.scope, scope));
    return session && target ? { session, target } : null;
  }
  private current(sessionId: string, scope: SessionPrScope): Target | null {
    const snapshot = this.host.snapshot(), found = this.target(snapshot, sessionId, scope);
    return !this.closed && found && found.session.status !== "archived" && this.enabled(scope, snapshot) ? found.target : null;
  }
  private enabled(scope: SessionPrScope, snapshot: Snapshot): boolean {
    return scope.projectId === null || (snapshot.boards.find((board) => board.projectId === scope.projectId) ?? defaultBoard(scope.projectId)).autoRefreshPrs;
  }
  /** Whether the read succeeded; a failure is still retained as a diagnostic when it changed. */
  private async read(session: Session, scope: SessionPrScope, cancelled: AbortSignal): Promise<boolean> {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(30_000)]);
    // The project's own setting first. When that read fails (a private repository read without credentials answers 404, or 403 once the
    // anonymous rate limit runs out), the PR view's account rule applies, and this PR keeps using it while it works.
    const fallback = scope.root === null ? undefined : this.host.access?.(scope), id = key(session.id, scope.url);
    const order = [...new Set(fallback && this.authenticated.has(id) ? [fallback, scope.access] : [scope.access, ...(fallback ? [fallback] : [])])];
    let link = pullRequestLink(scope.url), ok = true, access = order[0]!;
    try {
      for (const [index, candidate] of order.entries()) {
        access = candidate;
        try {
          if (access === "gh-cli") await this.host.assertRoot(scope, signal);
          signal.throwIfAborted();
          if (!this.current(session.id, scope)) return true;
          link = await this.integrations.pullRequest(link, { githubAccess: access }, scope.root, signal, { checks: true });
          if (access === "gh-cli") await this.host.assertRoot(scope, signal);
          if (access !== scope.access) this.authenticated.add(id); else this.authenticated.delete(id);
          break;
        } catch (error) {
          if (signal.aborted || index === order.length - 1) throw error;
        }
      }
    } catch (error) {
      if (cancelled.aborted || !this.current(session.id, scope)) return true;
      ok = false;
      const diagnostic = error instanceof MoguriError ? error.message : "The exact linked PR could not be verified. No alternate root or GitHub account was used.";
      console.error(`Session PR observation unavailable for ${scope.url} (${access}):`, error instanceof MoguriError ? `${error.code}: ${error.message}` : "session_pr_read");
      // The last state GitHub reported stays on screen next to the reason it could not be checked again. A stale "ready to merge" does not.
      const known = this.current(session.id, scope)?.previous, { readyToMerge: _stale, ...last } = known && sameSessionPrScope(known.scope, scope) ? known.pullRequest : link;
      link = { ...last, checkedAt: new Date().toISOString(), diagnostic };
    }
    const target = cancelled.aborted ? null : this.current(session.id, scope);
    if (!target) return ok;
    const previous = target.previous;
    // Polling cadence lives in `attempted`; only changed or ready-to-merge evidence becomes durable history.
    if (previous && sameSessionPrScope(previous.scope, scope) && link.readyToMerge !== true && samePullRequestContent(previous.pullRequest, link)) return ok;
    const observation: SessionPrObservation = { version: 1, profileId: this.host.snapshot().profileId, sessionId: session.id, scope, pullRequest: link };
    this.host.commit([{ event_type: "session.pr_observed", profile_id: observation.profileId, project_id: session.projectId,
      session_id: session.id, payload: { observation } }]);
    return ok;
  }
}
