import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { HOST_PATH_LINE, insideHostPath } from "./core.ts";
import { ExternalChatQuerySchemas, type ExternalChatResponse } from "./external-chat.ts";

/**
 * Protocol 143 (D127): Claude Code sessions started outside Moguri, watched and steered from Moguri
 * (`docs/architecture/external-sessions.md`). They are observed, never owned: no budget, queue, worktree or Moguri approval applies.
 */
const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });

export const EXTERNAL_HOOK_DEFAULT_PORT = 47_843;
export const EXTERNAL_HOOK_PATH = "/v1/external/hooks/";
/** The variable Moguri's own Claude Code runs carry, so the hook listener skips them. */
export const MOGURI_HARNESS_VARIABLE = "MANAGED_BY_MOGURI";
export const MOGURI_HARNESS_HEADER = "x-managed-by-moguri";
/** The Claude Code hook events Moguri installs. Any other event that reaches the listener is counted and dropped. */
export const EXTERNAL_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "Notification", "Stop", "SessionEnd"] as const;
export type ExternalHookEvent = (typeof EXTERNAL_HOOK_EVENTS)[number];
export const EXTERNAL_LIMITS = {
  /** Records kept in the snapshot; the oldest gone ones leave first. */
  sessions: 200,
  /** Activity summaries a read returns per session. */
  activity: 200,
  /** Characters of one stored preview: a prompt, a tool argument, a message. */
  preview: 240,
  /** One hook payload. */
  /** A tool result carries whole files and images, and a refused call can deliver no message. Only bounded previews are kept. */
  payloadBytes: 16 * 1024 * 1024,
  /** Seconds a permission request waits for Moguri before the terminal prompt takes over. */
  waitDefaultSeconds: 25, waitMinSeconds: 5, waitMaxSeconds: 120,
  /** Seconds Claude Code gives the permission hook; always above the longest wait. */
  permissionHookTimeoutSeconds: 125,
  /** Seconds Claude Code gives every other hook. */
  hookTimeoutSeconds: 5, sessionEndHookTimeoutSeconds: 2,
  /** Open permission requests at once; later ones go straight to the terminal prompt. */
  openApprovals: 20,
  /** Closed approvals and finished actions kept in the snapshot. */
  recent: 20,
  /** Hook payloads recorded per minute; the rest are answered and counted, not stored. */
  eventsPerMinute: 600,
  notes: 10, noteBytes: 8 * 1024, promptBytes: 64 * 1024,
  transcriptEntries: 200, transcriptBytes: 2 * 1024 * 1024, transcriptText: 4000,
} as const;

/** The agents whose sessions Moguri can watch today. */
export const EXTERNAL_AGENTS = ["claude-code"] as const;
export type ExternalAgent = (typeof EXTERNAL_AGENTS)[number];
export const EXTERNAL_AGENT_LABELS: Record<ExternalAgent, string> = { "claude-code": "Claude Code" };
/** Bounds of one answered question (protocol 152, D156). A call beyond them is left to the terminal. */
const QUESTION_LIMITS = { questions: 16, options: 16, text: 4000, label: 400, description: 1000, answer: 8 * 1024 } as const;

export const ExternalSessionsSettingsSchema = object({
  /** Off by default. On starts the watcher; the hook is a separate, reviewed step. */
  enabled: Type.Boolean(),
  /** Seconds a permission request waits for an answer from Moguri. Absent means 25. */
  approvalWaitSeconds: Type.Optional(Type.Integer({ minimum: EXTERNAL_LIMITS.waitMinSeconds, maximum: EXTERNAL_LIMITS.waitMaxSeconds })),
  /** The fixed loopback port of the hook listener. Absent means 47843. Changing it needs the hook installed again. */
  hookPort: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65_535 })),
  /** Protocol 152 (D156): agents whose sessions are all followed, so phones are notified about them. Absent means none. */
  followAgents: Type.Optional(Type.Array(Type.Literal("claude-code"), { uniqueItems: true, maxItems: EXTERNAL_AGENTS.length })),
});
export type ExternalSessionsSettings = Static<typeof ExternalSessionsSettingsSchema>;
type WithExternalSettings = { externalSessions?: ExternalSessionsSettings };
export const externalSessionsEnabled = (settings: WithExternalSettings): boolean => settings.externalSessions?.enabled === true;
export const externalApprovalWaitSeconds = (settings: WithExternalSettings): number => settings.externalSessions?.approvalWaitSeconds ?? EXTERNAL_LIMITS.waitDefaultSeconds;
export const externalHookPort = (settings: WithExternalSettings): number => settings.externalSessions?.hookPort ?? EXTERNAL_HOOK_DEFAULT_PORT;

/** Whether phones are told about this session: the user's choice for it, else the setting for its agent. Off by default. */
export const externalFollowed = (session: Pick<ExternalSession, "agent" | "follow">, settings: WithExternalSettings): boolean =>
  session.follow ?? settings.externalSessions?.followAgents?.includes(session.agent) ?? false;

export type ExternalSessionState = "working" | "waiting" | "idle" | "done" | "failed" | "stopped" | "gone";
export interface ExternalNote { id: string; externalSessionId: string; text: string; queuedAt: string }
export interface ExternalSession {
  /** Moguri's id, stable across restarts. */
  id: string;
  agent: ExternalAgent;
  /** Claude Code's full session id; null until Claude Code reports one. */
  nativeId: string | null;
  /** A background session's short id, the one `claude stop` takes. */
  shortId: string | null;
  cwd: string;
  name: string | null;
  state: ExternalSessionState;
  waitingFor: string | null;
  /** A Claude Code background session: it can take a new prompt and a stop. */
  background: boolean;
  source: { listed: boolean; hooked: boolean;
    /** The session's waiting hook is connected, so a message wakes it while it is idle (D140). Absent: it reads a message with its next prompt. */
    wakes?: true };
  /** The Moguri project whose folder contains `cwd`, when there is one. */
  projectId: string | null;
  startedAt: string | null;
  firstSeenAt: string; lastSeenAt: string;
  lastActivityAt: string | null;
  /** The latest activity as one short line. The transcript is never stored. */
  summary: string | null;
  /** Claude Code's own transcript file, read on demand for display only. */
  transcriptPath: string | null;
  notes: ExternalNote[];
  /** Set after a take-over. */
  adoptedSessionId: string | null;
  /** The user's own choice to follow this session or not (D156). Absent: the setting for its agent decides. */
  follow?: boolean;
  revision: number;
}
/** What the watcher or the hook listener saw of one session. The projection keeps notes, summary, adoption and following. */
export type ExternalObservation = Omit<ExternalSession, "notes" | "adoptedSessionId" | "follow" | "revision" | "summary" | "lastActivityAt" | "firstSeenAt">;

export type ExternalActivityKind = "session_start" | "prompt" | "tool" | "permission" | "notification" | "stop" | "session_end";
export interface ExternalActivity {
  id: string; at: string; kind: ExternalActivityKind;
  tool: string | null;
  /** A bounded, redacted preview: never a full prompt, argument or result. */
  preview: string | null;
  outcome: "ok" | "failed" | null;
}
/** One question Claude Code asks with its question tool (D156), bounded and with likely secrets masked. */
export interface ExternalQuestion { question: string; header: string | null; multiSelect: boolean; options: { label: string; description: string | null }[] }
/** The user's answer to one question: option indexes, own words, or both. Neither means skipped. */
export interface ExternalQuestionAnswer { choices: number[]; text?: string }
export type ExternalApprovalExpiry = "timeout" | "closed" | "restart" | "disabled";
export interface ExternalApproval {
  /** Moguri's request id, one per hook call. Claude Code's payload has none. */
  id: string; externalSessionId: string;
  tool: string; preview: string | null;
  /** Present when Claude Code asks the user questions: they are answered, not allowed. */
  questions?: ExternalQuestion[];
  requestedAt: string; expiresAt: string;
  status: "waiting" | "allowed" | "denied" | "expired";
  expiry: ExternalApprovalExpiry | null;
  closedAt: string | null;
}
export interface ExternalAction {
  id: string; kind: "prompt" | "stop"; externalSessionId: string;
  preview: string | null;
  /** `started` is written before the command runs; `unconfirmed` means Moguri restarted or timed out before it saw the exit. */
  status: "started" | "exited" | "unconfirmed";
  exitCode: number | null;
  /** Claude Code said it started a copy under a new session id instead of continuing in place. */
  copied: boolean;
  diagnostic: string | null;
  startedAt: string; endedAt: string | null;
}
export interface ExternalHooksRecord {
  installed: boolean;
  settingsPath: string; port: number;
  /** Digests only: the token and the user's settings never enter the event stream. */
  tokenDigest: string; blockDigest: string;
  /** The settings file's digest right after Moguri wrote it. */
  fileDigest: string;
  events: ExternalHookEvent[];
  at: string; revision: number;
}
export interface ExternalWatchReport { status: "ok" | "failing" | "unavailable"; diagnostic: string | null; at: string }
export interface ExternalSnapshot {
  sessions: ExternalSession[];
  /** Waiting requests, then the latest closed ones. */
  approvals: ExternalApproval[];
  actions: ExternalAction[];
  hooks: ExternalHooksRecord | null;
  watch: ExternalWatchReport | null;
}
export const emptyExternalSnapshot = (): ExternalSnapshot => ({ sessions: [], approvals: [], actions: [], hooks: null, watch: null });

export interface ExternalSessionEventPayloads {
  /** First sight, or a change of state, name or folder. */
  "external.session_observed": { session: ExternalObservation;
    /** Protocol 152: the state before, when this changed it. */
    from?: ExternalSessionState };
  /** One hook payload as a bounded, redacted summary. */
  "external.activity_observed": { externalSessionId: string; activity: ExternalActivity };
  "external.approval_requested": { approval: Pick<ExternalApproval, "id" | "externalSessionId" | "tool" | "preview" | "questions" | "requestedAt" | "expiresAt"> };
  /** The user's answer was written to that hook call's open connection. */
  "external.approval_answered": { requestId: string; allow: boolean; actor: "user"; at: string };
  "external.approval_expired": { requestId: string; reason: ExternalApprovalExpiry; at: string };
  /** Protocol 152 (D156): the user follows one session, or not. */
  "external.session_followed": { externalSessionId: string; follow: boolean; at: string };
  "external.note_queued": { note: ExternalNote };
  "external.note_withdrawn": { noteId: string; at: string };
  /** `stop`: at a stop, or by waking the idle session after one. `prompt`: as added context of a running turn, with a prompt or a tool result. */
  "external.note_delivered": { noteId: string; via: "stop" | "prompt"; at: string };
  "external.prompt_sent": { action: ExternalAction };
  "external.stop_sent": { action: ExternalAction };
  "external.session_adopted": { externalSessionId: string; sessionId: string; nativeSessionId: string; at: string };
  "external.hooks_recorded": { hooks: Omit<ExternalHooksRecord, "revision"> };
  "external.watch_reported": { report: ExternalWatchReport };
}
export const externalSessionEventTypes = ["external.session_observed", "external.activity_observed", "external.approval_requested", "external.approval_answered",
  "external.approval_expired", "external.note_queued", "external.note_withdrawn", "external.note_delivered", "external.prompt_sent", "external.stop_sent",
  "external.session_adopted", "external.hooks_recorded", "external.watch_reported", "external.session_followed"] as const;
export type ExternalSessionEventType = (typeof externalSessionEventTypes)[number];
/**
 * What a paired phone may do with an external session: answer one permission request or question, follow it, queue or withdraw a note, send a prompt to a
 * background session and stop one. Installing the hook, listing on demand, starting a session and taking one over stay on the computer.
 */
const PHONE_EXTERNAL_FIELDS = {
  "external.approval.respond": ["requestId", "allow"],
  "external.question.answer": ["requestId", "answers"],
  "external.follow": ["id", "follow"],
  "external.note.queue": ["id", "text"],
  "external.note.withdraw": ["noteId"],
  "external.prompt.send": ["id", "text"],
  "external.stop": ["id"],
} as const satisfies Record<string, readonly string[]>;
export const PHONE_EXTERNAL_COMMAND_TYPES = Object.keys(PHONE_EXTERNAL_FIELDS) as (keyof typeof PHONE_EXTERNAL_FIELDS)[];
/** What a phone may read beyond the snapshot. The hook preview holds the listener's token and is never among them. */
export const PHONE_EXTERNAL_QUERY_TYPES = ["external.status", "external.activity", "external.transcript", "external.chat", "external.git", "external.files", "external.file"] as const;
/** Why a phone may not send this external session command, or null when it is in scope or not an external command. */
export function phoneExternalViolation(command: { type: string } & Record<string, unknown>): string | null {
  if (!command.type.startsWith("external.")) return null;
  const fields = (PHONE_EXTERNAL_FIELDS as Record<string, readonly string[] | undefined>)[command.type];
  if (!fields) return "A paired phone can watch and steer an external session, but installing the hook, starting a session and taking one over are done on your computer.";
  return Object.keys(command).some((key) => key !== "type" && !fields.includes(key)) ? "A paired phone can answer, follow, note, prompt or stop an external session, but cannot add other fields." : null;
}
/** One event of the family without its profile; the service adds that when it commits. */
export type ExternalSessionEvent = { [K in ExternalSessionEventType]: { event_type: K; payload: ExternalSessionEventPayloads[K] } }[ExternalSessionEventType];
type ExternalEvent = ExternalSessionEvent;
const externalEventTypes = new Set<string>(externalSessionEventTypes);
export const isExternalSessionEvent = <T extends { event_type: string }>(event: T): event is T & ExternalEvent => externalEventTypes.has(event.event_type);
/** Any event of this family, or a settings value that only protocol 143 understands, pins a store to protocol 143 or later. */
export const hasExternalSessionHistory = (event: { event_type: string; payload?: unknown }): boolean => externalEventTypes.has(event.event_type) ||
  event.event_type === "application.phone_command_admitted" && typeof event.payload === "object" && event.payload !== null &&
    (PHONE_EXTERNAL_COMMAND_TYPES as readonly unknown[]).includes((event.payload as { commandType?: unknown }).commandType) ||
  event.event_type === "settings.updated" && typeof event.payload === "object" && event.payload !== null &&
    (event.payload as { settings?: WithExternalSettings }).settings?.externalSessions !== undefined;

/** What only protocol 152 understands: followed sessions, questions and the states before a change. */
export const hasExternalFollowHistory = (event: { event_type: string; payload?: unknown }): boolean => {
  const payload = record(event.payload);
  switch (event.event_type) {
    case "external.session_followed": return true;
    case "external.session_observed": return payload?.from !== undefined;
    case "external.approval_requested": return record(payload?.approval)?.questions !== undefined;
    case "application.phone_command_admitted": return payload?.commandType === "external.question.answer" || payload?.commandType === "external.follow";
    case "settings.updated": return record(record(payload?.settings)?.externalSessions)?.followAgents !== undefined;
    default: return false;
  }
};

/** The projection's working state. `applyExternalEvent` is the only writer. */
export interface ExternalProjection {
  sessions: Map<string, ExternalSession>;
  approvals: Map<string, ExternalApproval>;
  actions: Map<string, ExternalAction>;
  notes: Map<string, ExternalNote>;
  hooks: ExternalHooksRecord | null;
  watch: ExternalWatchReport | null;
}
export const createExternalProjection = (): ExternalProjection => ({ sessions: new Map(), approvals: new Map(), actions: new Map(), notes: new Map(), hooks: null, watch: null });
const activitySummary = (activity: ExternalActivity): string | null => {
  const text = activity.kind === "tool" ? [activity.tool, activity.preview].filter(Boolean).join(": ") : activity.preview ?? "";
  const line = `${activity.kind === "tool" && activity.outcome === "failed" ? "Failed: " : ""}${text}`.trim();
  return line ? line.slice(0, EXTERNAL_LIMITS.preview) : null;
};
function trim<T>(entries: Map<string, T>, open: (entry: T) => boolean, limit: number): void {
  const closed = [...entries].filter(([, entry]) => !open(entry));
  for (const [key] of closed.slice(0, Math.max(0, closed.length - limit))) entries.delete(key);
}
/** One external event's effect. `adopt` reports a take-over so the caller can mark the Moguri session it created. */
export function applyExternalEvent(state: ExternalProjection, event: ExternalEvent, adopt?: (sessionId: string, from: { externalSessionId: string; nativeSessionId: string }) => void): void {
  const session = (key: string) => state.sessions.get(key);
  switch (event.event_type) {
    case "external.session_observed": {
      const seen = event.payload.session, previous = session(seen.id);
      state.sessions.set(seen.id, { ...seen, firstSeenAt: previous?.firstSeenAt ?? seen.lastSeenAt, summary: previous?.summary ?? null, lastActivityAt: previous?.lastActivityAt ?? null,
        notes: previous?.notes ?? [], adoptedSessionId: previous?.adoptedSessionId ?? null, ...(previous?.follow === undefined ? {} : { follow: previous.follow }), revision: (previous?.revision ?? -1) + 1 });
      if (state.sessions.size > EXTERNAL_LIMITS.sessions) {
        const gone = [...state.sessions.values()].filter((entry) => entry.state === "gone" && !entry.adoptedSessionId).sort((a, b) => a.lastSeenAt.localeCompare(b.lastSeenAt));
        for (const entry of gone.slice(0, state.sessions.size - EXTERNAL_LIMITS.sessions)) state.sessions.delete(entry.id);
      }
      break;
    }
    case "external.session_followed": {
      const owner = session(event.payload.externalSessionId);
      if (owner) Object.assign(owner, { follow: event.payload.follow, revision: owner.revision + 1 });
      break;
    }
    case "external.activity_observed": {
      const owner = session(event.payload.externalSessionId);
      if (owner) Object.assign(owner, { summary: activitySummary(event.payload.activity) ?? owner.summary, lastActivityAt: event.payload.activity.at, revision: owner.revision + 1 });
      break;
    }
    case "external.approval_requested":
      state.approvals.set(event.payload.approval.id, { ...event.payload.approval, status: "waiting", expiry: null, closedAt: null });
      break;
    case "external.approval_answered": {
      const approval = state.approvals.get(event.payload.requestId);
      if (approval?.status === "waiting") Object.assign(approval, { status: event.payload.allow ? "allowed" : "denied", closedAt: event.payload.at });
      trim(state.approvals, (entry) => entry.status === "waiting", EXTERNAL_LIMITS.recent);
      break;
    }
    case "external.approval_expired": {
      const approval = state.approvals.get(event.payload.requestId);
      if (approval?.status === "waiting") Object.assign(approval, { status: "expired", expiry: event.payload.reason, closedAt: event.payload.at });
      trim(state.approvals, (entry) => entry.status === "waiting", EXTERNAL_LIMITS.recent);
      break;
    }
    case "external.note_queued": {
      const note = event.payload.note, owner = session(note.externalSessionId);
      state.notes.set(note.id, note);
      if (owner) Object.assign(owner, { notes: [...owner.notes, note], revision: owner.revision + 1 });
      break;
    }
    case "external.note_withdrawn": case "external.note_delivered": {
      const note = state.notes.get(event.payload.noteId), owner = note && session(note.externalSessionId);
      state.notes.delete(event.payload.noteId);
      if (owner) Object.assign(owner, { notes: owner.notes.filter((entry) => entry.id !== event.payload.noteId), revision: owner.revision + 1 });
      break;
    }
    case "external.prompt_sent": case "external.stop_sent":
      state.actions.set(event.payload.action.id, event.payload.action);
      trim(state.actions, (entry) => entry.status === "started", EXTERNAL_LIMITS.recent);
      break;
    case "external.session_adopted": {
      const owner = session(event.payload.externalSessionId);
      if (owner) Object.assign(owner, { adoptedSessionId: event.payload.sessionId, revision: owner.revision + 1 });
      adopt?.(event.payload.sessionId, { externalSessionId: event.payload.externalSessionId, nativeSessionId: event.payload.nativeSessionId });
      break;
    }
    case "external.hooks_recorded":
      state.hooks = { ...event.payload.hooks, revision: (state.hooks?.revision ?? -1) + 1 };
      break;
    case "external.watch_reported":
      state.watch = event.payload.report;
      break;
  }
}
const stateOrder: Record<ExternalSessionState, number> = { waiting: 0, working: 1, idle: 2, done: 3, failed: 4, stopped: 5, gone: 6 };
/** Sessions that need the user first, then running ones, then the rest by latest sight. */
export const sortExternalSessions = (sessions: readonly ExternalSession[]): ExternalSession[] =>
  [...sessions].sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id));
export function externalSnapshot(state: ExternalProjection): ExternalSnapshot {
  const approvals = [...state.approvals.values()];
  return { sessions: sortExternalSessions([...state.sessions.values()]),
    approvals: [...approvals.filter((entry) => entry.status === "waiting"), ...approvals.filter((entry) => entry.status !== "waiting").reverse()],
    actions: [...state.actions.values()].reverse(), hooks: state.hooks, watch: state.watch };
}

const path = Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH_LINE });
export const ExternalSessionCommandSchema = Type.Union([
  /** Writes the reviewed change to the user's Claude Code settings. `expectedDigest` is the digest `external.hooks.preview` returned. */
  object({ type: Type.Literal("external.hooks.install"), expectedDigest: hash, acknowledge: Type.Literal(true) }),
  /** Removes exactly what Moguri wrote. A changed entry is reported and left alone. */
  object({ type: Type.Literal("external.hooks.remove"), expectedDigest: hash, acknowledge: Type.Literal(true) }),
  /** Lists Claude Code sessions now instead of at the next poll. */
  object({ type: Type.Literal("external.refresh") }),
  /** Answers one waiting permission request of an external session. The answer goes to that hook call and nowhere else. */
  object({ type: Type.Literal("external.approval.respond"), requestId: Type.String({ minLength: 1, maxLength: 64 }), allow: Type.Boolean() }),
  /** Protocol 152 (D156). Answers the questions of one waiting request, one answer per question in their order. At least one is not skipped. */
  object({ type: Type.Literal("external.question.answer"), requestId: Type.String({ minLength: 1, maxLength: 64 }), answers: Type.Array(object({
    choices: Type.Array(Type.Integer({ minimum: 0, maximum: QUESTION_LIMITS.options - 1 }), { uniqueItems: true, maxItems: QUESTION_LIMITS.options }),
    text: Type.Optional(Type.String({ minLength: 1, maxLength: QUESTION_LIMITS.answer })) }), { minItems: 1, maxItems: QUESTION_LIMITS.questions }) }),
  /** Protocol 152 (D156). Follows one session or not, whatever the setting for its agent says. */
  object({ type: Type.Literal("external.follow"), id, follow: Type.Boolean() }),
  /** Sends a message to a session in a terminal: it wakes an idle one, and a working one reads it after its current step. The result's `id` is the note's. */
  object({ type: Type.Literal("external.note.queue"), id, text: Type.String({ minLength: 1, maxLength: EXTERNAL_LIMITS.noteBytes }) }),
  object({ type: Type.Literal("external.note.withdraw"), noteId: id }),
  /** Continues a Claude Code background session, or any that has ended, with a new prompt (`claude --resume <id> --bg`). Never replayed. */
  object({ type: Type.Literal("external.prompt.send"), id, text: Type.String({ minLength: 1, maxLength: EXTERNAL_LIMITS.promptBytes }) }),
  /** Stops a Claude Code background session (`claude stop <id>`). */
  object({ type: Type.Literal("external.stop"), id }),
  /** D158. Starts a Claude Code background session in a project's folder (`claude --bg`). Never replayed. The result's `id` is the new external session's, once it is listed. */
  object({ type: Type.Literal("external.start"), projectId: id, text: Type.String({ minLength: 1, maxLength: EXTERNAL_LIMITS.promptBytes }) }),
]);
export type ExternalSessionCommand = Static<typeof ExternalSessionCommandSchema>;
/**
 * Takes an external session over into a new Moguri chat on the Claude Agent harness. The chat starts as a copy of the session
 * (`--resume <id> --fork-session`), so the session's own history is untouched. The result's `id` is the new chat's.
 */
export const ExternalAdoptCommandSchema = object({ type: Type.Literal("external.adopt"), id, projectId: Type.Optional(id), modelId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })) });
export type ExternalAdoptCommand = Static<typeof ExternalAdoptCommandSchema>;
export const isExternalSessionCommand = (value: unknown): value is ExternalSessionCommand => Value.Check(ExternalSessionCommandSchema, value);
export const ExternalSessionQuerySchema = Type.Union([
  object({ type: Type.Literal("external.status") }),
  object({ type: Type.Literal("external.hooks.preview"), action: Type.Union([Type.Literal("install"), Type.Literal("remove")]) }),
  object({ type: Type.Literal("external.activity"), id, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: EXTERNAL_LIMITS.activity })) }),
  object({ type: Type.Literal("external.transcript"), id, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: EXTERNAL_LIMITS.transcriptEntries })) }),
  ...ExternalChatQuerySchemas,
]);
export type ExternalSessionQuery = Static<typeof ExternalSessionQuerySchema>;
export const isExternalSessionQuery = (value: unknown): value is ExternalSessionQuery => Value.Check(ExternalSessionQuerySchema, value);

export interface ExternalHooksPreview {
  action: "install" | "remove";
  settingsPath: string; port: number;
  /** Binds consent to this exact change: the file as it is now and as it would be written. */
  digest: string;
  /** Unified diff of the settings file. It contains the hook token, so it is shown only on the computer. */
  diff: string;
  /** False when the file already is what the action would write. */
  changes: boolean;
  events: ExternalHookEvent[];
  warnings: string[];
}
export interface ExternalStatus {
  enabled: boolean;
  /** The `claude` binary the watcher runs, or null when none was found. */
  executable: string | null;
  watch: ExternalWatchReport | null;
  /** Milliseconds between two listings right now; null while the feature is off. */
  pollMs: number | null;
  listener: { state: "off" | "listening" | "port-taken" | "token-missing" | "failed"; port: number; diagnostic: string | null };
  hooks: ExternalHooksRecord | null;
  approvalWaitSeconds: number;
  /** Payloads the listener answered without recording, since the service started. */
  dropped: { own: number; unknownEvent: number; rateLimited: number; refused: number };
}
export interface ExternalTranscriptEntry { role: "user" | "assistant"; text: string; at: string | null }
export type ExternalSessionResponse =
  | { type: "external.status"; status: ExternalStatus }
  | { type: "external.hooks.preview"; preview: ExternalHooksPreview }
  | { type: "external.activity"; activity: ExternalActivity[] }
  | { type: "external.transcript"; entries: ExternalTranscriptEntry[]; truncated: boolean }
  | ExternalChatResponse;

/** One entry of `claude agents --json`, reduced to the documented fields. Unknown fields are ignored. */
export interface ListedClaudeSession {
  kind: "interactive" | "background"; cwd: string; startedAt: number | null;
  id: string | null; sessionId: string | null; name: string | null; pid: number | null;
  state: string | null; status: string | null; waitingFor: string | null;
}
const record = (value: unknown): Record<string, unknown> | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const line = (value: unknown, limit: number): string | null => typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, limit) : null;
/**
 * Reads the output of `claude agents --json`. An entry without a usable folder or kind is skipped and counted; text that is not a
 * JSON array is an error, so a changed format turns the list off instead of emptying it.
 */
export function parseClaudeAgents(output: string): { sessions: ListedClaudeSession[]; skipped: number } | { error: string } {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return { error: "Claude Code did not print a JSON list of its sessions." }; }
  if (!Array.isArray(parsed)) return { error: "Claude Code printed something other than a list of its sessions." };
  const sessions: ListedClaudeSession[] = [];
  let skipped = 0;
  for (const value of parsed) {
    const entry = record(value), cwd = entry && typeof entry.cwd === "string" && Value.Check(path, entry.cwd) ? entry.cwd : null;
    if (!entry || !cwd || entry.kind !== "interactive" && entry.kind !== "background") { skipped++; continue; }
    sessions.push({ kind: entry.kind, cwd, startedAt: typeof entry.startedAt === "number" && Number.isFinite(entry.startedAt) && entry.startedAt > 0 ? entry.startedAt : null,
      id: line(entry.id, 128), sessionId: line(entry.sessionId, 128), name: line(entry.name, 200),
      pid: typeof entry.pid === "number" && Number.isSafeInteger(entry.pid) && entry.pid > 0 ? entry.pid : null,
      state: line(entry.state, 32), status: line(entry.status, 32), waitingFor: line(entry.waitingFor, 120) });
  }
  return { sessions, skipped };
}
/** Moguri's state for a listed session. An unknown word from a newer Claude Code reads as working while its process is busy, else idle. */
export function listedSessionState(entry: Pick<ListedClaudeSession, "kind" | "state" | "status">): ExternalSessionState {
  if (entry.status === "waiting") return "waiting";
  if (entry.kind === "background") {
    switch (entry.state) {
      case "blocked": return "waiting";
      case "working": return "working";
      case "done": return "done";
      case "failed": return "failed";
      case "stopped": return "stopped";
    }
  }
  return entry.status === "busy" ? "working" : "idle";
}
/** The project whose folder holds `cwd`; the deepest one wins. */
export function externalProjectMatch(cwd: string, projects: readonly { id: string; path: string }[]): string | null {
  return projects.filter((project) => insideHostPath(cwd, project.path)).sort((a, b) => b.path.length - a.path.length)[0]?.id ?? null;
}

const STATE_LABELS: Record<ExternalSessionState, string> = { working: "Working", waiting: "Waiting for you", idle: "Idle", done: "Done", failed: "Failed", stopped: "Stopped", gone: "Ended" };
export const externalStateLabel = (state: ExternalSessionState): string => STATE_LABELS[state];
/** The session's own name, else its folder's name. */
export const externalSessionTitle = (session: Pick<ExternalSession, "name" | "cwd">): string =>
  session.name ?? session.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? session.cwd;
export const externalKindLabel = (session: Pick<ExternalSession, "background">): string => session.background ? "Claude Code background session" : "Claude Code terminal session";
export const externalStatusLine = (session: Pick<ExternalSession, "state" | "waitingFor">): string =>
  session.state === "waiting" && session.waitingFor ? `${STATE_LABELS.waiting}: ${session.waitingFor}` : STATE_LABELS[session.state];
/** Shown in every external session view: D36 budgets do not apply here. */
export const EXTERNAL_UNMETERED_NOTICE = "Moguri watches this session but does not own it: no budget, cap or Moguri approval rule applies to it.";
export const externalApprovalStatusLabel = (approval: Pick<ExternalApproval, "status" | "expiry" | "questions">): string => {
  if (approval.status !== "expired") return approval.status === "waiting" ? "Waiting for your answer" : approval.questions ? approval.status === "allowed" ? "Answered" : "Not answered: you declined" : approval.status === "allowed" ? "Allowed" : "Denied";
  switch (approval.expiry) {
    case "timeout": return "Not answered in time; the terminal prompt took over";
    case "closed": return "Answered in the terminal or cancelled";
    case "restart": return "Moguri restarted; answer in the terminal";
    default: return "External sessions were turned off";
  }
};
/**
 * The questions of one question tool call, or null when they are not in the shape Claude Code documents or too large to show whole.
 * `clean` masks what must not be stored; the option order is kept, so an answer names options by index.
 */
export function readExternalQuestions(input: unknown, clean: (text: string) => string = (text) => text): ExternalQuestion[] | null {
  const questions = record(input)?.questions, text = (value: unknown, limit: number): string | null => typeof value === "string" && value.trim() && value.length <= limit ? clean(value.trim()) : null;
  if (!Array.isArray(questions) || !questions.length || questions.length > QUESTION_LIMITS.questions) return null;
  const found: ExternalQuestion[] = [], asked = new Set<unknown>();
  for (const value of questions) {
    const entry = record(value), question = text(entry?.question, QUESTION_LIMITS.text), options = entry?.options ?? [];
    // Claude Code keys answers by the question's text, so two equal questions can't be told apart.
    if (!entry || !question || asked.has(entry.question) || !Array.isArray(options) || options.length > QUESTION_LIMITS.options) return null;
    asked.add(entry.question);
    const offered = options.map((option) => ({ label: text(record(option)?.label, QUESTION_LIMITS.label), description: text(record(option)?.description, QUESTION_LIMITS.description) }));
    if (!offered.every((option): option is ExternalQuestion["options"][number] => option.label !== null)) return null;
    found.push({ question, header: text(entry.header, 120), multiSelect: entry.multiSelect === true, options: offered });
  }
  return found;
}
/** Why these answers don't fit the questions, or null. Every client checks this before it sends; the service checks it again. */
export function externalAnswerProblem(questions: readonly ExternalQuestion[], answers: readonly ExternalQuestionAnswer[]): string | null {
  if (answers.length !== questions.length) return "Give one answer for each question.";
  for (const [index, answer] of answers.entries()) {
    const question = questions[index]!;
    if (answer.choices.some((choice) => !question.options[choice])) return "Choose one of the offered options.";
    if (answer.text !== undefined && !answer.text.trim()) return "Write your own answer, or choose an option.";
    if (!question.multiSelect && answer.choices.length + Number(answer.text !== undefined) > 1) return "This question takes one answer.";
  }
  return answers.some((answer) => answer.choices.length || answer.text !== undefined) ? null : "Answer at least one question, or decline to answer.";
}
export const waitingExternalApprovals = (snapshot: { external?: ExternalSnapshot }, externalSessionId?: string): ExternalApproval[] =>
  (snapshot.external?.approvals ?? []).filter((approval) => approval.status === "waiting" && (!externalSessionId || approval.externalSessionId === externalSessionId));

export const EXTERNAL_ACTIONS = ["respond", "note", "prompt", "stop", "adopt", "transcript"] as const;
export type ExternalActionName = (typeof EXTERNAL_ACTIONS)[number];
export interface ExternalActionAvailability { available: boolean; reason: string | null }
export interface ExternalActionContext {
  /** The setting is on. */
  enabled: boolean;
  /** Moguri's hook is in the user's Claude Code settings. */
  hooksInstalled: boolean;
  /** The listener is running. Leave it out when unknown: an installed hook then counts as listening. */
  listening?: boolean;
  /** The caller is a paired phone. */
  phone?: boolean;
}
/** The context of a snapshot, plus the listener state when the caller has asked for `external.status`. */
export const externalActionContext = (snapshot: { settings: { values: WithExternalSettings }; external?: ExternalSnapshot }, options: { status?: Pick<ExternalStatus, "listener">; phone?: boolean } = {}): ExternalActionContext =>
  ({ enabled: externalSessionsEnabled(snapshot.settings.values), hooksInstalled: snapshot.external?.hooks?.installed === true,
    ...(options.status ? { listening: options.status.listener.state === "listening" } : {}), ...(options.phone ? { phone: true } : {}) });
const ENDED: ReadonlySet<ExternalSessionState> = new Set(["done", "failed", "stopped", "gone"]);
const yes: ExternalActionAvailability = { available: true, reason: null };
const no = (reason: string): ExternalActionAvailability => ({ available: false, reason });
/** What a message does in a session's present state: starts a prompt, steers a running turn, wakes an idle session, or waits for the user (D140). */
export type ExternalMessageEffect = "continue" | "steer" | "wake" | "wait";
export function externalMessageEffect(session: Pick<ExternalSession, "background" | "state" | "source">): ExternalMessageEffect {
  if (session.background || ENDED.has(session.state)) return "continue";
  if (session.state === "working" || session.state === "waiting") return "steer";
  return session.source.wakes ? "wake" : "wait";
}
/** The same as one line next to a message box, so no client promises more than Moguri can do. */
export function externalMessageHint(session: Pick<ExternalSession, "background" | "state" | "source">): string {
  switch (externalMessageEffect(session)) {
    case "continue": return session.background ? "Continues this background session with a new prompt." : "Continues this ended session in the background.";
    case "steer": return "Claude reads this after its current step.";
    case "wake": return "Wakes this session with your message.";
    case "wait": return "Moguri can't wake this session yet. Claude reads this with the next prompt you type there. On macOS and Linux it can be woken after that reply.";
  }
}
/**
 * What can be done with one external session right now, and in plain words why not. The service refuses with the same reasons, so a
 * client that follows this never offers an action that fails.
 */
export function externalSessionActions(session: ExternalSession, context: ExternalActionContext): Record<ExternalActionName, ExternalActionAvailability> {
  const off = context.enabled ? null : no("External sessions are turned off.");
  const hook = !context.hooksInstalled ? no("This goes through Moguri's hook in Claude Code. Install it first.") :
    context.listening === false ? no("Moguri's listener is not running, so Claude Code can't reach it.") : null;
  const ended = ENDED.has(session.state) ? no("This session has ended.") : null;
  return {
    respond: off ?? hook ?? ended ?? yes,
    note: off ?? hook ?? ended ?? (session.notes.length >= EXTERNAL_LIMITS.notes ? no(`${EXTERNAL_LIMITS.notes} notes are already waiting for this session.`) : yes),
    prompt: off ?? (!session.background && !ended ? no("This session is open in a terminal, so it takes a message through Moguri's hook instead of a prompt.") :
      !session.nativeId ? no("Claude Code has not reported this session's id yet.") : yes),
    stop: off ?? (!session.background ? no("Claude Code only stops background sessions from outside. Stop this one in its terminal.") :
      !session.shortId ? no("Claude Code has not reported this session's id yet.") : ended ? no("This session is not running.") : yes),
    adopt: off ?? (context.phone ? no("Taking a session over is done on the computer.") : session.adoptedSessionId ? no("This session was already taken over into a Moguri chat.") :
      session.state === "working" || session.state === "waiting" ? no("Wait until Claude Code is idle in this session, or stop it first. Taking it over while it works would leave two copies doing the same work.") :
      !session.nativeId ? no("Claude Code has not reported this session's id yet.") :
      !session.projectId ? no("Add this session's folder to Moguri as a project first.") : yes),
    transcript: off ?? (session.transcriptPath || session.nativeId ? yes : no("Claude Code has not reported this session's id yet.")),
  };
}
