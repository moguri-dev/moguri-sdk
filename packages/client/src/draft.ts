import type { Attachment, CommandResult, Session } from "../../protocol/src/index.ts";
import { ClientError, type MoguriClient } from "./index.ts";
import { isContinueWork, type ContinueWorkChoice, type ContinueWorkReview } from "../../protocol/src/kanban.ts";
import { MAX_TEXT } from "../../protocol/src/core.ts";
import { pasteLineCount } from "../../protocol/src/inputs.ts";
import { addCapture, AttachmentCaptures, type AttachmentCapture, type AttachmentOptions, type AttachmentSource, type PendingAttachment } from "./attachments.ts";

export interface DraftState {
  text: string;
  attachments: Attachment[];
  dirty: boolean;
  saving: boolean;
  conflict: boolean;
  error: string | null;
  pendingInput: DraftPendingInput | null;
  /** Attachments still being captured. Typing and sending go on; a sent message waits for its own. */
  pendingAttachments: PendingAttachment[];
}
export interface DraftPendingInput {
  text: string;
  attachments: Attachment[];
  delivery: "auto" | "queue" | "steer" | "interrupt";
  held: boolean;
}
export const pendingInputStatus = (input: DraftPendingInput): string => input.held ? "Holding prompt..." :
  input.delivery === "steer" ? "Sending steer..." : input.delivery === "interrupt" ? "Sending interrupt..." : "Sending message...";
export interface DraftDictation { update(text: string): void; close(): void }
export class DraftEditor {
  private state: DraftState;
  private revision: number;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private task?: Promise<void>;
  private readonly captures: AttachmentCaptures;
  private readonly attaching = new Map<AttachmentCapture, Promise<Attachment[]>>();
  private latest: Session["draft"];
  private base: Session["draft"];
  private submission?: Promise<CommandResult>;
  private intakeBarrier?: Promise<void>;
  private readonly ownedInputs = new Set<string>();
  private externalRevision = 0;
  private disposed = false;
  private retryUnsent = false;
  private readonly unsubscribe: () => void;
  constructor(private readonly client: MoguriClient, readonly sessionId: string, draft: Session["draft"]) {
    this.revision = draft.revision;
    this.latest = draft;
    this.base = draft;
    this.state = { text: draft.text, attachments: draft.attachments, dirty: false, saving: false, conflict: false, error: null, pendingInput: null, pendingAttachments: [] };
    this.captures = new AttachmentCaptures(client, { sessionId }, () => this.update({ pendingAttachments: this.captures.pending }));
    this.unsubscribe = client.subscribe(() => {
      if (!this.retryUnsent) return;
      if (this.task) void this.task.then(this.recoverUnsent, this.recoverUnsent);
      else this.recoverUnsent();
    });
  }
  private recoverUnsent = (): void => {
    if (!this.retryUnsent || this.disposed || this.task || this.intakeBarrier || this.client.getState().status !== "connected") return;
    this.retryUnsent = false;
    const session = this.client.getState().snapshot?.sessions.find((session) => session.id === this.sessionId);
    if (!session || session.status === "archived") {
      this.update({ error: "The original draft session is unavailable or archived. Your unsent edit is preserved; no other session was used." }); return;
    }
    this.receive(session.draft);
    if (this.state.dirty && !this.state.conflict) void this.flush().catch(() => console.error("Moguri reconnected draft save failed; its unsent edit and exact error remain visible."));
  };
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  getState = () => this.state;
  private update(change: Partial<DraftState>): void { this.state = { ...this.state, ...change }; for (const listener of this.listeners) listener(); }
  receive(draft: Session["draft"]): void {
    if (draft.revision < this.latest.revision) return;
    this.latest = draft;
    if (this.task || this.intakeBarrier || draft.revision <= this.revision) return;
    this.externalRevision++;
    if (this.state.conflict) return;
    if (this.state.dirty) {
      if (draft.source && this.ownedInputs.has(draft.source.inputId)) { this.receiveOwned(draft, this.base); return; }
      this.update({ conflict: true, error: "Another client changed this draft. Your text is preserved. Reload theirs or explicitly keep yours." });
    } else {
      this.revision = draft.revision; this.base = draft;
      this.update({ text: draft.text, attachments: draft.attachments, conflict: false, error: null });
    }
  }
  private receiveOwned(draft: Session["draft"], base: Pick<Session["draft"], "text" | "attachments">): void {
    const mine = this.state;
    if (mine.dirty && draft.text !== base.text && draft.text !== mine.text) {
      this.update({ conflict: true, error: "Your original queued command changed the saved text while you edited a newer draft. Both are preserved; review before keeping either version." });
      return;
    }
    const removed = new Set(base.attachments.filter((entry) => !mine.attachments.some((local) => local.id === entry.id)).map((entry) => entry.id));
    const attachments = mine.dirty ? [...draft.attachments.filter((entry) => !removed.has(entry.id)),
      ...mine.attachments.filter((entry) => !base.attachments.some((previous) => previous.id === entry.id) && !draft.attachments.some((saved) => saved.id === entry.id))] : draft.attachments;
    const text = mine.dirty ? mine.text : draft.text;
    this.revision = draft.revision; this.base = draft; this.latest = draft;
    this.update({ text, attachments, dirty: text !== draft.text || JSON.stringify(attachments) !== JSON.stringify(draft.attachments), conflict: false, error: null });
  }
  edit(text: string, attachments = this.state.attachments): void {
    this.update({ text, attachments, dirty: true, error: this.state.conflict ? this.state.error : null });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.flush().catch(() => console.error("Moguri draft autosave failed; the unsent edit and error remain visible.")); }, 200);
  }
  startDictation(start = this.state.text.length, end = start): DraftDictation {
    if (this.submission || this.intakeBarrier) throw new ClientError("input_pending", "Wait for the original input acknowledgement before dictating. Your newer local draft was preserved; no delayed microphone was started.");
    let source = this.state.text, from = start, to = end, closed = false;
    const external = this.externalRevision;
    const splitsPair = (offset: number) => offset > 0 && offset < source.length && /[\ud800-\udbff]/.test(source[offset - 1]!) && /[\udc00-\udfff]/.test(source[offset]!);
    if (this.disposed || this.state.conflict || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      from < 0 || from > to || to > source.length || splitsPair(from) || splitsPair(to)) throw new ClientError("dictation_selection", "Resolve the current draft and choose a valid original text selection before dictating.");
    return {
      update: (text) => {
        if (closed || this.disposed || this.externalRevision !== external || this.state.conflict) throw new ClientError("dictation_stale", "The original dictation draft changed or closed. Existing text was preserved.");
        if (typeof text !== "string" || !text.isWellFormed()) throw new ClientError("dictation_text", "The local recognizer did not return valid text. Existing text was preserved.");
        if (!text.trim()) return;
        const current = this.state.text;
        if (current !== source) {
          let prefix = 0, suffix = 0;
          while (prefix < Math.min(source.length, current.length) && source[prefix] === current[prefix]) prefix++;
          if (splitsPair(prefix)) prefix--;
          while (suffix < Math.min(source.length, current.length) - prefix && source[source.length - suffix - 1] === current[current.length - suffix - 1]) suffix++;
          const previousEnd = source.length - suffix;
          if (previousEnd <= from) { const delta = current.length - source.length; from += delta; to += delta; }
          else if (prefix < to) { closed = true; throw new ClientError("dictation_edited", "You edited the active dictated text. Recognition stopped; your correction was preserved."); }
        }
        const before = current.slice(0, from), after = current.slice(to), spoken = text.trim();
        const leading = /[\p{L}\p{N}\p{P}]$/u.test(before) && !/[([{]$/.test(before) && /^[\p{L}\p{N}]/u.test(spoken) ? " " : "";
        const trailing = after && !/^[\s,.;:!?)}\]]/.test(after) ? " " : "";
        const replacement = `${leading}${spoken}${trailing}`, next = before + replacement + after;
        if (next.length > MAX_TEXT) throw new ClientError("dictation_limit", "Dictation would exceed the inline composer limit. Existing text was preserved.");
        if (next !== current) this.edit(next);
        source = next; to = from + replacement.length;
      },
      close: () => { closed = true; },
    };
  }
  flush(): Promise<void> {
    clearTimeout(this.timer);
    if (this.intakeBarrier) return this.intakeBarrier.then(() => this.flush());
    if (this.task) return this.task;
    if (this.state.conflict) return Promise.reject(new Error(this.state.error ?? "Draft conflict."));
    this.task = (async () => {
      let reconciledOwnWrite = false;
      while (this.state.dirty) {
        const text = this.state.text;
        const attachments = this.state.attachments;
        this.update({ saving: true, error: null });
        this.retryUnsent = false;
        try {
          const result = await this.client.command({
            type: "draft.save", sessionId: this.sessionId, expectedRevision: this.revision, text, attachments,
          });
          if (result.revision === undefined) throw new Error("The service did not acknowledge the draft revision.");
          this.revision = result.revision;
          this.base = { revision: result.revision, text, attachments };
          // An input submitted while this save was in flight now owns the editor state; it saves and sends its own text.
          if (this.intakeBarrier) break;
          this.update({ dirty: text !== this.state.text || attachments !== this.state.attachments });
        } catch (error) {
          this.retryUnsent = error instanceof ClientError && error.code === "disconnected";
          const conflict = error instanceof ClientError && error.code === "revision_conflict";
          const saved = this.client.getState().snapshot?.sessions.find((session) => session.id === this.sessionId)?.draft;
          if (conflict && !reconciledOwnWrite && saved && saved.revision > this.revision && saved.source && this.ownedInputs.has(saved.source.inputId)) {
            this.receiveOwned(saved, this.base);
            if (!this.state.conflict) { reconciledOwnWrite = true; continue; }
          }
          this.update({
            conflict, error: conflict ? "Another client changed this draft. Your text is preserved. Reload theirs or explicitly keep yours." :
              error instanceof Error ? error.message : "Draft could not be saved. Keep this window open and retry.",
          });
          throw error;
        } finally { if (!this.intakeBarrier) this.update({ saving: false }); }
      }
    })().finally(() => { this.task = undefined; this.receive(this.latest); this.recoverUnsent(); });
    return this.task;
  }
  /** Text of up to 50 lines goes in at the selection; longer text becomes an attached file, and returns to the composer if that fails. */
  async paste(pastedText: string, start = this.state.text.length, end = start): Promise<void> {
    const { text } = this.state, before = text.slice(0, start), after = text.slice(end);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > text.length) throw new ClientError("paste_selection", "Choose a valid selection in the current unsent draft.");
    if (pasteLineCount(pastedText) <= 50) { this.edit(`${before}${pastedText}${after}`); return this.flush(); }
    const capture = this.attach({ kind: "paste", text: pastedText });
    this.edit(`${before}${after}`);
    try { await capture; }
    catch (error) {
      clearTimeout(this.timer);
      const current = this.state.text;
      this.update({ text: current === `${before}${after}` ? `${before}${pastedText}${after}` : `${current}${current && "\n"}${pastedText}`,
        attachments: this.state.attachments.filter((attachment) => attachment.kind !== "paste_file" || this.base.attachments.some((saved) => saved.id === attachment.id)),
        dirty: true, error: error instanceof Error ? error.message : "The pasted text could not be attached. It is back in the composer." });
      throw error;
    }
  }
  reload(): void {
    if (this.task || this.intakeBarrier) return;
    this.revision = this.latest.revision;
    this.base = this.latest;
    this.update({ text: this.latest.text, attachments: this.latest.attachments, dirty: false, saving: false, conflict: false, error: null });
  }
  keepMine(): Promise<void> {
    if (this.intakeBarrier) return Promise.reject(new ClientError("input_pending", "Wait for the exact original input acknowledgement before resolving this draft."));
    this.revision = this.latest.revision;
    this.base = this.latest;
    this.update({ dirty: true, conflict: false, error: null });
    return this.flush();
  }
  /**
   * Attaches in the background: `pendingAttachments` lists it before this returns, and the message changes only once the
   * capture is complete (D105). Asking again for something still pending joins it. A string is a project file path.
   */
  attach(source: AttachmentSource | string, options: AttachmentOptions = {}): Promise<Attachment[]> {
    if (this.disposed) return Promise.reject(new ClientError("draft_closed", "This composer is closed. Nothing was attached."));
    const { capture, joined } = this.captures.start(typeof source === "string" ? { kind: "project_file", path: source } : source, options);
    const pending = this.attaching.get(capture);
    if (joined && pending) return pending;
    const task = this.keep(capture).finally(() => { this.attaching.delete(capture); this.captures.settle(capture); });
    this.attaching.set(capture, task);
    return task;
  }
  private async keep(capture: AttachmentCapture): Promise<Attachment[]> {
    let added: Attachment[];
    try { added = await capture.captured; }
    // A cancelled capture has nothing to report. The message that took one over reports its failure itself, but pasted text must return to the composer.
    catch (error) { if (capture.cancelled || !this.attaching.has(capture) && capture.kind !== "paste") return []; throw error; }
    if (capture.cancelled || this.disposed) return [];
    if (!this.attaching.has(capture)) return added;
    const attachments = addCapture(this.state.attachments, added, capture.replace);
    this.captures.settle(capture);
    if (attachments !== this.state.attachments) { this.edit(this.state.text, attachments); await this.flush(); }
    return added;
  }
  cancelAttachment(id: string): void { this.captures.cancel(id); }
  /** Resolves once every pending attachment is in the saved draft, for work that reads the draft from the service. */
  async ready(): Promise<void> { await Promise.all(this.attaching.values()); await this.flush(); }
  async send(delivery: "auto" | "queue" | "steer" | "interrupt", held = false): Promise<CommandResult> {
    return this.submitInput((expectedRevision) => this.client.command({ type: "message.send", sessionId: this.sessionId, expectedRevision, delivery, ...(held ? { held: true } : {}) }), { delivery, held });
  }
  submit(intake: (expectedRevision: number) => Promise<CommandResult>): Promise<CommandResult> {
    return this.submitInput(intake);
  }
  /**
   * Submits the current draft as input. The composer empties and `pendingInput` shows the input at once, before any
   * round trip: the draft save and the input command then run behind the intake barrier, so text typed meanwhile is a
   * newer local draft. A failure puts the submitted text back in front of anything typed since.
   */
  private submitInput(intake: (expectedRevision: number) => Promise<CommandResult>, pending?: Pick<DraftPendingInput, "delivery" | "held">): Promise<CommandResult> {
    const previous = this.submission, requested = this.state.text;
    // Immediate only when nothing else owns the draft: an earlier input or a conflict keeps the checked path below.
    const immediate = !previous && !this.intakeBarrier && !this.state.conflict && !this.disposed;
    const submitted = { ...this.state }, barrier = Promise.withResolvers<void>();
    let owned = false;
    const shown = (): void => {
      owned = true;
      this.retryUnsent = false;
      this.intakeBarrier = barrier.promise;
      this.update({ text: "", attachments: [], dirty: false, saving: true, error: null, pendingAttachments: [],
        pendingInput: pending ? { text: submitted.text, attachments: structuredClone(submitted.attachments), ...pending } : null });
    };
    const saving = immediate ? this.task : undefined;
    const captures = immediate ? this.captures.take() : [];
    for (const capture of captures) this.attaching.delete(capture);
    if (immediate) { clearTimeout(this.timer); shown(); }
    const task = (async () => {
      let revision = this.revision, dispatched = false;
      try {
        if (immediate) {
          // A save that was already in flight finishes first; its failure is this input's failure.
          const settled = await Promise.allSettled(captures.map((capture) => capture.captured));
          let failure: unknown;
          for (const [index, capture] of captures.entries()) {
            const result = settled[index]!;
            try { if (result.status === "rejected") throw result.reason; submitted.attachments = addCapture(submitted.attachments, result.value, capture.replace); }
            catch (error) { failure ??= error; }
          }
          await saving;
          if (failure) throw failure;
          if (captures.length && this.state.pendingInput) this.update({ pendingInput: { ...this.state.pendingInput, attachments: structuredClone(submitted.attachments) } });
          if (this.base.text !== submitted.text || JSON.stringify(this.base.attachments) !== JSON.stringify(submitted.attachments)) {
            const saved = await this.client.command({ type: "draft.save", sessionId: this.sessionId, expectedRevision: this.revision, text: submitted.text, attachments: submitted.attachments });
            if (saved.revision === undefined) throw new Error("The service did not acknowledge the draft revision.");
            this.revision = saved.revision;
            this.base = { revision: saved.revision, text: submitted.text, attachments: submitted.attachments };
          }
        } else {
          if (previous) await previous;
          if (this.state.text !== requested) throw new ClientError("draft_changed", "The draft changed while its previous input was acknowledged. Your newer text was preserved; submit it explicitly.");
          await this.ready();
          if (this.state.dirty || this.state.conflict || this.state.text !== requested) throw new Error("Save or resolve the exact original draft before sending. Newer text was preserved.");
          Object.assign(submitted, this.state);
          shown();
        }
        revision = this.revision; dispatched = true;
        const result = await intake(revision);
        if (!result.id) throw new ClientError("input_acknowledgement", "The service did not identify the original input. Inspect its actual queue before retrying; no duplicate input was sent.");
        this.ownedInputs.add(result.id);
        const oldest = this.ownedInputs.values().next().value;
        if (this.ownedInputs.size > 256 && oldest !== undefined) this.ownedInputs.delete(oldest);
        const observed = this.client.getState().snapshot?.sessions.find((session) => session.id === this.sessionId)?.draft;
        const saved = observed && observed.revision >= this.latest.revision ? observed : this.latest;
        if (!saved || saved.revision <= revision) throw new ClientError("input_acknowledgement", "The original input has no acknowledged draft consumption. Inspect the retained input before retrying.");
        if (saved.revision === revision + 1 && !saved.text || saved.source?.inputId === result.id) this.receiveOwned(saved, { text: "", attachments: [] });
        else { this.intakeBarrier = undefined; this.receive(saved); }
        return result;
      } catch (error) {
        if (!owned) throw error;
        const unchanged = this.latest.revision === revision && this.latest.text === submitted.text &&
          JSON.stringify(this.latest.attachments) === JSON.stringify(submitted.attachments);
        const message = error instanceof Error ? error.message : "The original input acknowledgement failed.";
        // Before dispatch nothing reached the queue, so the input simply returns to the composer.
        if (!dispatched && !this.state.dirty) this.update({ text: submitted.text, attachments: submitted.attachments, dirty: submitted.dirty || !unchanged, error: message });
        else if (!this.state.dirty) this.update({ text: submitted.text, attachments: submitted.attachments, dirty: !unchanged, conflict: !unchanged,
          error: `${message}${unchanged ? "" : " Inspect the original queue before retrying; its acknowledgement is uncertain."}` });
        else if (!dispatched) {
          // Text typed after submitting stays, behind the input that was not sent.
          const attachments = [...submitted.attachments, ...this.state.attachments.filter((entry) => !submitted.attachments.some((sent) => sent.id === entry.id))];
          this.update({ text: `${submitted.text}${submitted.text && this.state.text ? "\n\n" : ""}${this.state.text}`, attachments, dirty: true,
            error: `${message} Your input was not sent; it is back in the composer with the text you typed since.` });
        }
        else this.update({ conflict: true, error: `${message} Your newer local draft was preserved. Inspect the original input before resolving this conflict.` });
        throw error;
      } finally {
        if (this.intakeBarrier === barrier.promise) this.intakeBarrier = undefined;
        barrier.resolve();
        if (owned) { this.update({ saving: false, pendingInput: null }); this.receive(this.latest); }
        if (owned && !this.disposed && this.state.dirty && !this.state.conflict) {
          clearTimeout(this.timer);
          this.timer = setTimeout(() => { void this.flush().catch(() => console.error("Moguri buffered draft save failed; its input and error remain visible.")); }, 200);
        }
      }
    })();
    this.submission = task;
    const settled = () => { if (this.submission === task) this.submission = undefined; };
    void task.then(settled, settled);
    return task;
  }
  async reviewContinueWork(): Promise<ContinueWorkReview> {
    await this.ready();
    if (this.state.dirty || this.state.conflict || !isContinueWork(this.state.text)) throw new ClientError("continue_work_draft", "Review the exact saved continue-work draft before choosing its route.");
    return { profileId: this.client.profileId, sessionId: this.sessionId, expectedRevision: this.revision, text: this.state.text };
  }
  async chooseContinueWork(review: ContinueWorkReview, choice: ContinueWorkChoice): Promise<CommandResult> {
    await this.flush();
    if (!("expectedRevision" in review) || review.profileId !== this.client.profileId || review.sessionId !== this.sessionId || review.expectedRevision !== this.revision ||
      review.text !== this.state.text || this.state.dirty || this.state.conflict) {
      throw new ClientError("continue_work_stale", "The draft or owning profile changed while choosing. Your text was preserved; review this request again.");
    }
    const result = await this.client.command({ type: "message.send", sessionId: this.sessionId, expectedRevision: review.expectedRevision,
      delivery: "queue", continueWorkChoice: choice });
    const saved = this.client.getState().snapshot?.sessions.find((session) => session.id === this.sessionId)?.draft;
    if (saved) this.receive(saved);
    return result;
  }
  dispose(): void { this.disposed = true; this.unsubscribe(); clearTimeout(this.timer); this.listeners.clear(); }
}
