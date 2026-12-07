import {
  MoguriError, type BudgetEntry, type EventInput, type GroupMemberStatus, type GroupStopOutcome, type GroupStopRecorded, type GroupStopReport,
  type Session, type SessionGroupOverview, type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { budgetTotals } from "./budgets.ts";
import { frameDigest } from "./worker-wire.ts";

/** The only retained event types the group overview reads. Usage values themselves come from the canonical budget ledger. */
export const SESSION_GROUP_EVENT_TYPES = [
  "session.organized", "session.deleted", "budget.recorded", "turn.started", "turn.control_started", "turn.finished",
  "session.group_stop_requested", "session.group_stop_recorded",
] as const satisfies readonly EventInput["event_type"][];

interface Membership { sessionId: string; joinedSeq: number; joinedAt: string; leftSeq: number | null; leftAt: string | null }
interface Run { start: string; end: string | null }
interface StopHistory {
  requested: Extract<StoredEvent, { event_type: "session.group_stop_requested" }>;
  records: Map<string, { seq: number; record: GroupStopRecorded }>;
}
export interface GroupHistory {
  membershipRevision: number; memberships: Membership[];
  /** First ledger sequence of each budget entry: the moment the call was admitted, which decides the group it counts for. */
  entrySeq: Map<string, number>;
  runs: Map<string, Run[]>; finishes: Map<string, Array<{ seq: number; outcome: string }>>;
  lastStop: StopHistory | null;
}

export function groupHistory(events: readonly StoredEvent[], groupId: string): GroupHistory {
  const current = new Map<string, string | null>(), open = new Map<string, Membership>(), memberships: Membership[] = [];
  const entrySeq = new Map<string, number>(), runs = new Map<string, Run[]>(), finishes = new Map<string, Array<{ seq: number; outcome: string }>>();
  let membershipRevision = 0, lastStop: StopHistory | null = null;
  const move = (sessionId: string, next: string | null, event: StoredEvent) => {
    const previous = current.get(sessionId) ?? null;
    if (previous === next) return;
    current.set(sessionId, next);
    if (previous === groupId) {
      const membership = open.get(sessionId);
      if (membership) { membership.leftSeq = event.seq; membership.leftAt = event.timestamp; open.delete(sessionId); }
      membershipRevision++;
    }
    if (next === groupId) {
      const membership: Membership = { sessionId, joinedSeq: event.seq, joinedAt: event.timestamp, leftSeq: null, leftAt: null };
      memberships.push(membership); open.set(sessionId, membership); membershipRevision++;
    }
  };
  const closeRun = (sessionId: string, at: string) => {
    const run = runs.get(sessionId)?.at(-1);
    if (run && run.end === null) run.end = at;
  };
  for (const event of events) {
    switch (event.event_type) {
      case "session.organized":
        if (event.session_id && event.payload.changes.groupId !== undefined) move(event.session_id, event.payload.changes.groupId, event);
        break;
      case "session.deleted": move(event.payload.deletedSessionId, null, event); break;
      case "budget.recorded": if (!entrySeq.has(event.payload.entry.id)) entrySeq.set(event.payload.entry.id, event.seq); break;
      case "turn.started":
      case "turn.control_started":
        if (!event.session_id) break;
        closeRun(event.session_id, event.timestamp);
        runs.set(event.session_id, [...runs.get(event.session_id) ?? [], { start: event.timestamp, end: null }]);
        break;
      case "turn.finished":
        if (!event.session_id) break;
        closeRun(event.session_id, event.timestamp);
        finishes.set(event.session_id, [...finishes.get(event.session_id) ?? [], { seq: event.seq, outcome: event.payload.outcome }]);
        break;
      case "session.group_stop_requested":
        if (event.payload.groupId === groupId) lastStop = { requested: event, records: new Map() };
        break;
      case "session.group_stop_recorded":
        if (event.payload.groupId === groupId && lastStop?.requested.payload.stopId === event.payload.stopId) lastStop.records.set(event.payload.sessionId, { seq: event.seq, record: event.payload });
        break;
    }
  }
  return { membershipRevision, memberships, entrySeq, runs, finishes, lastStop };
}

const time = (value: string | null, now: number): number => value === null ? now : Date.parse(value);
const clipped = (runs: readonly Run[], memberships: readonly Membership[], now: number): Array<[number, number]> =>
  memberships.flatMap((membership) => runs.flatMap((run): Array<[number, number]> => {
    const start = Math.max(time(run.start, now), time(membership.joinedAt, now)), end = Math.min(time(run.end, now), time(membership.leftAt, now));
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? [[start, end]] : [];
  }));
const length = (intervals: Array<[number, number]>): number => intervals.reduce((total, [start, end]) => total + end - start, 0);
function union(intervals: Array<[number, number]>): number {
  let total = 0, start = -Infinity, end = -Infinity;
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (from > end) { if (end > start) total += end - start; start = from; end = to; } else end = Math.max(end, to);
  }
  return end > start ? total + end - start : total;
}
const counted = (entry: BudgetEntry, seq: number | undefined, memberships: readonly Membership[]): boolean =>
  seq !== undefined && memberships.some((membership) => membership.sessionId === entry.sessionId && seq > membership.joinedSeq && (membership.leftSeq === null || seq < membership.leftSeq));

export function memberStatus(session: Session): GroupMemberStatus {
  if (session.pendingApproval) return "waiting_approval";
  if (session.turnId || ["running", "stopping", "waiting_input"].includes(session.status)) return "running";
  if (session.status === "queued" || session.queue.some((item) => !item.held)) return "queued";
  if (session.status === "failed" || session.status === "partial") return "failed";
  if (session.status === "completed") return "completed";
  return "idle";
}
const active = (status: GroupMemberStatus): boolean => status === "running" || status === "waiting_approval" || status === "queued";
export const groupStopDigest = (groupId: string, membershipRevision: number, sessionIds: readonly string[]): string =>
  frameDigest(["session.group.stop", groupId, membershipRevision, [...sessionIds].sort()]);

function stopReport(stop: StopHistory, history: GroupHistory, sessions: ReadonlyMap<string, Session>): GroupStopReport {
  const members = stop.requested.payload.sessionIds.map((sessionId) => {
    const title = sessions.get(sessionId)?.title ?? null, entry = stop.records.get(sessionId);
    if (!entry) return { sessionId, title, outcome: "stopping" as GroupStopOutcome, diagnostic: null };
    if (entry.record.outcome !== "stop_requested") return { sessionId, title, outcome: entry.record.outcome, diagnostic: entry.record.diagnostic };
    const finished = history.finishes.get(sessionId)?.find((finish) => finish.seq > entry.seq);
    if (finished?.outcome === "stopped") return { sessionId, title, outcome: "stopped" as const, diagnostic: null };
    if (finished?.outcome === "completed") return { sessionId, title, outcome: "already_idle" as const, diagnostic: "The turn finished before the stop took effect." };
    if (finished) return { sessionId, title, outcome: "failed" as const, diagnostic: `Cancellation ended ${finished.outcome}. Inspect this chat; its work was not reported as stopped.` };
    const session = sessions.get(sessionId);
    if (!session) return { sessionId, title, outcome: "failed" as const, diagnostic: "This chat was deleted before its stop settled." };
    return session.turnId ? { sessionId, title, outcome: "stopping" as const, diagnostic: null } : { sessionId, title, outcome: "stopped" as const, diagnostic: null };
  });
  return { id: stop.requested.payload.stopId, requestedAt: stop.requested.timestamp, settled: members.every((member) => member.outcome !== "stopping"), members };
}

export function sessionGroupOverview(snapshot: Snapshot, events: readonly StoredEvent[], groupId: string, now = Date.now()): SessionGroupOverview {
  const group = snapshot.sessionGroups.find((group) => group.id === groupId);
  if (!group) throw new MoguriError("group_missing", "This session group no longer exists. Nothing was read or stopped.", 404);
  const history = groupHistory(events, groupId), sessions = new Map(snapshot.sessions.map((session) => [session.id, session]));
  const current = snapshot.sessions.filter((session) => session.groupId === groupId);
  const memberships = [...history.memberships];
  // A member with no retained move (impossible through the reducer) still counts from its own creation rather than silently being dropped.
  for (const session of current) if (!memberships.some((membership) => membership.sessionId === session.id && membership.leftSeq === null)) {
    memberships.push({ sessionId: session.id, joinedSeq: 0, joinedAt: session.createdAt, leftSeq: null, leftAt: null });
  }
  const bySession = (sessionId: string) => memberships.filter((membership) => membership.sessionId === sessionId);
  const entries = snapshot.budgetEntries.filter((entry) => entry.sessionId !== null && counted(entry, history.entrySeq.get(entry.id), memberships));
  const entriesFor = (sessionId: string) => entries.filter((entry) => entry.sessionId === sessionId);
  const intervalsFor = (sessionId: string) => clipped(history.runs.get(sessionId) ?? [], bySession(sessionId), now);
  const members = current.map((session) => {
    const status = memberStatus(session), joined = bySession(session.id).find((membership) => membership.leftSeq === null)!;
    return {
      sessionId: session.id, title: session.title, status, sessionStatus: session.status, env: session.controls.env, joinedAt: joined.joinedAt,
      elapsedMs: length(intervalsFor(session.id)), queued: session.queue.filter((item) => !item.held).length, totals: budgetTotals(entriesFor(session.id)),
      pendingApproval: session.pendingApproval ? { approvalId: session.pendingApproval.id, toolName: session.pendingApproval.call.name } : null,
    };
  });
  const currentIds = new Set(current.map((session) => session.id));
  const former = [...new Set(memberships.filter((membership) => !currentIds.has(membership.sessionId)).map((membership) => membership.sessionId))].map((sessionId) => ({
    sessionId, title: sessions.get(sessionId)?.title ?? null,
    leftAt: bySession(sessionId).map((membership) => membership.leftAt!).sort().at(-1)!,
    elapsedMs: length(intervalsFor(sessionId)), totals: budgetTotals(entriesFor(sessionId)),
  }));
  const sessionIds = current.map((session) => session.id).sort();
  return {
    groupId, projectId: group.projectId, name: group.name, revision: group.revision, membershipRevision: history.membershipRevision,
    sequence: snapshot.seq, observedAt: new Date(now).toISOString(),
    members, former,
    wallMs: union([...new Set(memberships.map((membership) => membership.sessionId))].flatMap(intervalsFor)),
    elapsedMs: [...members, ...former].reduce((total, member) => total + member.elapsedMs, 0),
    totals: budgetTotals(entries),
    pendingApprovals: members.flatMap((member) => member.pendingApproval ? [{ sessionId: member.sessionId, title: member.title, ...member.pendingApproval }] : []),
    stop: { digest: groupStopDigest(groupId, history.membershipRevision, sessionIds), sessionIds, active: members.filter((member) => active(member.status)).map((member) => member.sessionId).sort() },
    lastStop: history.lastStop ? stopReport(history.lastStop, history, sessions) : null,
  };
}
