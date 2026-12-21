import { ATTACHMENT_LIMITS, attachmentBytes, mergeAttachments, type Attachment, type AttachmentAccess, type Command, type CommandResult, type ContextPreview } from "../../protocol/src/index.ts";
import { ClientError, type MoguriClient } from "./index.ts";

/** Something the user chose to attach. */
export type AttachmentSource =
  | { kind: "session"; sourceSessionId: string }
  | { kind: "folder"; path: string }
  | { kind: "github"; url: string; access: AttachmentAccess }
  | { kind: "file"; path: string; mode?: "text" | "image" | "document" | "video" | "auto" }
  | { kind: "project_file"; path: string }
  | { kind: "image"; data: string | Promise<string>; name: string }
  /** A file as canonical base64 bytes with its own name (protocol 137), for a client that cannot name a path on the computer. */
  | { kind: "upload"; data: string | Promise<string>; name: string }
  | { kind: "paste"; text: string };
/** `reading` takes the snapshot, `review` waits for the user to approve it, `attaching` keeps it. */
export interface PendingAttachment { id: string; kind: AttachmentSource["kind"]; label: string; status: "reading" | "review" | "attaching" }
export interface AttachmentOptions {
  label?: string;
  /** Shows a folder, GitHub or session snapshot and resolves whether to attach it. Folders and GitHub references always need one; sessions attach without it. */
  review?: (preview: ContextPreview) => Promise<boolean>;
  /** The attachment this one takes the place of, such as an image and its marked-up version. */
  replace?: string;
}
export interface AttachmentCapture extends PendingAttachment { replace?: string; cancelled: boolean; readonly captured: Promise<Attachment[]> }
/** Where captures are staged: the composer, or a queued prompt that is being edited. */
export interface AttachmentTarget { sessionId: string; queueItemId?: string }
type StageCommand = Extract<Command, { type: `attachment.${string}.add` }>;
type StageInput = StageCommand extends infer C ? C extends StageCommand ? Omit<C, "sessionId" | "expectedRevision" | "queueItemId" | "stage"> : never : never;

const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const isDocument = (path: string): boolean => /\.(pdf|docx|xlsx)$/i.test(path);
const sourceKey = (source: AttachmentSource): string | undefined => source.kind === "session" ? `session\0${source.sourceSessionId}` :
  source.kind === "github" ? `github\0${source.url}` : source.kind === "image" ? typeof source.data === "string" ? `image\0${source.data}` : undefined :
    source.kind === "upload" ? typeof source.data === "string" ? `upload\0${source.name}\0${source.data}` : undefined :
    source.kind === "paste" ? undefined : `${source.kind}\0${source.path}`;
const sourceLabel = (source: AttachmentSource): string => source.kind === "session" ? "Session" : source.kind === "image" || source.kind === "upload" ? source.name :
  source.kind === "paste" ? "Pasted text" : source.kind === "github" ? source.url.replace(/^https:\/\/github\.com\//, "") : fileName(source.path);

/** The attachments with one capture added, or an error that leaves the message as it was. */
export function addCapture(current: Attachment[], added: readonly Attachment[], replace?: string): Attachment[] {
  if (replace !== undefined && !current.some((attachment) => attachment.id === replace)) {
    throw new ClientError("attachment_replaced", "The original attachment is no longer in this message, so nothing was replaced.");
  }
  const attachments = mergeAttachments(current, added, replace);
  if (attachments !== current && (attachments.length > ATTACHMENT_LIMITS.count || attachments.reduce((total, attachment) => total + attachmentBytes(attachment), 0) > ATTACHMENT_LIMITS.bytes)) {
    throw new ClientError("attachment_limit", added.length > 1 ?
      "This video's frames do not fit beside the other attachments (16 attachments, 12 MiB). Lower the frame rate or frame cap in Settings, or trim the video." :
      "Use at most 16 attachments and 12 MiB in one message. Remove one first.");
  }
  return attachments;
}

/**
 * Captures attachments in the background (D105). Each one is listed in `pending` from the call that starts it until it settles,
 * asking for one that is still pending joins it, and nothing touches the message until the capture is complete.
 */
export class AttachmentCaptures {
  private captures: AttachmentCapture[] = [];
  private readonly keys = new Map<string, AttachmentCapture>();
  constructor(private readonly client: MoguriClient, private readonly target: AttachmentTarget, private readonly changed: () => void) {}
  get pending(): PendingAttachment[] { return this.captures.map(({ id, kind, label, status }) => ({ id, kind, label, status })); }
  /** Starts a capture, or returns the pending one of the same source with `joined` set. */
  start(source: AttachmentSource, options: AttachmentOptions = {}): { capture: AttachmentCapture; joined: boolean } {
    const base = sourceKey(source), key = base && `${base}\0${options.replace ?? ""}`, existing = key ? this.keys.get(key) : undefined;
    if (existing) return { capture: existing, joined: true };
    const result = Promise.withResolvers<Attachment[]>();
    const capture: AttachmentCapture = { id: crypto.randomUUID(), kind: source.kind, label: options.label ?? sourceLabel(source), status: "reading",
      ...(options.replace === undefined ? {} : { replace: options.replace }), cancelled: false, captured: result.promise };
    this.captures = [...this.captures, capture];
    if (key) this.keys.set(key, capture);
    this.changed();
    void this.run(capture, source, options).finally(() => { if (key) this.keys.delete(key); }).then(result.resolve, result.reject);
    return { capture, joined: false };
  }
  /** Takes every pending capture off the list for a message that was just sent, which waits for them. */
  take(): AttachmentCapture[] { const taken = this.captures; this.captures = []; this.keys.clear(); return taken; }
  settle(capture: AttachmentCapture): void {
    if (!this.captures.includes(capture)) return;
    this.captures = this.captures.filter((entry) => entry !== capture); this.changed();
  }
  cancel(id: string): void {
    const capture = this.captures.find((entry) => entry.id === id);
    if (!capture) return;
    capture.cancelled = true;
    for (const [key, entry] of this.keys) if (entry === capture) this.keys.delete(key);
    this.settle(capture);
    void this.client.command({ type: "attachment.document.cancel", sessionId: this.target.sessionId, captureId: id }).catch((error: unknown) => {
      // Only documents run long enough to stop; every other capture simply finishes unused.
      if (!(error instanceof ClientError && error.code === "document_capture")) console.error("Moguri could not stop a cancelled attachment:", error instanceof Error ? error.message : error);
    });
  }
  private progress(capture: AttachmentCapture, status: PendingAttachment["status"]): void { capture.status = status; this.changed(); }
  private async run(capture: AttachmentCapture, source: AttachmentSource, options: AttachmentOptions): Promise<Attachment[]> {
    if (source.kind === "session" || source.kind === "folder" || source.kind === "github") return this.reviewed(capture, source, options.review);
    if (source.kind === "image") {
      const data = await source.data;
      return capture.cancelled ? [] : this.stage(capture, { type: "attachment.image.add", data, name: source.name });
    }
    if (source.kind === "upload") {
      const data = await source.data;
      return capture.cancelled ? [] : this.stage(capture, { type: "attachment.upload.add", data, name: source.name, ...(isDocument(source.name) ? { captureId: capture.id } : {}) });
    }
    if (source.kind === "paste") return this.stage(capture, { type: "attachment.paste.add", text: source.text });
    if (source.kind === "project_file") {
      if (this.target.queueItemId !== undefined) throw new ClientError("attachment_target", "Attach this file by its full path to a queued prompt.");
      return this.staged(await this.client.command({ type: "attachment.add", sessionId: this.target.sessionId, path: source.path, expectedRevision: 0, stage: "draft" }));
    }
    return this.stage(capture, { type: "attachment.file.add", path: source.path, mode: source.mode ?? "auto",
      ...(source.mode === "document" || (source.mode ?? "auto") !== "image" && isDocument(source.path) ? { captureId: capture.id } : {}) });
  }
  private async reviewed(capture: AttachmentCapture, source: Extract<AttachmentSource, { kind: "session" | "folder" | "github" }>, review: AttachmentOptions["review"]): Promise<Attachment[]> {
    const { sessionId } = this.target;
    if (!review && source.kind !== "session") throw new ClientError("attachment_review", "Review this source before attaching it.");
    for (let attempt = 0; ; attempt++) {
      this.progress(capture, "reading");
      const { preview } = source.kind === "session" ? await this.client.query({ type: "attachment.session.preview", sessionId, sourceSessionId: source.sourceSessionId }) :
        source.kind === "folder" ? await this.client.query({ type: "attachment.folder.preview", sessionId, path: source.path }) :
          await this.client.query({ type: "attachment.github.preview", sessionId, url: source.url, access: source.access });
      if (capture.cancelled) return [];
      capture.label = preview.label;
      if (review) {
        this.progress(capture, "review");
        if (!await review(preview) || capture.cancelled) { capture.cancelled = true; return []; }
      }
      const approved = { expectedDigest: preview.digest, confirm: true as const };
      try {
        return await this.stage(capture, source.kind === "session" ? { type: "attachment.session.add", sourceSessionId: source.sourceSessionId, ...approved } :
          source.kind === "folder" ? { type: "attachment.folder.add", path: source.path, ...approved } : { type: "attachment.github.add", url: source.url, access: source.access, ...approved });
      } catch (error) {
        // A working chat gains text all the time. Read it again when nobody reviewed the exact snapshot; a reviewed one has to be shown again.
        if (!(error instanceof ClientError && error.code === "attachment_stale") || review || attempt === 3) throw error;
      }
    }
  }
  private async stage(capture: AttachmentCapture, command: StageInput): Promise<Attachment[]> {
    this.progress(capture, "attaching");
    const { sessionId, queueItemId } = this.target;
    for (let attempt = 0; ; attempt++) {
      const expectedRevision = queueItemId === undefined ? 0 : this.client.getState().snapshot?.sessions.find((session) => session.id === sessionId)?.queueRevision ?? 0;
      try {
        return await this.staged(await this.client.command({ ...command, sessionId, expectedRevision, ...(queueItemId === undefined ? { stage: "draft" as const } : { queueItemId }) } as Command));
      } catch (error) {
        // Another prompt leaving the queue meanwhile says nothing about this one; the service still checks that it can be edited.
        if (queueItemId === undefined || attempt === 3 || !(error instanceof ClientError && error.code === "revision_conflict")) throw error;
      }
    }
  }
  private async staged(result: CommandResult): Promise<Attachment[]> {
    const { sessionId, queueItemId } = this.target;
    const { attachments } = await this.client.query({ type: "attachment.staged", sessionId, captureId: result.id!, ...(queueItemId === undefined ? {} : { queueItemId }) });
    if (!attachments.length) throw new ClientError("attachment_missing", "The service no longer has this capture. Attach it again.");
    return attachments;
  }
}
