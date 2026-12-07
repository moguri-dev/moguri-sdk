import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { BudgetTotals } from "./budgets.ts";
import type { Controls, SessionStatus } from "./index.ts";

const id = Type.String({ minLength: 1, maxLength: 128 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const object = <T extends Record<string, import("typebox").TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });

/** Protocol 126 (D84): one read-only overview of a session group, computed by the service from retained events and the budget ledger. */
export const SessionGroupQuerySchema = object({ type: Type.Literal("session.group.overview"), groupId: id });
/** Stop every member chat of a reviewed group. `expectedDigest` binds the exact member set the user reviewed. */
export const SessionGroupCommandSchema = object({ type: Type.Literal("session.group.stop"), groupId: id, expectedDigest: hash, confirm: Type.Literal(true) });
export type SessionGroupQuery = Static<typeof SessionGroupQuerySchema>;
export type SessionGroupCommand = Static<typeof SessionGroupCommandSchema>;
export const isSessionGroupQuery = (value: unknown): value is SessionGroupQuery => Value.Check(SessionGroupQuerySchema, value);
export const isSessionGroupCommand = (value: unknown): value is SessionGroupCommand => Value.Check(SessionGroupCommandSchema, value);

export const SESSION_GROUP_STOP_LIMIT = 500;
export type GroupMemberStatus = "running" | "waiting_approval" | "queued" | "idle" | "failed" | "completed";
/** Recorded per member when a group stop runs. `stop_requested` settles later from the member's own turn outcome. */
export type GroupStopRecordedOutcome = "stop_requested" | "already_idle" | "failed";
/** What clients show: never `stopped` until the member's own owned work actually ended stopped. */
export type GroupStopOutcome = "stopping" | "stopped" | "already_idle" | "failed";
export interface GroupStopRequested { stopId: string; groupId: string; membershipRevision: number; sessionIds: string[] }
export interface GroupStopRecorded { stopId: string; groupId: string; sessionId: string; outcome: GroupStopRecordedOutcome; diagnostic: string | null }

export interface GroupPendingApproval { sessionId: string; title: string; approvalId: string; toolName: string }
export interface GroupMemberOverview {
  sessionId: string; title: string; status: GroupMemberStatus; sessionStatus: SessionStatus; env: Controls["env"];
  joinedAt: string; elapsedMs: number; queued: number; totals: BudgetTotals;
  pendingApproval: Omit<GroupPendingApproval, "sessionId" | "title"> | null;
}
/** A chat that left the group (moved out, detached or deleted). Only the usage and time it had while a member count here. */
export interface GroupFormerMemberOverview { sessionId: string; title: string | null; leftAt: string; elapsedMs: number; totals: BudgetTotals }
export interface GroupStopReport {
  id: string; requestedAt: string; settled: boolean;
  members: Array<{ sessionId: string; title: string | null; outcome: GroupStopOutcome; diagnostic: string | null }>;
}
export interface SessionGroupOverview {
  groupId: string; projectId: string; name: string; revision: number; membershipRevision: number; sequence: number; observedAt: string;
  members: GroupMemberOverview[]; former: GroupFormerMemberOverview[];
  /** Union of member running time (wall clock), and the plain sum of member elapsed time. */
  wallMs: number; elapsedMs: number; totals: BudgetTotals;
  pendingApprovals: GroupPendingApproval[];
  /** Review data for Stop group: the exact members it would stop and the digest the command must echo. */
  stop: { digest: string; sessionIds: string[]; active: string[] };
  lastStop: GroupStopReport | null;
}
export type SessionGroupResponse = { type: "session.group.overview"; overview: SessionGroupOverview };
