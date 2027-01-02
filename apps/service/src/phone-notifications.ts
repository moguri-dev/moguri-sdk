import { attentionDescription, attentionSnoozed, externalFollowed, externalSessionTitle, phoneNotificationKind, type Attention, type ExternalSession, type ExternalSessionState, type PhoneNotification, type Snapshot, type StoredEvent } from "../../../packages/protocol/src/index.ts";

const TITLE_LIMIT = 100, BODY_LIMIT = 240, REPLAY_LIMIT = 50, REPLAY_AGE_MS = 24 * 60 * 60_000;

/** One event's effect on the phones: something to tell, or earlier notifications that no longer apply. */
export interface PhoneNotice { seq: number; notification?: PhoneNotification; dismiss?: string[] }

const bounded = (text: string, limit: number) => {
  const characters = Array.from(text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim());
  return characters.length > limit ? `${characters.slice(0, limit - 3).join("").trimEnd()}...` : characters.join("");
};
/** A response as one plain line: code fences, headings, emphasis, link targets and list marks say nothing in a notification. */
export const plainPreview = (markdown: string) => bounded(markdown.replace(/```[^\n]*\n?/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "").replace(/(\*\*|__|`)/g, ""), BODY_LIMIT);

const stoppedId = (sessionId: string) => `stopped:${sessionId}`;
const externalId = (requestId: string) => `external:${requestId}`;
/** One notification per external session for how its work stands, so a later state replaces an earlier one. */
const externalStateId = (externalSessionId: string) => `external-state:${externalSessionId}`;
/** What a change of an external session's state tells a phone. Only real work ending counts, not every listing. */
function externalKind(from: ExternalSessionState, session: ExternalSession): PhoneNotification["kind"] | null {
  const ran = from === "working" || from === "waiting";
  switch (session.state) {
    case "idle": return from === "working" ? "finished" : null;
    case "done": return ran ? "finished" : null;
    case "failed": return ran ? "failed" : null;
    case "stopped": return ran ? "stopped" : null;
    // With the hook, the request itself notifies, with its content.
    case "waiting": return session.source.hooked ? null : "needs-input";
    default: return null;
  }
}
function externalContent(snapshot: Snapshot, session: ExternalSession, text: string): Pick<PhoneNotification, "title" | "body"> {
  if (!snapshot.settings.values.notifications.previewContent) return {};
  const body = plainPreview(text);
  return { title: bounded(externalSessionTitle(session), TITLE_LIMIT), ...(body ? { body } : {}) };
}

function content(snapshot: Snapshot, sessionId: string | null, text: string): Pick<PhoneNotification, "title" | "body"> {
  if (!snapshot.settings.values.notifications.previewContent) return {};
  const session = snapshot.sessions.find((session) => session.id === sessionId), title = session ? bounded(session.title, TITLE_LIMIT) : "", body = plainPreview(text);
  return { ...(title ? { title } : {}), ...(body ? { body } : {}) };
}
function attentionText(attention: Attention, snapshot: Snapshot): string {
  // A finished turn, and a reply that only looks like a question, show the start of that exact response.
  if (attention.reason === "completed" || attention.source === "heuristic") {
    return snapshot.sessions.find((session) => session.id === attention.sessionId)?.messages.find((message) => message.id === attention.messageId)?.text ?? "";
  }
  const failure = attention.reason === "failed" ? snapshot.sessions.find((session) => session.id === attention.sessionId)?.lastError : null;
  return failure || attentionDescription(attention, snapshot);
}

/** What these events mean for the profile's phones, in event order. `snapshot` must already include them. */
export function phoneNotices(snapshot: Snapshot, events: readonly StoredEvent[]): PhoneNotice[] {
  const notices: PhoneNotice[] = [];
  for (const event of events) {
    if (event.profile_id !== snapshot.profileId) continue;
    if (event.event_type === "attention.raised") {
      const raised = event.payload.attention, attention = snapshot.attention.find((entry) => entry.id === raised.id);
      const ci = raised.reason === "ci" ? snapshot.githubOperations.find((operation) => operation.id === raised.messageId)?.ci?.state : undefined;
      const kind = attention?.active && !attention.acknowledged && !attention.deleted && !attentionSnoozed(attention) ? phoneNotificationKind(attention, ci) : null;
      if (attention && kind) notices.push({ seq: event.seq, notification: { id: attention.id, kind, sessionId: attention.sessionId, at: attention.createdAt,
        ...content(snapshot, attention.sessionId, attentionText(attention, snapshot)) } });
    } else if (event.event_type === "attention.cleared" || event.event_type === "attention.acknowledged" || event.event_type === "attention.deleted" ||
      event.event_type === "attention.snoozed") {
      notices.push({ seq: event.seq, dismiss: event.payload.attentionIds });
    } else if (event.event_type === "external.approval_requested") {
      // D127, D156: a followed session's permission request or question needs the user like a Moguri one; its content follows the preview setting.
      const approval = snapshot.external?.approvals.find((entry) => entry.id === event.payload.approval.id), session = snapshot.external?.sessions.find((entry) => entry.id === approval?.externalSessionId);
      if (approval?.status !== "waiting" || !session || !externalFollowed(session, snapshot.settings.values)) continue;
      notices.push({ seq: event.seq, notification: { id: externalId(approval.id), kind: "needs-input", sessionId: null, externalSessionId: session.id, at: approval.requestedAt,
        ...externalContent(snapshot, session, approval.questions ? approval.questions.map(({ question }) => question).join(" ") : [approval.tool, approval.preview].filter(Boolean).join(": ")) } });
    } else if (event.event_type === "external.session_observed") {
      const { from, session: seen } = event.payload, session = from && snapshot.external?.sessions.find((entry) => entry.id === seen.id);
      if (!session || !externalFollowed(session, snapshot.settings.values)) continue;
      const kind = session.state === seen.state ? externalKind(from, session) : null;
      if (kind) notices.push({ seq: event.seq, notification: { id: externalStateId(session.id), kind, sessionId: null, externalSessionId: session.id, at: event.timestamp,
        ...externalContent(snapshot, session, kind === "needs-input" ? session.waitingFor ?? "" : session.summary ?? "") } });
      else if (seen.state === "working" || seen.state === "gone" || from === "waiting") notices.push({ seq: event.seq, dismiss: [externalStateId(seen.id)] });
    } else if (event.event_type === "external.session_followed" && !event.payload.follow) {
      const waiting = (snapshot.external?.approvals ?? []).filter((approval) => approval.externalSessionId === event.payload.externalSessionId && approval.status === "waiting");
      notices.push({ seq: event.seq, dismiss: [externalStateId(event.payload.externalSessionId), ...waiting.map((approval) => externalId(approval.id))] });
    } else if (event.event_type === "external.approval_answered" || event.event_type === "external.approval_expired") {
      notices.push({ seq: event.seq, dismiss: [externalId(event.payload.requestId)] });
    } else if (event.event_type === "turn.started" && event.session_id) {
      notices.push({ seq: event.seq, dismiss: [stoppedId(event.session_id)] });
    } else if (event.event_type === "turn.finished" && event.payload.outcome === "stopped" && event.session_id) {
      // A stopped turn raises no attention entry: there is nothing to answer, but it is still a final state.
      const session = snapshot.sessions.find((session) => session.id === event.session_id);
      if (!session || session.kind === "subagent" || session.turnId || session.queue.some((item) => !item.held && item.delivery !== "steer")) continue;
      const response = session.messages.findLast((message) => message.role === "assistant" && message.turnId === event.turn_id && message.text.trim())?.text;
      notices.push({ seq: event.seq, notification: { id: stoppedId(session.id), kind: "stopped", sessionId: session.id, at: event.timestamp,
        ...content(snapshot, session.id, response ?? event.payload.diagnostic ?? "") } });
    }
  }
  return notices;
}

/** What a phone missed while it was away: every dismissal, and the latest notifications that still apply. Repeats of one ID collapse. */
export function missedNotices(snapshot: Snapshot, events: readonly StoredEvent[], now = Date.now()): PhoneNotice[] {
  const notices = phoneNotices(snapshot, events), latest = new Map<string, number>();
  for (const [index, notice] of notices.entries()) for (const id of notice.notification ? [notice.notification.id] : notice.dismiss ?? []) latest.set(id, index);
  const current = notices.filter((notice, index) => notice.notification && latest.get(notice.notification.id) === index && now - Date.parse(notice.notification.at) <= REPLAY_AGE_MS);
  const dismiss = [...new Set(notices.flatMap((notice) => notice.dismiss ?? []))].filter((id) => notices[latest.get(id)!]?.dismiss);
  return [...(dismiss.length ? [{ seq: snapshot.seq, dismiss }] : []), ...current.slice(-REPLAY_LIMIT)];
}
