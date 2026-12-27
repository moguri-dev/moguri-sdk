import { ClientError } from "../../client/src/index.ts";
import {
  activeReviewRun, ownedByPullRequest, reviewNoteLocation,
  type ReviewNote, type ReviewPreview, type ReviewPullRequestState, type ReviewRun, type ReviewSeverity, type ReviewSide, type ReviewTarget, type ReviewTargetKind, type SlashResult,
} from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

export interface ReviewNoteInput {
  /** The diff the note is on: `review.diff(sessionId).target`, or the pull request target of a note read from it. */
  target: ReviewTarget; path: string | null; line: number; endLine?: number; side?: ReviewSide; body: string;
  severity?: ReviewSeverity | null; requirement?: string | null;
}
/**
 * Review notes and the review agent (D126). Notes are comments on lines of a session's change that reach its agent only when sent,
 * as one prompt. A review is one direct model request over the change, its files, the work item and the repository's rules; it never
 * sees the session and its findings become notes. Nothing here starts a review or sends a note by itself.
 */
export function createReviewApi(sdk: MoguriSdk) {
  const snapshot = () => sdk.getState().snapshot;
  const notes = (sessionId: string) => (snapshot()?.reviewNotes ?? []).filter((note) => note.sessionId === sessionId);
  const runs = (sessionId: string) => (snapshot()?.reviewRuns ?? []).filter((run) => run.sessionId === sessionId);
  const session = (sessionId: string) => {
    const found = snapshot()?.sessions.find((value) => value.id === sessionId);
    if (!found) throw new ClientError("not_found", "Session not found in the active profile.");
    return found;
  };
  return {
    /** The session's notes as last received, without a read. `list` also re-anchors open notes on the current files. */
    notes,
    /** The session's recent review runs as last received, newest first. */
    runs,
    run: (runId: string) => snapshot()?.reviewRuns?.find((run) => run.id === runId) ?? null,
    list: (sessionId: string) => sdk.query({ type: "review.notes", sessionId }),
    /** The session's change against its base branch, bounded; `paths` picks files when the whole change is over the limit. */
    diff: (sessionId: string, paths?: string[]) => sdk.query({ type: "session.review_diff", sessionId, ...(paths ? { paths } : {}) }),
    add: (sessionId: string, note: ReviewNoteInput) => sdk.command({ type: "review.note.add", sessionId, target: note.target, path: note.path, side: note.side ?? "new",
      line: note.line, endLine: note.endLine ?? note.line, body: note.body, ...(note.severity !== undefined ? { severity: note.severity } : {}),
      ...(note.requirement !== undefined ? { requirement: note.requirement } : {}) }),
    edit: (sessionId: string, noteId: string, body: string, severity?: ReviewSeverity | null) =>
      sdk.command({ type: "review.note.edit", sessionId, noteId, body, ...(severity !== undefined ? { severity } : {}) }),
    resolve: (sessionId: string, noteId: string, resolved = true) => sdk.command({ type: "review.note.resolve", sessionId, noteId, resolved }),
    remove: (sessionId: string, noteId: string) => sdk.command({ type: "review.note.remove", sessionId, noteId }),
    /** Sends notes to the session's agent as one prompt. Without `noteIds` it sends every open note. */
    send: async (sessionId: string, noteIds?: string[], delivery: "queue" | "steer" = "queue") => {
      const chosen = noteIds ?? notes(sessionId).filter((note) => note.state === "open").map((note) => note.id);
      if (!chosen.length) throw new ClientError("review_notes_empty", "This session has no open review notes to send.");
      return sdk.command({ type: "review.notes.send", sessionId, noteIds: chosen, delivery, expectedRevision: session(sessionId).queueRevision });
    },
    /** Notes from the failed checks or the unresolved review threads of the session's linked pull request. Nothing is written to GitHub. */
    fromPullRequest: (sessionId: string, source: "checks" | "threads") => sdk.command({ type: "review.notes.from_pr", sessionId, source }),
    /** What a review would send, its model and estimated cost. It calls no model. */
    preview: (sessionId: string, target: ReviewTargetKind = "local", paths?: string[]) =>
      sdk.query({ type: "review.run.preview", sessionId, target, ...(paths ? { paths } : {}) }),
    /** Starts the review a preview described. The caller has shown that preview's cost; a changed input is refused, not reviewed. */
    start: (sessionId: string, preview: Pick<ReviewPreview, "target" | "inputDigest">, paths?: string[]) =>
      sdk.command({ type: "review.run.start", sessionId, target: preview.target.kind, expectedDigest: preview.inputDigest, confirmCost: true, ...(paths ? { paths } : {}) }),
    stop: (runId: string) => sdk.command({ type: "review.run.stop", runId }),
    /** The same review on a pull request of a project's repository, with or without a chat. */
    pullRequest: createPullRequestReviewApi(sdk),
  };
}
/**
 * Reviews of a pull request itself (protocol 146, D131). The service reads the pull request and its linked issue or card through the
 * project's GitHub account and never writes to GitHub. Notes and runs are kept with the pull request, by project and number.
 */
function createPullRequestReviewApi(sdk: MoguriSdk) {
  const snapshot = () => sdk.getState().snapshot;
  const notes = (projectId: string, pullRequest: number) => (snapshot()?.reviewNotes ?? []).filter((note) => ownedByPullRequest(note, projectId, pullRequest));
  const runs = (projectId: string, pullRequest: number) => (snapshot()?.reviewRuns ?? []).filter((run) => ownedByPullRequest(run, projectId, pullRequest));
  const list = (projectId: string, pullRequest: number) => sdk.query({ type: "review.notes", projectId, pullRequest });
  return {
    /** Notes and recent runs as last received, without a read. */
    notes, runs,
    /** Reads the pull request's head, marks notes of another head outdated and says which chats notes can be sent to. */
    list,
    /** The diff its notes are anchored on. Over 512 KiB it is empty until `paths` picks files. */
    diff: (projectId: string, pullRequest: number, paths?: string[]) => sdk.query({ type: "review.diff", projectId, pullRequest, ...(paths ? { paths } : {}) }),
    /** What a review would send, the work items it is checked against, its model and estimated cost. It calls no model. */
    preview: (projectId: string, pullRequest: number, paths?: string[]) => sdk.query({ type: "review.run.preview", projectId, pullRequest, ...(paths ? { paths } : {}) }),
    /** Starts the previewed review with the same `paths`. A moved head (`review_head_moved`) or changed input is refused, not reviewed. */
    start: (projectId: string, pullRequest: number, preview: Pick<ReviewPreview, "target" | "inputDigest">, paths?: string[]) => {
      if (preview.target.kind !== "pull-request" || preview.target.number !== pullRequest) throw new ClientError("review_target", "This preview is of another change. Preview this pull request first.");
      return sdk.command({ type: "review.run.start", projectId, pullRequest, expectedHeadSha: preview.target.headSha, expectedDigest: preview.inputDigest, confirmCost: true, ...(paths ? { paths } : {}) });
    },
    resolve: (projectId: string, pullRequest: number, noteId: string, resolved = true) => sdk.command({ type: "review.note.resolve", projectId, pullRequest, noteId, resolved }),
    remove: (projectId: string, pullRequest: number, noteId: string) => sdk.command({ type: "review.note.remove", projectId, pullRequest, noteId }),
    /** Sends notes as one prompt to a chat of `list().pullRequest.send`. Without `noteIds` it sends every open note, without `sessionId` to the first such chat. */
    send: async (projectId: string, pullRequest: number, options: { sessionId?: string; noteIds?: string[]; delivery?: "queue" | "steer" } = {}) => {
      const listed = options.sessionId && options.noteIds ? null : await list(projectId, pullRequest), sessionId = options.sessionId ?? listed?.pullRequest?.send.sessionIds[0];
      if (!sessionId) throw new ClientError("review_send_chat", listed?.pullRequest?.send.reason ?? "No chat owns this pull request's branch. Nothing was sent.");
      const noteIds = options.noteIds ?? listed!.notes.filter((note) => note.state === "open").map((note) => note.id);
      if (!noteIds.length) throw new ClientError("review_notes_empty", "This pull request has no open review notes to send.");
      const session = snapshot()?.sessions.find((value) => value.id === sessionId);
      if (!session) throw new ClientError("not_found", "Session not found in the active profile.");
      return sdk.command({ type: "review.notes.send", projectId, pullRequest, sessionId, noteIds, delivery: options.delivery ?? "queue", expectedRevision: session.queueRevision });
    },
  };
}
export type ReviewApi = ReturnType<typeof createReviewApi>;

const usage = "Use /review-notes [list|add PATH:LINE[-END] TEXT|resolve ID|reopen ID|remove ID|send [steer]|checks|threads|run [pr]|run [pr] confirm DIGEST|stop].";
const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
const usd = (value: number | null) => value === null ? "cost unknown" : `about $${value.toFixed(value < 0.1 ? 4 : 2)}`;
const firstLine = (text: string) => { const line = text.split("\n")[0]!.trim(); return line.length > 100 ? `${line.slice(0, 97)}...` : line; };

/** One line per run: its outcome, findings and what was left out. */
export function reviewRunLine(run: ReviewRun): string {
  const left = run.truncation.omittedFiles.length, unseen = run.truncation.unseenFiles?.length ?? 0, cut = [...(unseen ? [`${unseen} file${unseen === 1 ? "" : "s"} without a text diff not reviewed`] : []), ...(left ? [`${left} file${left === 1 ? "" : "s"} left out`] : []), ...(run.truncation.workItemBytes !== null ? ["work item cut"] : []),
    ...(run.truncation.rulesBytes !== null ? ["rules cut"] : [])];
  const outcome = run.status === "finished" ? `${run.findings} finding${run.findings === 1 ? "" : "s"}${run.dropped ? `, ${run.dropped} dropped for not matching the diff` : ""}` :
    run.status === "running" ? "running" : `${run.status}${run.error ? `: ${firstLine(run.error)}` : ""}`;
  return `Review ${run.id.slice(0, 8)} by ${run.modelId}: ${outcome}${cut.length ? ` (${cut.join(", ")})` : ""}`;
}
/** A readable list of a session's notes and its last review, shared by the TUI and CLI. A finished review is advice, never an approval. */
export function reviewNotesSummary(notes: readonly ReviewNote[], runs: readonly ReviewRun[] = []): string {
  const last = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))[0], resolved = notes.filter((note) => note.state === "resolved").length;
  const shown = notes.filter((note) => note.state !== "resolved").sort((a, b) => Number(a.path === null) - Number(b.path === null) || (a.path ?? "").localeCompare(b.path ?? "") ||
    a.line - b.line || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const lines = shown.map((note) => `${note.id.slice(0, 8)} [${note.state}] ${reviewNoteLocation(note)}${note.severity ? ` ${note.severity}` : ""}: ${firstLine(note.body)}`);
  const checklist = last?.result?.requirements.map((requirement) => `  ${requirement.status}: ${firstLine(requirement.text)}`) ?? [];
  return [...(lines.length ? lines : ["No review notes. Use /review-notes add PATH:LINE TEXT, or /review-notes run for a review of this change."]),
    ...(resolved ? [`${resolved} resolved note${resolved === 1 ? "" : "s"} not shown.`] : []),
    ...(last ? [reviewRunLine(last), ...(last.result ? [`  ${firstLine(last.result.summary)}`] : []), ...(checklist.length ? ["Requirements:", ...checklist] : [])] : [])].join("\n");
}
/** One line on a pull request's state, for a header above its notes. */
export function reviewPullRequestLine(state: ReviewPullRequestState): string {
  const name = `${state.repository ?? "Pull request"} #${state.number}`;
  return state.state === "unknown" ? `${name}: not read. ${state.diagnostic ?? ""}`.trimEnd() :
    `${name}: ${state.draft && state.state === "open" ? "draft" : state.state}${state.headSha ? ` at ${state.headSha.slice(0, 8)}` : ""}${state.fork ? `, from ${state.fork === "deleted" ? "a deleted fork" : `the fork ${state.fork}`}` : ""}`;
}
/** What a review would send and cost, as text to confirm before starting it. */
export function reviewPreviewSummary(preview: ReviewPreview): string {
  const bytes = preview.inputBytes, left = preview.truncation.omittedFiles, unseen = preview.truncation.unseenFiles ?? [];
  const names = (files: string[]) => `${files.slice(0, 10).join(", ")}${files.length > 10 ? ` and ${files.length - 10} more` : ""}`;
  return [`Review of ${preview.target.kind === "local" ? "this session's change" : `pull request #${preview.target.number}`} by ${preview.modelId ?? "no model (set review.model in Settings first)"}.`,
    `Input: ${kib(bytes.total)} (diff ${kib(bytes.diff)}, files ${kib(bytes.files)}, work item ${kib(bytes.workItem)}, rules ${kib(bytes.rules)}).`,
    `${preview.requests} request${preview.requests === 1 ? "" : "s"}, about ${preview.estimatedTokens ?? "unknown"} tokens, ${usd(preview.estimatedUsd)}.`,
    ...(preview.pullRequest ? [reviewPullRequestLine(preview.pullRequest)] : []),
    ...(preview.workItems?.length ? [`Checked against: ${preview.workItems.map((item) => item.title).join("; ")}.`] : []),
    ...(preview.missing.includes("work-item") ? ["No work item is linked, so requirements will not be checked."] : []),
    ...(preview.skippedWorkItems?.length ? [`Linked but not read: ${preview.skippedWorkItems.join(" ")}`] : []),
    ...(preview.missing.includes("repository-rules") ? ["The repository has no AGENTS.md or CONTRIBUTING.md to review against."] : []),
    ...(left.length ? [`Left out or not sent in full: ${names(left)}.`] : []),
    ...(unseen.length ? [`Not reviewed, GitHub shows no text diff: ${names(unseen)}.`] : []),
    ...(preview.truncation.workItemBytes !== null ? ["The work item is over its bound and will be cut."] : []),
    ...(preview.truncation.rulesBytes !== null ? ["The repository rules are over their bound and will be cut."] : []),
    "The reviewer sees only this input, never the chat. Its findings are advice, not an approval."].join("\n");
}

/** Shared `/review-notes` handling across desktop, TUI and CLI: list, add by `path:line`, resolve, remove, send, notes from the pull request, run and stop. */
export async function reviewNotesSlash(sdk: MoguriSdk, sessionId: string, argument: string): Promise<SlashResult> {
  const text = argument.trim(), [action = "list", ...words] = text.split(/\s+/).filter(Boolean);
  const one = (prefix: string | undefined) => {
    const matches = prefix ? sdk.review.notes(sessionId).filter((note) => note.id === prefix || prefix.length >= 4 && note.id.startsWith(prefix)) : [];
    if (matches.length !== 1) throw new ClientError("review_notes_command", "Give one note ID or unique prefix of at least 4 characters from /review-notes.");
    return matches[0]!;
  };
  if (action === "list" && !words.length) {
    const listed = await sdk.review.list(sessionId);
    return { kind: "text", text: reviewNotesSummary(listed.notes, listed.runs) };
  }
  if (action === "add") {
    const match = /^add\s+(\S+?):([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?\s+([\s\S]+)$/.exec(text);
    if (!match) throw new ClientError("review_notes_command", "Use /review-notes add PATH:LINE TEXT or PATH:LINE-END TEXT. The line is one the change adds or keeps.");
    const line = Number(match[2]), endLine = match[3] ? Number(match[3]) : line, { target } = await sdk.review.diff(sessionId, [match[1]!]);
    await sdk.review.add(sessionId, { target, path: match[1]!, line, endLine, body: match[4]!.trim() });
    return { kind: "ok", message: `Added a note on ${match[1]}:${line}${endLine === line ? "" : `-${endLine}`}. The agent sees it only after /review-notes send.` };
  }
  if ((action === "resolve" || action === "reopen" || action === "remove") && words.length === 1) {
    const note = one(words[0]);
    if (action === "remove") await sdk.review.remove(sessionId, note.id); else await sdk.review.resolve(sessionId, note.id, action === "resolve");
    return { kind: "ok", message: `${action === "remove" ? "Removed" : action === "resolve" ? "Resolved" : "Reopened"} the note on ${reviewNoteLocation(note)}.` };
  }
  if (action === "send" && (!words.length || words.length === 1 && words[0] === "steer")) {
    const open = sdk.review.notes(sessionId).filter((note) => note.state === "open");
    await sdk.review.send(sessionId, open.map((note) => note.id), words.length ? "steer" : "queue");
    return { kind: "ok", message: `Sent ${open.length} review note${open.length === 1 ? "" : "s"} to the agent as one prompt.` };
  }
  if ((action === "checks" || action === "threads") && !words.length) {
    const result = await sdk.review.fromPullRequest(sessionId, action);
    return { kind: "ok", message: result.notice ?? "The linked pull request was read." };
  }
  if (action === "stop" && !words.length) {
    const running = sdk.review.runs(sessionId).find(activeReviewRun);
    if (!running) throw new ClientError("review_notes_command", "No review of this session is running.");
    await sdk.review.stop(running.id);
    return { kind: "ok", message: "The review was stopped. Its findings so far were not recorded." };
  }
  if (action === "run") {
    const target: ReviewTargetKind = words[0] === "pr" ? "pull-request" : "local", rest = words[0] === "pr" ? words.slice(1) : words;
    if (rest.length && (rest.length !== 2 || rest[0] !== "confirm" || !/^[a-f0-9]{8,64}$/.test(rest[1]!))) throw new ClientError("review_notes_command", usage);
    const preview = await sdk.review.preview(sessionId, target);
    if (!rest.length) {
      return { kind: "text", text: `${reviewPreviewSummary(preview)}\n${preview.modelId ? `To start it: /review-notes run ${target === "local" ? "" : "pr "}confirm ${preview.inputDigest.slice(0, 12)}` :
        "Nothing can start until a review model is chosen."}` };
    }
    if (!preview.inputDigest.startsWith(rest[1]!)) throw new ClientError("review_input_changed", "The change, its work item or the repository rules changed since that preview. Run /review-notes run again; no model was called.");
    await sdk.review.start(sessionId, preview);
    return { kind: "ok", message: `The review started on ${preview.modelId}. Its findings appear in /review-notes; stop it with /review-notes stop.` };
  }
  throw new ClientError("review_notes_command", usage);
}
