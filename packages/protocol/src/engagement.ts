import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { MoguriError } from "./core.ts";
import type { Snapshot } from "./index.ts";
import type { ToolSuggestion } from "./tool-suggestions.ts";
const id = Type.String({ minLength: 1, maxLength: 128 });
const nullableId = Type.Union([id, Type.Null()]);
const object = <T extends Record<string, import("typebox").TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
export const ConfigurationSpecSchema = object({
  target: Type.Union([Type.Literal("global"), Type.Literal("project"), Type.Literal("repo-instructions"), Type.Literal("skill"), Type.Literal("policy")]),
  section: Type.String({ minLength: 1, maxLength: 100 }),
  value: Type.Unknown(),
  reason: Type.String({ minLength: 1, maxLength: 4000 }),
  evidence: Type.Optional(Type.Array(id, { maxItems: 20 })),
});
export type ConfigurationSpec = Static<typeof ConfigurationSpecSchema>;
export interface ConfigurationProposal {
  id: string; projectId: string | null; sessionId: string; actor: "user" | "model";
  target: ConfigurationSpec["target"]; section: string; reason: string;
  contentDigest: string; baseDigest: string; baseRevision: number | null;
  status: "pending" | "applied" | "rejected"; createdAt: string;
  evidence: SuggestionSource[];
  workspaceId?: string | null;
}
export interface SuggestionSource { sessionId: string; messageId: string; title: string; projectId: string | null; text: string }
export interface SuggestionPreview {
  scope: "project" | "project-free" | "all-projects"; digest: string; sources: SuggestionSource[];
  repeated: { text: string; count: number; messageIds: string[] }[];
  gaps: { id: string; title: string; detail: string }[];
  /** Protocol 114: repeated requests a reviewed script tool could handle. Local phrase matches, not a model verdict. */
  tools: ToolSuggestion[];
  modelId: string | null;
  diagnostic: string;
}
export const AttentionReasonSchema = Type.Union([
  Type.Literal("question"), Type.Literal("approval"), Type.Literal("script-review"), Type.Literal("failed"),
  Type.Literal("completed"), Type.Literal("ci"), Type.Literal("my-work"),
  /** Protocol 114: the repeated-task automation found a request a script tool could handle. Sessionless; messageId is the suggested tool name. */
  Type.Literal("tool-suggestion"),
  /** Protocol 117: an automation run started or ended (D58). messageId is the run ID; sessionId is its chat, or null when no chat was created. */
  Type.Literal("automation"),
  /** Protocol 139: GitHub reported a session's pull request as mergeable with clean checks. `pullRequest` names it at that exact head. */
  Type.Literal("pr-ready"),
  /** Protocol 147 (D132): the review agent finished, failed or was interrupted. messageId is the run ID; sessionId is null for a pull request without a chat. */
  Type.Literal("review-run"),
]);
const AttentionAutomationStatusSchema = Type.Union([Type.Literal("running"), Type.Literal("completed"), Type.Literal("failed"), Type.Literal("stopped"),
  Type.Literal("partial"), Type.Literal("skipped"), Type.Literal("blocked")]);
/** The run state an automation Inbox entry reports, copied from the exact run revision so the entry outlives the run's snapshot window. */
export const AttentionAutomationSchema = object({
  automationId: id, runId: id, runRevision: Type.Integer({ minimum: 0 }), name: Type.String({ minLength: 1, maxLength: 120 }),
  status: AttentionAutomationStatusSchema,
});
export type AttentionAutomation = Static<typeof AttentionAutomationSchema>;
/** The pull request a `pr-ready` entry reports. A new head commit is a new entry. */
export const AttentionPullRequestSchema = object({
  url: Type.String({ minLength: 1, maxLength: 2048 }), repo: Type.String({ minLength: 3, maxLength: 200 }),
  number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), headSha: Type.String({ pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" }),
});
export type AttentionPullRequest = Static<typeof AttentionPullRequestSchema>;
/** The outcome a `review-run` entry reports, copied from the run so the entry outlives the run's snapshot window. */
export const AttentionReviewSchema = object({
  runId: id, status: Type.Union([Type.Literal("finished"), Type.Literal("failed"), Type.Literal("interrupted")]),
  /** Null for a review of a chat's own local change. */
  pullRequest: Type.Union([object({ repository: Type.String({ minLength: 3, maxLength: 200 }), number: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }), Type.Null()]),
  notes: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
});
export type AttentionReview = Static<typeof AttentionReviewSchema>;
export interface Attention {
  id: string; sessionId: string | null; projectId: string | null; kind: "question" | "bell" | "done";
  reason: Static<typeof AttentionReasonSchema>; source: "state" | "heuristic";
  messageId: string | null; acknowledged: boolean; active: boolean; createdAt: string;
  operationRevision?: number;
  myWork?: { refreshId: string; revision: number; fingerprint: string };
  automation?: AttentionAutomation;
  pullRequest?: AttentionPullRequest;
  review?: AttentionReview;
  /** Protocol 139: hidden from the Inbox until this time, or until the user brings it back when null. It returns unread. */
  snooze?: { until: string | null };
  deleted?: boolean;
}
/** Whether the user put this entry aside and its time has not come yet. An expired snooze needs no event: the entry is simply due again. */
export const attentionSnoozed = (entry: Pick<Attention, "snooze">, now = Date.now()): boolean =>
  entry.snooze !== undefined && (entry.snooze.until === null || Date.parse(entry.snooze.until) > now);
const newestFirst = (a: Attention, b: Attention) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
const pendingAttention = (entries: readonly Attention[]) => entries.filter((entry) => entry.active && !entry.deleted);
export const inboxAttention = (entries: readonly Attention[], now = Date.now()): Attention[] =>
  pendingAttention(entries).filter((entry) => !attentionSnoozed(entry, now)).sort(newestFirst);
/** Snoozed entries, the one that returns first on top and those without a time last. */
export const snoozedAttention = (entries: readonly Attention[], now = Date.now()): Attention[] =>
  pendingAttention(entries).filter((entry) => attentionSnoozed(entry, now))
    .sort((a, b) => Number(a.snooze!.until === null) - Number(b.snooze!.until === null) || (a.snooze!.until ?? "").localeCompare(b.snooze!.until ?? "") || newestFirst(a, b));
/** When the next snoozed entry is due again, so a client can redraw then. Null when none has a time. */
export const nextAttentionWake = (entries: readonly Attention[], now = Date.now()): number | null => {
  const until = snoozedAttention(entries, now)[0]?.snooze?.until;
  return until ? Date.parse(until) : null;
};
export type AttentionSnoozeChoice = "1h" | "6h" | "20h" | "next-week" | "indefinitely";
/** The offered snooze times, in the reader's own time zone. Next week is Monday at 9:00. */
export function attentionSnoozeChoices(now = new Date()): { id: AttentionSnoozeChoice; label: string; until: string | null }[] {
  const hours = (count: number) => new Date(now.getTime() + count * 3_600_000).toISOString();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ((8 - now.getDay()) % 7 || 7), 9);
  return [{ id: "1h", label: "In 1 hour", until: hours(1) }, { id: "6h", label: "In 6 hours", until: hours(6) }, { id: "20h", label: "In 20 hours", until: hours(20) },
    { id: "next-week", label: "Next week", until: monday.toISOString() }, { id: "indefinitely", label: "Indefinitely", until: null }];
}
/** What an entry asks of the user, most pressing first. `possible-question` is a guess from the reply's wording, never a recorded question. */
export type AttentionTriage = "question" | "approval" | "possible-question" | "failure" | "pr-ready" | "review" | "update";
export const attentionTriageLabels: Record<AttentionTriage, string> = {
  question: "Question", approval: "Approval", "possible-question": "Possible question", failure: "Failure", "pr-ready": "Ready to merge", review: "Review", update: "Update",
};
export function attentionTriage(entry: Attention, snapshot: Pick<Snapshot, "githubOperations" | "myWorkRefreshes">): AttentionTriage {
  switch (entry.reason) {
    case "question": return entry.source === "state" ? "question" : "possible-question";
    case "approval": return "approval";
    case "failed": return "failure";
    case "pr-ready": return "pr-ready";
    case "script-review": return "review";
    case "ci": {
      const state = snapshot.githubOperations.find((operation) => operation.id === entry.messageId)?.ci?.state;
      return ["success", "neutral", "skipped"].includes(state ?? "") ? "update" : "failure";
    }
    case "my-work": {
      const work = snapshot.myWorkRefreshes.find((refresh) => refresh.id === entry.myWork?.refreshId)?.attention.find((value) => value.itemId === entry.messageId);
      return work?.categories.includes("failed-ci") ? "failure" : "review";
    }
    case "automation": return ["failed", "partial", "blocked"].includes(entry.automation?.status ?? "") ? "failure" : "update";
    case "review-run": return entry.review?.status !== "finished" ? "failure" : entry.review.notes ? "review" : "update";
    case "completed": case "tool-suggestion": return "update";
  }
}
const triageOrder = Object.keys(attentionTriageLabels);
/** Skimming order: what blocks an agent first, then failures, mergeable pull requests and news. Newest first within each. */
export const compareAttentionTriage = (snapshot: Pick<Snapshot, "githubOperations" | "myWorkRefreshes">) => (a: Attention, b: Attention): number =>
  triageOrder.indexOf(attentionTriage(a, snapshot)) - triageOrder.indexOf(attentionTriage(b, snapshot)) || newestFirst(a, b);
export const attentionTypeLabels = {
  question: "Questions", failed: "Errors", "script-review": "Script reviews", approval: "Tool approvals",
  completed: "Completed work", ci: "PR checks", "my-work": "GitHub work", "tool-suggestion": "Tool suggestions", automation: "Automation runs",
  "pr-ready": "PRs ready to merge", "review-run": "Code reviews",
} satisfies Record<Attention["reason"], string>;
/** What an automation Inbox entry reports. Reading it acknowledges the notification only; it never answers or approves anything. */
export function automationAttentionText(marker: Pick<AttentionAutomation, "name" | "status">): string {
  const name = `"${marker.name}"`;
  switch (marker.status) {
    case "running": return `Automation ${name} started a run in a new chat.`;
    case "completed": return `Automation ${name} completed its run.`;
    case "failed": return `Automation ${name} failed. Later steps did not run.`;
    case "stopped": return `Automation ${name} stopped before finishing. Later steps did not run.`;
    case "partial": return `Automation ${name} ended partially. Some effects are unconfirmed; inspect its chat.`;
    case "blocked": return `Automation ${name} was blocked. Later steps did not run.`;
    case "skipped": return `Automation ${name} skipped a scheduled time because its previous run was still active. Nothing ran.`;
  }
}
/** What a review Inbox entry reports. Reading it sends no note and writes nothing to GitHub. */
export function reviewAttentionText(marker: Pick<AttentionReview, "status" | "pullRequest" | "notes">): string {
  const subject = marker.pullRequest ? `${marker.pullRequest.repository}#${marker.pullRequest.number}` : "this chat's change";
  if (marker.status === "failed") return `The review of ${subject} failed.`;
  if (marker.status === "interrupted") return `The review of ${subject} was interrupted before it finished.`;
  return `The review of ${subject} finished ${marker.notes ? `with ${marker.notes} ${marker.notes === 1 ? "note" : "notes"}` : "without notes"}.`;
}
export const AttentionFiltersSchema = object({
  query: Type.Optional(Type.String({ maxLength: 200 })),
  type: Type.Optional(Type.Union([Type.Literal("all"), AttentionReasonSchema])),
  state: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("unread"), Type.Literal("read"),
    /** Protocol 139. Every other state leaves snoozed entries out. */
    Type.Literal("snoozed")])),
});
export type AttentionFilters = Static<typeof AttentionFiltersSchema>;
type AttentionSources = Pick<Snapshot, "profileId" | "attention" | "sessions" | "questions" | "scriptReviews" | "githubOperations" | "myWorkRefreshes" | "automationRuns" | "reviewRuns">;
export function attentionDescription(entry: Attention, snapshot: AttentionSources): string {
  const session = snapshot.sessions.find((session) => session.id === entry.sessionId);
  if (entry.reason === "automation") {
    if (!entry.automation) return "Original automation run unavailable.";
    const run = snapshot.automationRuns.find((run) => run.id === entry.automation?.runId && run.revision === entry.automation.runRevision);
    return [automationAttentionText(entry.automation), run?.diagnostic].filter(Boolean).join(" ");
  }
  if (entry.reason === "script-review") {
    const review = snapshot.scriptReviews.find((review) => review.profileId === snapshot.profileId &&
      review.id === entry.messageId && review.sessionId === entry.sessionId);
    return review ? [review.source.path, review.advice?.verdict, review.advice?.summary, ...(review.advice?.findings ?? [])].filter(Boolean).join(" ") :
      "Original script assessment unavailable.";
  }
  if (entry.reason === "question") {
    const question = entry.source === "state" ? snapshot.questions.find((question) => question.id === entry.messageId && question.sessionId === entry.sessionId) : undefined;
    const message = entry.source === "heuristic" ? session?.messages.find((message) => message.id === entry.messageId && message.role === "assistant") : undefined;
    return question?.question ?? (message ? `Possible question: ${message.text}` : "Possible question");
  }
  if (entry.reason === "failed") {
    const message = session?.messages.find((message) => message.id === entry.messageId &&
      (message.role === "notice" || message.role === "tool") && ["failed", "partial"].includes(message.outcome ?? ""));
    return message?.text || "Inspect incomplete or failed work";
  }
  if (entry.reason === "ci") {
    const operation = snapshot.githubOperations.find((operation) => operation.id === entry.messageId && operation.originSessionId === entry.sessionId);
    return operation?.ci ? `PR #${operation.ci.target.number} / watch ${operation.status} / CI ${operation.ci.state ?? "unobserved"} / head ${operation.ci.target.headSha.slice(0, 12)}` :
      "Original CI report unavailable; no replacement result was inferred.";
  }
  if (entry.reason === "my-work") {
    const work = snapshot.myWorkRefreshes.find((refresh) => refresh.id === entry.myWork?.refreshId)?.attention.find((value) => value.itemId === entry.messageId);
    return work ? `${work.repository}#${work.number} / ${work.categories.join(", ")} / original head ${work.headSha.slice(0, 12)}` : "Original GitHub observation unavailable.";
  }
  if (entry.reason === "review-run") {
    if (!entry.review) return "Original review unavailable.";
    const run = snapshot.reviewRuns?.find((run) => run.id === entry.review!.runId);
    return [reviewAttentionText(entry.review), run?.error ?? run?.result?.summary].filter(Boolean).join(" ");
  }
  if (entry.reason === "pr-ready") return entry.pullRequest ? `${entry.pullRequest.repo}#${entry.pullRequest.number} is ready to merge / head ${entry.pullRequest.headSha.slice(0, 12)}` :
    "Original pull request unavailable.";
  if (entry.reason === "tool-suggestion") return `A repeated request could become the script tool ${entry.messageId ?? "unnamed"}. Review it in Skills / Tools.`;
  if (entry.reason === "approval") {
    const approval = session?.pendingApproval?.id === entry.messageId ? session.pendingApproval : undefined;
    return approval ? `Exact tool approval needed: ${approval.call.name}` : "Exact tool approval needed";
  }
  return "Agent done and waiting";
}
export function filterInboxAttention(snapshot: AttentionSources, filters: AttentionFilters = {}, now = Date.now()): Attention[] {
  if (!Value.Check(AttentionFiltersSchema, filters)) throw new MoguriError("attention_filters", "Use a notification type, all/read/unread/snoozed state and a search query up to 200 characters.");
  const terms = filters.query?.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  return (filters.state === "snoozed" ? snoozedAttention : inboxAttention)(snapshot.attention, now).filter((entry) => {
    if (filters.type && filters.type !== "all" && entry.reason !== filters.type ||
      filters.state === "read" && !entry.acknowledged || filters.state === "unread" && entry.acknowledged) return false;
    if (!terms.length) return true;
    const session = snapshot.sessions.find((session) => session.id === entry.sessionId);
    const text = `${session?.title ?? ""} ${attentionTypeLabels[entry.reason]} ${attentionDescription(entry, snapshot)}`.normalize("NFKC").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
export const AttentionDeletedSchema = object({
  attentionIds: Type.Array(id, { minItems: 1, maxItems: 100, uniqueItems: true }), actor: Type.Literal("user"),
});
export type AttentionDeleted = Static<typeof AttentionDeletedSchema>;
const snoozeUntil = Type.Union([Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" }), Type.Null()]);
export const AttentionSnoozedSchema = object({ ...AttentionDeletedSchema.properties, until: snoozeUntil });
export type AttentionSnoozed = Static<typeof AttentionSnoozedSchema>;
export const EngagementCommandSchema = Type.Union([
  object({ type: Type.Literal("metachat.create"), projectId: nullableId, parentSessionId: Type.Optional(id), prompt: Type.Optional(Type.String({ maxLength: 32768 })) }),
  object({ type: Type.Literal("suggestions.generate"), sessionId: nullableId, allProjects: Type.Boolean(), expectedDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }), confirmScope: Type.Literal(true) }),
  object({ type: Type.Literal("configuration.propose"), sessionId: id, proposal: ConfigurationSpecSchema }),
  object({ type: Type.Literal("configuration.decide"), proposalId: id, approve: Type.Boolean(), expectedDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }), acknowledgeRisk: Type.Boolean() }),
  object({ type: Type.Literal("attention.acknowledge"), attentionIds: Type.Array(id, { minItems: 1, maxItems: 100 }) }),
  object({ type: Type.Literal("attention.delete"), attentionIds: Type.Array(id, { minItems: 1, maxItems: 100, uniqueItems: true }) }),
  object({ type: Type.Literal("attention.unacknowledge"), attentionIds: Type.Array(id, { minItems: 1, maxItems: 100, uniqueItems: true }) }),
  object({ type: Type.Literal("attention.snooze"), attentionIds: Type.Array(id, { minItems: 1, maxItems: 100, uniqueItems: true }), until: snoozeUntil }),
  object({ type: Type.Literal("attention.unsnooze"), attentionIds: Type.Array(id, { minItems: 1, maxItems: 100, uniqueItems: true }) }),
]);
export type EngagementCommand = Static<typeof EngagementCommandSchema>;
export const EngagementQuerySchema = Type.Union([
  object({ type: Type.Literal("suggestions.preview"), sessionId: nullableId, allProjects: Type.Boolean() }),
  object({ type: Type.Literal("configuration.review"), proposalId: id }),
]);
export type EngagementQuery = Static<typeof EngagementQuerySchema>;
export type EngagementResponse =
  | { type: "suggestions.preview"; preview: SuggestionPreview }
  | { type: "configuration.review"; proposal: ConfigurationProposal; spec: ConfigurationSpec; before: unknown; warning: string };
