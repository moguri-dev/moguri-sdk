import { ClientError } from "../../client/src/index.ts";
import type { BudgetTotals, GroupMemberStatus, GroupStopOutcome, SessionGroupOverview, SlashResult } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

/** Session group overview and Stop group (protocol 126, D84). Every client reads the same service-computed numbers. */
export function createSessionGroupsApi(sdk: MoguriSdk) {
  return {
    list: (projectId?: string) => (sdk.getState().snapshot?.sessionGroups ?? []).filter((group) => projectId === undefined || group.projectId === projectId),
    overview: async (groupId: string): Promise<SessionGroupOverview> => (await sdk.query({ type: "session.group.overview", groupId })).overview,
    /** Stops exactly the members the reviewed overview listed. A changed member set is refused with `session_group_stale`. */
    stop: (overview: Pick<SessionGroupOverview, "groupId" | "stop">, confirm: true) =>
      sdk.command({ type: "session.group.stop", groupId: overview.groupId, expectedDigest: overview.stop.digest, confirm }),
  };
}
export type SessionGroupsApi = ReturnType<typeof createSessionGroupsApi>;

export const groupMemberStatusLabels: Record<GroupMemberStatus, string> = {
  running: "Running", waiting_approval: "Waiting for approval", queued: "Queued", idle: "Idle", failed: "Failed", completed: "Completed",
};
export const groupStopOutcomeLabels: Record<GroupStopOutcome, string> = {
  stopping: "Stopping", stopped: "Stopped", already_idle: "Already idle", failed: "Failed to stop",
};
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000), hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}
/** Unknown telemetry is never shown as zero: a partial sum is marked with how many calls it is missing. */
export function formatGroupTokens(totals: BudgetTotals): string {
  if (!totals.calls) return "0 tokens";
  const known = `${totals.knownReportedTokens.toLocaleString("en-US")} tokens`;
  return totals.reportedTokens === null ? `${known} + ${totals.unknownTokenCalls} unreported call${totals.unknownTokenCalls === 1 ? "" : "s"}` : known;
}
export function formatGroupUsd(totals: BudgetTotals): string {
  if (!totals.calls) return "$0.00 est.";
  const known = `$${totals.knownEstimatedUsd.toFixed(2)} est.`;
  return totals.estimatedUsd === null ? `${known} + ${totals.unpricedCalls} unpriced call${totals.unpricedCalls === 1 ? "" : "s"}` : known;
}
export const groupStopToken = (overview: Pick<SessionGroupOverview, "stop">): string => overview.stop.digest.slice(0, 12);

/** A readable overview shared by the TUI, CLI and `/group`. */
export function sessionGroupSummary(overview: SessionGroupOverview): string {
  const lines = [`Group ${overview.name} (${overview.groupId.slice(0, 8)}): ${overview.members.length} chat${overview.members.length === 1 ? "" : "s"}, ` +
    `${formatElapsed(overview.wallMs)} wall time, ${formatGroupTokens(overview.totals)}, ${formatGroupUsd(overview.totals)}`];
  for (const member of overview.members) lines.push(`  ${member.sessionId.slice(0, 8)} ${member.title} [${groupMemberStatusLabels[member.status]}] ${member.env}, ` +
    `${formatElapsed(member.elapsedMs)}, ${formatGroupTokens(member.totals)}, ${formatGroupUsd(member.totals)}${member.queued ? `, ${member.queued} queued` : ""}`);
  if (overview.former.length) {
    lines.push("Left the group (counted only while they were members):");
    for (const member of overview.former) lines.push(`  ${member.sessionId.slice(0, 8)} ${member.title ?? "(deleted chat)"} left ${member.leftAt}, ` +
      `${formatElapsed(member.elapsedMs)}, ${formatGroupTokens(member.totals)}, ${formatGroupUsd(member.totals)}`);
  }
  if (overview.pendingApprovals.length) {
    lines.push("Waiting for approval (approve in each chat):");
    for (const approval of overview.pendingApprovals) lines.push(`  ${approval.sessionId.slice(0, 8)} ${approval.title}: ${approval.toolName}`);
  }
  if (overview.lastStop) {
    lines.push(`Last Stop group ${overview.lastStop.requestedAt}${overview.lastStop.settled ? "" : " (still settling)"}:`);
    for (const member of overview.lastStop.members) lines.push(`  ${member.sessionId.slice(0, 8)} ${member.title ?? "(deleted chat)"}: ` +
      `${groupStopOutcomeLabels[member.outcome]}${member.diagnostic ? ` - ${member.diagnostic}` : ""}`);
  }
  return lines.join("\n");
}
export function sessionGroupStopReview(overview: SessionGroupOverview): string {
  const active = new Set(overview.stop.active);
  return [`Stop group ${overview.name} will stop running and queued work in ${overview.stop.sessionIds.length} chat${overview.stop.sessionIds.length === 1 ? "" : "s"}:`,
    ...overview.members.map((member) => `  ${member.sessionId.slice(0, 8)} ${member.title} [${groupMemberStatusLabels[member.status]}]${active.has(member.sessionId) ? "" : " (nothing to stop)"}`),
    "Queued prompts are held, not deleted. Each chat reports its own outcome.",
  ].join("\n");
}

/** Shared `/group` handling: show this chat's group, or stop it after review with the token the review printed. */
export async function groupSlash(sdk: MoguriSdk, sessionGroupId: string | null, argument: string): Promise<SlashResult> {
  const [action = "show", target, ...extra] = argument.trim().split(/\s+/).filter(Boolean);
  const usage = "Use /group [show [GROUP_ID]|stop|stop TOKEN].";
  if (extra.length || !["show", "stop"].includes(action) || action === "show" && target && !/^[A-Za-z0-9-]{1,128}$/.test(target)) throw new ClientError("group_input", usage);
  const groupId = action === "show" && target ? sdk.sessionGroups.list().find((group) => group.id === target || group.id.startsWith(target))?.id ?? target : sessionGroupId;
  if (!groupId) throw new ClientError("group_missing", "This chat is not in a session group. Use /group show GROUP_ID or move the chat into a group first.");
  const overview = await sdk.sessionGroups.overview(groupId);
  if (action === "show") return { kind: "text", text: sessionGroupSummary(overview) };
  if (!target) return { kind: "text", text: `${sessionGroupStopReview(overview)}\nTo confirm, run /group stop ${groupStopToken(overview)}` };
  if (!/^[a-f0-9]{12,64}$/.test(target) || !overview.stop.digest.startsWith(target)) {
    throw new ClientError("session_group_stale", "The group's chats changed since that review, or the token is wrong. Run /group stop again to review the current set; nothing was stopped.");
  }
  await sdk.sessionGroups.stop(overview, true);
  return { kind: "text", text: sessionGroupSummary(await sdk.sessionGroups.overview(groupId)) };
}
