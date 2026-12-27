import { randomUUID } from "node:crypto";
import {
  MoguriError, REVIEW_LIMITS, formatReviewNotes, ownedByPullRequest, reanchorReviewNote, reviewAnchor, sessionPullRequestUrls,
  type CommandResult, type EventInput, type ReviewAnchor, type ReviewCommand, type ReviewDiffResponse, type ReviewNote, type ReviewQuery,
  type ReviewResponse, type ReviewRun, type ReviewSide, type ReviewTarget, type Session, type Snapshot,
} from "../../../packages/protocol/src/index.ts";
import { readProjectFile } from "./files.ts";
import { assertFolderAccess } from "./project-policy.ts";
import { readGitFile, readReviewDiff, type ReviewDiffRead } from "./project-git.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

export interface ReviewCheckout { root: string; deniedFolders: string[]; baseRefs: string[]; filters: string[] }
export interface ReviewNotesHost {
  snapshot(): Snapshot;
  commit(events: EventInput[]): void;
  now(): number;
  /** The session's Local checkout. Throws for a session that has none. */
  checkout(session: Session, signal: AbortSignal): Promise<ReviewCheckout>;
  /** Sends one prompt through the session's own queue path; `events` joins the same commit with the queued item's ID. */
  send(session: Session, text: string, delivery: "queue" | "steer", finish: WorkspaceFinish, events: (messageId: string) => EventInput[]): CommandResult;
}
/** A pull request of a project's repository that holds its own notes and runs, with no chat (D131). */
export interface PullRequestOwner { id: null; projectId: string; pullRequest: number }
/** What notes and runs belong to. */
export type ReviewOwner = Session | PullRequestOwner;
export const ownership = (owner: ReviewOwner): Pick<ReviewNote, "sessionId" | "projectId"> => owner.id === null ? { sessionId: null, projectId: owner.projectId } : { sessionId: owner.id };
type SessionCommand<K extends ReviewCommand["type"]> = Extract<ReviewCommand, { type: K; sessionId: string }> extends infer T ? T extends { pullRequest: number } ? never : T : never;
type NoteCommand = SessionCommand<"review.note.add" | "review.note.edit" | "review.note.resolve" | "review.note.remove" | "review.notes.send">;
type SettleCommand = Pick<Extract<ReviewCommand, { type: "review.note.resolve" }>, "type" | "noteId" | "resolved"> | Pick<Extract<ReviewCommand, { type: "review.note.remove" }>, "type" | "noteId">;
export type SendCommand = Pick<Extract<ReviewCommand, { type: "review.notes.send" }>, "noteIds" | "delivery" | "expectedRevision">;
const FILE_BYTES = 4 * 1024 * 1024;
/** A file that is absent, denied, binary or too large: a reason to treat it as not there, unlike any other failure. */
export const unreadableFile = (error: unknown): boolean => error instanceof MoguriError ||
  typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
export const reviewLines = (text: string): string[] => text.length ? text.replace(/\n$/, "").split("\n").map((line) => line.endsWith("\r") ? line.slice(0, -1) : line) : [];
const order = (a: ReviewNote, b: ReviewNote) => (a.path === null ? 1 : 0) - (b.path === null ? 1 : 0) || (a.path ?? "").localeCompare(b.path ?? "") || a.line - b.line || a.createdAt.localeCompare(b.createdAt);

/** Review notes of sessions (D126): the user's and the reviewer's remarks on a diff, kept across restarts and found again after edits. */
export class ReviewNotes {
  constructor(private readonly host: ReviewNotesHost) {}

  session(id: string): Session {
    const session = this.host.snapshot().sessions.find((value) => value.id === id);
    if (!session) throw new MoguriError("session_missing", "This session no longer exists.", 404);
    return session;
  }
  pullRequest(projectId: string, pullRequest: number): PullRequestOwner {
    if (!this.host.snapshot().projects.some((project) => project.id === projectId)) throw new MoguriError("project_missing", "This project no longer exists.", 404);
    return { id: null, projectId, pullRequest };
  }
  /** The chat or pull request a run belongs to. Throws when it is gone. */
  owner(run: Pick<ReviewRun, "sessionId" | "projectId" | "target">): ReviewOwner {
    if (run.sessionId !== null) return this.session(run.sessionId);
    if (!run.projectId || run.target.kind !== "pull-request") throw new MoguriError("review_owner", "This review lost its owner. Nothing was recorded.", 409);
    return this.pullRequest(run.projectId, run.target.number);
  }
  private owned(owner: ReviewOwner, value: Pick<ReviewNote, "sessionId" | "projectId" | "target">): boolean {
    return owner.id === null ? ownedByPullRequest(value, owner.projectId, owner.pullRequest) : value.sessionId === owner.id;
  }
  notes(owner: ReviewOwner): ReviewNote[] { return (this.host.snapshot().reviewNotes ?? []).filter((note) => this.owned(owner, note)).sort(order); }
  runs(owner: ReviewOwner): ReviewRun[] { return (this.host.snapshot().reviewRuns ?? []).filter((run) => this.owned(owner, run)); }
  event<K extends "review.note_added" | "review.note_edited" | "review.note_resolved" | "review.note_removed" | "review.notes_sent" | "review.note_outdated" | "review.note_moved">(
    owner: ReviewOwner, type: K, payload: Extract<EventInput, { event_type: K }>["payload"]): EventInput {
    return { event_type: type, profile_id: this.host.snapshot().profileId, project_id: owner.projectId, ...(owner.id === null ? {} : { session_id: owner.id }), payload } as EventInput;
  }
  private note(owner: ReviewOwner, noteId: string): ReviewNote {
    const note = this.notes(owner).find((value) => value.id === noteId);
    if (!note) throw new MoguriError("review_note_missing", `This review note is not in the ${owner.id === null ? "pull request" : "session"}.`, 404);
    return note;
  }
  private stamp(): string { return new Date(this.host.now()).toISOString(); }

  /** A new note record; the caller commits it. Refuses once its owner holds too many unresolved notes. */
  create(owner: ReviewOwner, input: Pick<ReviewNote, "target" | "path" | "side" | "line" | "endLine" | "anchor" | "body" | "author" | "requirement" | "severity" | "githubCommentId">, pending = 0): ReviewNote {
    if (Buffer.byteLength(input.body) > REVIEW_LIMITS.noteBody) throw new MoguriError("review_note_size", "A review note holds at most 8 KiB of text. Nothing was saved.");
    if (this.notes(owner).filter((note) => note.state !== "resolved").length + pending >= REVIEW_LIMITS.openNotes) {
      throw new MoguriError("review_note_limit", `A ${owner.id === null ? "pull request" : "session"} keeps at most ${REVIEW_LIMITS.openNotes} unresolved review notes. Resolve or remove some first; nothing was saved.`, 409);
    }
    const at = this.stamp();
    return { id: randomUUID(), ...ownership(owner), ...input, state: "open", sentMessageId: null, createdAt: at, updatedAt: at };
  }

  /** The current lines of one side of a file, or null when the file is gone, unreadable, binary or outside what may be shown. */
  private async lines(checkout: ReviewCheckout, target: Extract<ReviewTarget, { kind: "local" }>, path: string, side: ReviewSide, signal: AbortSignal): Promise<string[] | null> {
    try {
      if (side === "old") { const text = await readGitFile(checkout.root, target.base, path, signal, checkout.filters); return text === null ? null : reviewLines(text); }
      await assertFolderAccess(checkout.root, path, false, { denied: checkout.deniedFolders, readOnly: [] });
      return reviewLines((await readProjectFile(checkout.root, path, FILE_BYTES)).text);
    } catch (error) {
      if (signal.aborted || !unreadableFile(error)) throw error;
      return null;
    }
  }

  async diff(session: Session, paths: readonly string[] | undefined, signal: AbortSignal): Promise<ReviewDiffResponse & { read: ReviewDiffRead }> {
    const checkout = await this.host.checkout(session, signal);
    const read = await readReviewDiff(checkout.root, { deniedFolders: checkout.deniedFolders }, checkout.baseRefs, signal, checkout.filters);
    const unknown = paths?.filter((path) => !read.files.some((file) => file.path === path)) ?? [];
    if (unknown.length) throw new MoguriError("review_diff_path", `Not part of this change: ${unknown.slice(0, 5).join(", ")}. Nothing was substituted.`, 409);
    const selected = read.files.filter((file) => !paths || paths.includes(file.path)), totalBytes = read.files.reduce((total, file) => total + file.bytes, 0);
    const size = selected.reduce((total, file) => total + file.bytes, 0);
    if (paths && size > REVIEW_LIMITS.diffBytes) throw new MoguriError("review_diff_limit", "The picked files are still larger than 512 KiB of diff. Pick fewer files; nothing was cut silently.", 409);
    const overLimit = size > REVIEW_LIMITS.diffBytes;
    return { type: "session.review_diff", target: { kind: "local", base: read.base, head: null }, baseRef: read.baseRef, totalBytes, overLimit,
      files: read.files.map(({ diff: _diff, ...file }) => ({ ...file, included: !overLimit && selected.some((value) => value.path === file.path) })),
      diff: overLimit ? "" : selected.map((file) => file.diff).join(""), read };
  }

  /** Events that move or mark outdated the session's local notes whose lines changed. Pull request notes are checked by their builder. */
  async refresh(session: Session, signal: AbortSignal): Promise<EventInput[]> {
    const pending = this.notes(session).filter((note) => note.target.kind === "local" && note.path !== null && note.anchor.text.length && (note.state === "open" || note.state === "outdated"));
    if (!pending.length) return [];
    let checkout: ReviewCheckout;
    try { checkout = await this.host.checkout(session, signal); }
    catch (error) {
      if (signal.aborted || !(error instanceof MoguriError)) throw error;
      console.error("Review notes were not re-anchored:", error.code);
      return [];
    }
    const files = new Map<string, string[] | null>(), events: EventInput[] = [];
    for (const note of pending) {
      if (note.target.kind !== "local" || note.path === null) continue;
      const key = `${note.side}\n${note.target.base}\n${note.path}`;
      if (!files.has(key)) files.set(key, await this.lines(checkout, note.target, note.path, note.side, signal));
      const lines = files.get(key) ?? null, found = lines ? reanchorReviewNote(lines, note) : { kind: "outdated" as const };
      if (found.kind === "moved") events.push(this.event(session, "review.note_moved", { noteId: note.id, line: found.line, endLine: found.endLine }));
      else if (found.kind === "outdated" && note.state !== "outdated") events.push(this.event(session, "review.note_outdated", { noteId: note.id }));
      else if (found.kind === "kept" && note.state === "outdated") events.push(this.event(session, "review.note_moved", { noteId: note.id, line: note.line, endLine: note.endLine }));
    }
    return events;
  }

  async query(query: Extract<ReviewQuery, { type: "review.notes"; sessionId: string } | { type: "session.review_diff" }>, signal: AbortSignal): Promise<ReviewResponse> {
    const session = this.session(query.sessionId);
    if (query.type === "session.review_diff") { const { read: _read, ...response } = await this.diff(session, query.paths, signal); return response; }
    const events = await this.refresh(session, signal);
    if (events.length) this.host.commit(events);
    return { type: "review.notes", notes: this.notes(session), runs: this.runs(session) };
  }

  async execute(command: NoteCommand, finish: WorkspaceFinish, signal: AbortSignal): Promise<CommandResult> {
    const session = this.session(command.sessionId);
    if (command.type === "review.note.add") {
      const note = this.create(session, { target: command.target, path: command.path, side: command.side, line: command.line, endLine: command.endLine,
        anchor: await this.anchor(session, command, signal), body: command.body, author: { kind: "user" }, requirement: command.requirement ?? null,
        severity: command.severity ?? null, githubCommentId: null });
      return finish([this.event(session, "review.note_added", { note })], { id: note.id });
    }
    if (command.type === "review.notes.send") return this.send(session, session, command, () => this.refresh(session, signal), finish);
    if (command.type === "review.note.edit") {
      const note = this.note(session, command.noteId);
      if (note.author.kind !== "user") throw new MoguriError("review_note_author", "Only your own notes can be edited. Resolve or remove this one instead.", 409);
      if (Buffer.byteLength(command.body) > REVIEW_LIMITS.noteBody) throw new MoguriError("review_note_size", "A review note holds at most 8 KiB of text. Nothing was saved.");
      const next: ReviewNote = { ...note, body: command.body, severity: command.severity === undefined ? note.severity : command.severity, updatedAt: this.stamp() };
      return finish([this.event(session, "review.note_edited", { note: next })], { id: note.id });
    }
    return this.settle(session, command, finish);
  }
  /** Resolves, reopens or removes one note. */
  settle(owner: ReviewOwner, command: SettleCommand, finish: WorkspaceFinish): CommandResult {
    const note = this.note(owner, command.noteId);
    if (command.type === "review.note.remove") return finish([this.event(owner, "review.note_removed", { noteId: note.id })], { id: note.id });
    const resolved = command.resolved ?? true;
    if (resolved === (note.state === "resolved")) return finish([], { id: note.id });
    return finish([this.event(owner, "review.note_resolved", { note: { ...note, state: resolved ? "resolved" : "open", updatedAt: this.stamp() } })], { id: note.id });
  }

  private async anchor(session: Session, command: Extract<ReviewCommand, { type: "review.note.add" }>, signal: AbortSignal): Promise<ReviewAnchor> {
    const empty: ReviewAnchor = { before: [], text: [], after: [] };
    if (command.path === null) {
      if (command.line !== 0 || command.endLine !== 0) throw new MoguriError("review_note_range", "A note without a file has no lines.");
      return empty;
    }
    if (command.line < 1 || command.endLine < command.line || command.endLine - command.line >= REVIEW_LIMITS.noteLines) {
      throw new MoguriError("review_note_range", `A note covers 1 to ${REVIEW_LIMITS.noteLines} lines of one file, first line first.`);
    }
    if (command.target.kind === "pull-request") {
      const { repository, number } = command.target, url = `https://github.com/${repository}/pull/${number}`.toLowerCase();
      if (!sessionPullRequestUrls(session, this.host.snapshot()).some((value) => value.toLowerCase() === url)) {
        throw new MoguriError("review_note_target", "This pull request is not linked to the session. Nothing was saved.", 409);
      }
      if (!command.anchor || command.anchor.text.length !== command.endLine - command.line + 1) {
        throw new MoguriError("review_note_anchor", "A note on a pull request carries the lines it was written on, as the patch shows them. Nothing was saved.");
      }
      return command.anchor;
    }
    const checkout = await this.host.checkout(session, signal), lines = await this.lines(checkout, command.target, command.path, command.side, signal);
    const anchor = lines && reviewAnchor(lines, command.line, command.endLine);
    if (!anchor) throw new MoguriError("review_note_anchor", `${command.path} has no lines ${command.line}-${command.endLine} on that side. Nothing was saved.`, 409);
    return anchor;
  }

  /** Sends notes of `owner` to a chat as one prompt. `refresh` checks them first and returns what changed. */
  async send(session: Session, owner: ReviewOwner, command: SendCommand, refresh: () => Promise<EventInput[]>, finish: WorkspaceFinish): Promise<CommandResult> {
    if (session.queueRevision !== command.expectedRevision) throw new MoguriError("revision_conflict", "Another client changed this session's queue. Reload it before sending notes.", 409);
    const refreshed = await refresh();
    const current = this.session(session.id);
    if (current.queueRevision !== command.expectedRevision) throw new MoguriError("revision_conflict", "Another client changed this session's queue. Reload it before sending notes.", 409);
    const notes = command.noteIds.map((noteId) => this.note(owner, noteId)).map((note): ReviewNote => {
      for (const event of refreshed) {
        if (event.event_type === "review.note_moved" && event.payload.noteId === note.id) return { ...note, line: event.payload.line, endLine: event.payload.endLine, state: "open" };
        if (event.event_type === "review.note_outdated" && event.payload.noteId === note.id) return { ...note, state: "outdated" };
      }
      return note;
    });
    const resolved = notes.filter((note) => note.state === "resolved");
    if (resolved.length) throw new MoguriError("review_note_resolved", "A resolved note is not sent. Reopen it first; nothing was sent.", 409);
    return this.host.send(current, formatReviewNotes([...notes].sort(order)), command.delivery, finish,
      (messageId) => [...refreshed, this.event(owner, "review.notes_sent", { noteIds: notes.map((note) => note.id), messageId, ...(owner.id === null ? { sessionId: current.id } : {}) })]);
  }
}
