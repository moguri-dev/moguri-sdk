import { handedOver, isOneChatFeed } from "../../../packages/protocol/src/one-chat.ts";
import { randomUUID } from "node:crypto";
import { terminalAutomationRun, type Attention, type AttentionAutomation, type EventInput, type PullRequestLink, type ReviewRun, type Session, type Snapshot, type StoredEvent } from "../../../packages/protocol/src/index.ts";
import { scriptReviewNeedsApproval } from "../../../packages/protocol/src/script-reviews.ts";

/**
 * D58: each automation run's start (its chat exists) and its outcome become Inbox entries linked to the run's chat.
 * The outcome supersedes the run's still-active start entry. Every (run, status) pair is raised at most once, so a read or
 * deleted entry never reappears, and an entry is a notification only: it never answers, approves or resumes anything.
 */
export function automationAttention(snapshot: Pick<Snapshot, "profileId" | "attention">, events: readonly EventInput[]): EventInput[] {
  const runs = events.flatMap((event) => event.event_type === "automation.run_recorded" ? [event.payload.run] : []);
  if (!runs.length) return [];
  const out: EventInput[] = [], raised = new Set<string>(), cleared = new Set<string>();
  const known = (runId: string, status: AttentionAutomation["status"]) => raised.has(`${runId}:${status}`) ||
    snapshot.attention.some((entry) => entry.reason === "automation" && entry.automation?.runId === runId && entry.automation.status === status);
  for (const [index, run] of runs.entries()) {
    // A run's only transition into running is from its revision-0 start, when its chat was created.
    const started = run.status === "running" && run.revision === 1;
    if (!started && !terminalAutomationRun(run) || started && runs.slice(index + 1).some((later) => later.id === run.id && terminalAutomationRun(later))) continue;
    const status = run.status as AttentionAutomation["status"];
    if (known(run.id, status)) continue;
    raised.add(`${run.id}:${status}`);
    if (!started) {
      const ids = snapshot.attention.filter((entry) => entry.reason === "automation" && entry.automation?.runId === run.id && entry.active && !entry.deleted && !cleared.has(entry.id)).map((entry) => entry.id);
      for (const id of ids) cleared.add(id);
      if (ids.length) out.push({ event_type: "attention.cleared", profile_id: snapshot.profileId, payload: { attentionIds: ids } });
    }
    const attention: Attention = { id: randomUUID(), sessionId: run.sessionId, projectId: run.projectId, kind: status === "completed" ? "done" : "bell",
      reason: "automation", source: "state", messageId: run.id, acknowledged: false, active: true, createdAt: run.updatedAt,
      automation: { automationId: run.automationId, runId: run.id, runRevision: run.revision, name: run.name, status } };
    out.push({ event_type: "attention.raised", profile_id: snapshot.profileId, project_id: run.projectId, payload: { attention } });
  }
  return out;
}

export function scriptReviewAttention(snapshot: Pick<Snapshot, "profileId" | "scriptReviews" | "attention" | "sessions">): EventInput[] {
  const events: EventInput[] = [];
  const pending = new Set(snapshot.scriptReviews.filter(scriptReviewNeedsApproval).map((review) => review.id));
  const cleared = snapshot.attention.filter((entry) => entry.reason === "script-review" && entry.active && !pending.has(entry.messageId ?? "")).map((entry) => entry.id);
  if (cleared.length) events.push({ event_type: "attention.cleared", profile_id: snapshot.profileId, payload: { attentionIds: cleared } });
  for (const review of snapshot.scriptReviews) {
    if (!pending.has(review.id) || snapshot.attention.some((entry) => entry.reason === "script-review" && entry.messageId === review.id)) continue;
    const session = snapshot.sessions.find((session) => session.id === review.sessionId);
    if (!session || session.kind === "subagent") continue;
    const attention: Attention = { id: randomUUID(), sessionId: session.id, projectId: review.projectId, kind: "bell",
      reason: "script-review", source: "state", messageId: review.id, acknowledged: false, active: true, createdAt: review.inspectedAt };
    events.push({ event_type: "attention.raised", profile_id: snapshot.profileId, project_id: review.projectId, session_id: session.id, payload: { attention } });
  }
  return events;
}

// An ask without a question mark. "Let me know if you have questions" closes many finished replies and asks nothing.
const ASKS = /\b(?:let me know (?:which|what|how|when|where|who|whether|if (?:you(?:'d|’d| would| want| prefer| agree| approve)|i should|that works|this works|it's ok))|tell me (?:which|what|how|when|where|whether|if)|please (?:confirm|choose|pick|decide|advise|clarify|approve|specify|provide)|(?:it's |it is )?(?:your call|up to you)|waiting (?:for|on) (?:you|your)|(?:i |i'll |i will |still )?need (?:your|you to)|(?:once|when|after) you (?:confirm|approve|decide|choose|reply)|say the word)\b/i;
/**
 * Whether a finished reply probably waits for the user: its last line is a question, or its last paragraph asks something and then adds
 * a remark. Only a hint for Inbox and badges; it is never recorded as a question, an answer or a permission.
 */
export function likelyQuestion(text: string): boolean {
  const visible = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  const paragraph = (visible.split(/\n\s*\n/).filter((part) => part.trim()).at(-1) ?? "").split(/\n+/).map((line) => line.trim())
    .filter((line) => line && !/^(?:>|https?:\/\/|[-*]\s*$)/.test(line));
  const last = paragraph.at(-1) ?? "";
  if (last.length >= 8 && last.length <= 1500 && /[?？]\s*[*_)"”]*$/.test(last)) return true;
  const closing = paragraph.join(" ");
  if (closing.length < 8 || closing.length > 1500) return false;
  return ASKS.test(closing) || /(?:^|[.!:]\s+)(?:want me|should i|shall i|do you|would you|could you|can you|which|what would you|how would you|is that ok|ok to)\b[^.!?？]*[?？](?:\s|$)/i.test(closing);
}
const readyEntries = (snapshot: Snapshot, session: Session) =>
  snapshot.attention.filter((entry) => entry.reason === "pr-ready" && entry.sessionId === session.id && entry.pullRequest);
const clearReady = (snapshot: Snapshot, session: Session, entries: Attention[]): EventInput[] => entries.length ? [{ event_type: "attention.cleared",
  profile_id: snapshot.profileId, project_id: session.projectId, session_id: session.id, payload: { attentionIds: entries.map((entry) => entry.id) } }] : [];
/** One entry per mergeable head. It goes away when the PR moves on; a deleted one stays gone for that head. Merging stays the user's own action. */
function readyPullRequest(snapshot: Snapshot, session: Session, link: PullRequestLink, createdAt: string): EventInput[] {
  // A failed read or a merge state GitHub is still computing says nothing new about an open PR.
  if (link.diagnostic || link.state === "unknown" || link.state === "open" && link.readyToMerge === undefined) return [];
  const known = readyEntries(snapshot, session).filter((entry) => entry.pullRequest!.url === link.url);
  const ready = link.state === "open" && link.readyToMerge === true && link.headSha ? link.headSha : null;
  const events = clearReady(snapshot, session, known.filter((entry) => entry.active && entry.pullRequest!.headSha !== ready));
  if (!ready || session.status === "archived" || known.some((entry) => (entry.active || entry.deleted) && entry.pullRequest!.headSha === ready)) return events;
  const attention: Attention = { id: randomUUID(), sessionId: session.id, projectId: session.projectId, kind: "bell", reason: "pr-ready", source: "state", messageId: null,
    acknowledged: false, active: true, createdAt, pullRequest: { url: link.url, repo: link.repo, number: link.number, headSha: ready } };
  return [...events, { event_type: "attention.raised", profile_id: snapshot.profileId, project_id: session.projectId, session_id: session.id, payload: { attention } }];
}
/** Protocol 147 (D132): a new review of the same change replaces the last one's entry. A run the user stopped raises none. */
function reviewAttention(snapshot: Snapshot, run: ReviewRun, projectId: string | null, createdAt: string): EventInput[] {
  const owner = { profile_id: snapshot.profileId, ...(projectId === null ? {} : { project_id: projectId }), ...(run.sessionId === null ? {} : { session_id: run.sessionId }) };
  const pullRequest = run.target.kind === "pull-request" ? { repository: run.target.repository, number: run.target.number } : null;
  if (run.status === "running") {
    const ids = snapshot.attention.filter((entry) => entry.reason === "review-run" && entry.active && entry.sessionId === run.sessionId && entry.projectId === projectId &&
      entry.review?.pullRequest?.repository === pullRequest?.repository && entry.review?.pullRequest?.number === pullRequest?.number).map((entry) => entry.id);
    return ids.length ? [{ event_type: "attention.cleared", ...owner, payload: { attentionIds: ids } }] : [];
  }
  if (run.status === "stopped" || snapshot.attention.some((entry) => entry.reason === "review-run" && entry.messageId === run.id)) return [];
  const attention: Attention = { id: randomUUID(), sessionId: run.sessionId, projectId, kind: run.status === "finished" ? "done" : "bell", reason: "review-run", source: "state",
    messageId: run.id, acknowledged: false, active: true, createdAt, review: { runId: run.id, status: run.status, pullRequest, notes: run.noteIds.length } };
  return [{ event_type: "attention.raised", ...owner, payload: { attention } }];
}
/** `automationRuns` are run records derived in the same commit; they are not in `events` or `snapshot` yet. */
export function attentionEvents(snapshot: Snapshot, events: StoredEvent[], automationRuns: readonly EventInput[] = []): EventInput[] {
  const derived: EventInput[] = automationAttention(snapshot, [...events, ...automationRuns]);
  const settledQuestionSessions = new Set<string>();
  for (const event of events) {
    if (event.event_type === "my_work.refresh_recorded" && event.payload.refresh.status !== "running") {
      const refresh = event.payload.refresh;
      if (refresh.inspection) continue;
      const active = snapshot.attention.filter((entry) => entry.reason === "my-work" && entry.active);
      const clear = active.filter((entry) => {
        const old = snapshot.myWorkRefreshes.find((value) => value.id === entry.myWork?.refreshId)?.attention.find((value) => value.itemId === entry.messageId);
        const current = refresh.attention.find((value) => value.itemId === entry.messageId);
        return current ? current.fingerprint !== entry.myWork?.fingerprint :
          old?.sourceIds.every((id) => refresh.sources.some((source) => source.source.id === id && source.status === "complete"));
      }).map((entry) => entry.id);
      if (clear.length) derived.push({ event_type: "attention.cleared", profile_id: snapshot.profileId, payload: { attentionIds: clear } });
      for (const summary of refresh.attention) {
        if (!summary.sourceIds.some((id) => {
          const original = refresh.sources.find((source) => source.source.id === id)?.source;
          const current = snapshot.myWorkSources.find((source) => source.id === id);
          return original && current?.enabled && JSON.stringify(current) === JSON.stringify(original) &&
            original.binding.policyRevision === snapshot.policy.revision && original.binding.permissionRevision === snapshot.settings.permissionRevision;
        })) continue;
        if (snapshot.attention.some((entry) => entry.reason === "my-work" && (entry.active || entry.deleted) &&
          entry.messageId === summary.itemId && entry.myWork?.fingerprint === summary.fingerprint)) continue;
        const attention: Attention = { id: randomUUID(), sessionId: null, projectId: null, kind: "bell", reason: "my-work",
          source: "state", messageId: summary.itemId, acknowledged: false, active: true, createdAt: event.timestamp,
          myWork: { refreshId: refresh.id, revision: refresh.revision, fingerprint: summary.fingerprint } };
        derived.push({ event_type: "attention.raised", profile_id: snapshot.profileId, payload: { attention } });
      }
      continue;
    }
    if (event.event_type === "review.run_started" || event.event_type === "review.run_finished") {
      derived.push(...reviewAttention(snapshot, event.payload.run, event.project_id ?? null, event.timestamp));
      continue;
    }
    const session = snapshot.sessions.find((session) => session.id === event.session_id);
    if (!session || session.kind === "subagent") continue;
    const clear = () => {
      const ids = snapshot.attention.filter((entry) => entry.sessionId === session.id && entry.active && !["ci", "my-work", "script-review", "automation", "pr-ready", "review-run"].includes(entry.reason) &&
        !(entry.reason === "failed" && session.toolRecovery?.turnId === session.turnId && session.toolRecovery.callId === entry.messageId)).map((entry) => entry.id);
      if (ids.length) derived.push({ event_type: "attention.cleared", profile_id: snapshot.profileId, project_id: session.projectId, session_id: session.id, payload: { attentionIds: ids } });
    };
    if (event.event_type === "github.operation_recorded") {
      const operation = event.payload.operation;
      if (!operation.ci || operation.status === "running" || operation.originSessionId !== session.id ||
        snapshot.attention.some((entry) => entry.reason === "ci" && entry.messageId === operation.id)) continue;
      const attention: Attention = { id: randomUUID(), sessionId: session.id, projectId: operation.projectId,
        kind: "bell", reason: "ci", source: "state", messageId: operation.id, operationRevision: operation.revision,
        acknowledged: false, active: true, createdAt: event.timestamp };
      derived.push({ event_type: "attention.raised", profile_id: snapshot.profileId, project_id: operation.projectId,
        session_id: session.id, payload: { attention } });
      continue;
    }
    if (event.event_type === "session.pr_observed") { derived.push(...readyPullRequest(snapshot, session, event.payload.observation.pullRequest, event.timestamp)); continue; }
    if (event.event_type === "session.pr_detached" || event.event_type === "session.archived") {
      const url = event.event_type === "session.pr_detached" ? event.payload.url : undefined;
      derived.push(...clearReady(snapshot, session, readyEntries(snapshot, session).filter((entry) => entry.active && (!url || entry.pullRequest!.url === url))));
      continue;
    }
    if (event.event_type === "question.answered" || event.event_type === "question.cancelled") {
      // A batch keeps its one question attention until its last open question settles.
      if (!session.pendingQuestionId && !settledQuestionSessions.has(session.id)) { settledQuestionSessions.add(session.id); clear(); }
      continue;
    }
    if (event.event_type === "turn.started" || event.event_type === "tool.decided") { clear(); continue; }
    let kind: Attention["kind"] | undefined;
    let reason: Attention["reason"] = "completed";
    let source: Attention["source"] = "state";
    let messageId: string | null = null;
    if (event.event_type === "tool.requested" && session.pendingApproval) { kind = "bell"; reason = "approval"; messageId = event.payload.approval.id; }
    if (event.event_type === "question.asked") {
      if (event.payload.question.batch && event.payload.question.batch.index > 0) continue;
      kind = "question"; reason = "question"; messageId = event.payload.question.id;
    }
    if (event.event_type === "turn.recovery_entered") { kind = "bell"; reason = "failed"; messageId = event.payload.recovery.callId; }
    if (event.event_type === "turn.finished") {
      if (event.payload.outcome === "completed") {
        if (session.queue.some((item) => !item.held && item.delivery !== "steer")) { clear(); continue; }
        // D151: handing a message over is not a result. The task it started raises its own entry.
        if (isOneChatFeed(snapshot, session.id) && handedOver(session, event.turn_id!)) { clear(); continue; }
        const message = session.messages.findLast((message) => message.role === "assistant");
        const question = likelyQuestion(message?.text ?? "");
        kind = question ? "question" : "done"; reason = question ? "question" : "completed"; source = question ? "heuristic" : "state"; messageId = message?.id ?? null;
      } else if (["partial", "failed"].includes(event.payload.outcome)) { kind = "bell"; reason = "failed"; messageId = event.id; }
    }
    if (!kind) continue;
    clear();
    const attention: Attention = { id: randomUUID(), sessionId: session.id, projectId: session.projectId, kind, reason, source, messageId, acknowledged: false, active: true, createdAt: event.timestamp };
    derived.push({ event_type: "attention.raised", profile_id: snapshot.profileId, project_id: session.projectId, session_id: session.id, payload: { attention } });
  }
  return events.some((event) => event.event_type === "script.review_recorded" || event.event_type === "script.review_approved") ?
    [...derived, ...scriptReviewAttention(snapshot)] : derived;
}
