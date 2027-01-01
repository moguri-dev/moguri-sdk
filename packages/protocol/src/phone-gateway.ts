import { Type, type Static } from "typebox";
import type { Attention } from "./engagement.ts";
import { phoneOverridesViolation, phoneSlashViolation } from "./phone-controls.ts";
import { phonePaneCommandViolation } from "./phone-panes.ts";
import { PHONE_EXTERNAL_COMMAND_TYPES, phoneExternalViolation } from "./external-sessions.ts";
import { PHONE_ACCOUNT_COMMAND_TYPES, phoneAccountCommandViolation } from "./harness-accounts.ts";

/**
 * Protocol 127 (D86). The phone gateway: a second loopback listener, off by default, that a paired phone reaches through
 * Tailscale Serve. It never shares the main service token. See docs/architecture/phone-gateway.md.
 */
/** Not 47821: Fire Tools listens there by default, and Moguri's Tailscale address would show it whenever Moguri is not running. */
export const PHONE_GATEWAY_DEFAULT_PORT = 47_831;
export const PHONE_PAIRING_TTL_MS = 5 * 60_000;
export const PHONE_MAX_DEVICES = 20;
export const PHONE_MAX_LOGINS = 20;
/** Unambiguous upper-case characters for typed pairing codes (no 0/O, 1/I/L). */
export const PHONE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Protocol 134 (D109): the session panes' commands, with the per-field limits of `phonePaneCommandViolation`. */
export const PHONE_PANE_COMMAND_TYPES = [
  "workflow.start", "session.organize", "session.pr.associate", "session.side", "session.from-work", "github.execute", "job.cancel",
] as const;

/**
 * Protocol 137 (D113): attachments a phone sends as content. None takes a path on the computer, a folder, a repository or another
 * session. `attachment.upload.add` and `attachment.image.add` carry base64 bytes; the service checks their type and size.
 */
export const PHONE_ATTACHMENT_COMMAND_TYPES = ["attachment.image.add", "attachment.paste.add", "attachment.upload.add", "attachment.document.cancel"] as const;
/** The largest command body the gateway reads for `PHONE_UPLOAD_COMMAND_TYPES`. Every other phone request stays within 1 MiB. */
export const PHONE_UPLOAD_BODY_BYTES = 12 * 1024 * 1024 + 64 * 1024;
export const PHONE_UPLOAD_COMMAND_TYPES: readonly string[] = ["attachment.image.add", "attachment.upload.add"];
const PHONE_ATTACHMENT_FIELDS: Record<(typeof PHONE_ATTACHMENT_COMMAND_TYPES)[number], readonly string[]> = {
  "attachment.image.add": ["sessionId", "expectedRevision", "queueItemId", "stage", "data", "name"],
  "attachment.paste.add": ["sessionId", "expectedRevision", "queueItemId", "stage", "text"],
  "attachment.upload.add": ["sessionId", "expectedRevision", "queueItemId", "stage", "data", "name", "captureId"],
  "attachment.document.cancel": ["sessionId", "captureId"],
};

/** Protocol 137 (D113): a running session's options and content attachments. */
export const PHONE_SESSION_COMMAND_TYPES = ["session.configure", ...PHONE_ATTACHMENT_COMMAND_TYPES] as const;

/**
 * Protocol 140 (D124): what the computer's own archive, delete and Continue dialogs send. `session.delete` needs `confirm: true` and
 * cannot carry `skipCleanup`, so a phone never skips the project's cleanup script.
 */
const PHONE_LIFECYCLE_FIELDS = {
  "session.archive": ["sessionId", "expectedRevision", "children", "confirmRunning"],
  "session.restore": ["sessionId"],
  "session.delete": ["sessionId", "expectedRevision", "confirm", "children", "confirmRunning"],
  "session.continue": ["sessionId"],
} as const satisfies Record<string, readonly string[]>;
export const PHONE_LIFECYCLE_COMMAND_TYPES = Object.keys(PHONE_LIFECYCLE_FIELDS) as (keyof typeof PHONE_LIFECYCLE_FIELDS)[];

/**
 * Protocol 141 (D125): dismissing an interruption, a chat's own continue-at-reset choice and starring a model. None of them changes
 * a permission, a default or what a model may do.
 */
const PHONE_CHOICE_FIELDS = {
  "session.interruption.dismiss": ["sessionId"],
  "session.limit.continue_at_reset": ["sessionId", "automatic"],
  "models.favorite.set": ["modelId", "favorite", "expectedRevision"],
} as const satisfies Record<string, readonly string[]>;
export const PHONE_CHOICE_COMMAND_TYPES = Object.keys(PHONE_CHOICE_FIELDS) as (keyof typeof PHONE_CHOICE_FIELDS)[];

/**
 * Protocol 142 (D126): review notes and the review agent. A phone adds, resolves and sends notes and starts or stops a review, each a
 * choice the user makes in that session. Editing or removing a note and building notes from a pull request stay on the computer.
 */
const PHONE_REVIEW_FIELDS = {
  "review.note.add": ["sessionId", "target", "path", "side", "line", "endLine", "body", "severity", "requirement", "anchor"],
  "review.note.resolve": ["sessionId", "noteId", "resolved"],
  "review.notes.send": ["sessionId", "noteIds", "delivery", "expectedRevision"],
  "review.run.start": ["sessionId", "target", "expectedDigest", "confirmCost", "paths"],
  "review.run.stop": ["runId"],
} as const satisfies Record<string, readonly string[]>;
/** Protocol 146 (D131): the same choices on a pull request itself. The service resolves it in the project's own repository. */
const PHONE_PULL_REQUEST_REVIEW_FIELDS: Partial<Record<keyof typeof PHONE_REVIEW_FIELDS, readonly string[]>> = {
  "review.note.resolve": ["projectId", "pullRequest", "noteId", "resolved"],
  "review.notes.send": ["projectId", "pullRequest", "sessionId", "noteIds", "delivery", "expectedRevision"],
  "review.run.start": ["projectId", "pullRequest", "expectedHeadSha", "expectedDigest", "confirmCost", "paths"],
};
export const PHONE_REVIEW_COMMAND_TYPES = Object.keys(PHONE_REVIEW_FIELDS) as (keyof typeof PHONE_REVIEW_FIELDS)[];

/**
 * Commands a paired phone may send, matching the mobile client's `src/gateway/scope.ts`. The gateway refuses every other command,
 * `approval.respond` with `remember`, `queue.add` with `client`, prompt text `phoneSlashViolation` refuses, and `session.create`
 * with anything beyond `projectId`, the `overrides` of `phoneOverridesViolation` and, for a free chat, `reference: "moguri"`
 * (protocol 137, D113). `session.configure` is further limited by `phoneControlsViolation`, which needs the session's controls.
 */
export const PHONE_COMMAND_TYPES = [
  "session.create", "draft.save", "message.send", "queue.add", "queue.send-now", "queue.edit", "queue.reorder", "queue.remove",
  "session.stop", "approval.respond", "question.answer", "question.answer_batch", "attention.acknowledge",
  "terminal.open", "terminal.close",
  // D152. Opens the one chat when the mode is on. A phone cannot turn the mode on: that is a setting, and a standing permission.
  "one_chat.open",
  ...PHONE_LIFECYCLE_COMMAND_TYPES,
  ...PHONE_CHOICE_COMMAND_TYPES,
  ...PHONE_REVIEW_COMMAND_TYPES,
  ...PHONE_SESSION_COMMAND_TYPES,
  ...PHONE_PANE_COMMAND_TYPES,
  ...PHONE_EXTERNAL_COMMAND_TYPES,
  ...PHONE_ACCOUNT_COMMAND_TYPES,
] as const;
/** Protocol 132 (D99): commands that need the gateway's `terminals` switch, which is off by default. */
export const PHONE_TERMINAL_COMMAND_TYPES: readonly string[] = ["terminal.open", "terminal.close"];
/**
 * What a phone is told when a session needs the user or reached a final state. `title` (the session name) and `body` (the start of the
 * response or question) are present only while the profile's `notifications.previewContent` setting is on (protocol 134, D109).
 */
export interface PhoneNotification {
  id: string; kind: "needs-input" | "finished" | "failed" | "stopped"; sessionId: string | null; at: string;
  title?: string; body?: string;
  /** Protocol 143 (D127): set when an external session, not a Moguri one, needs the user. `sessionId` is then null. */
  externalSessionId?: string;
}
/**
 * The notification kind of an attention entry, or null when phones are not told about it. An automation run with its own chat is
 * already reported by that chat's turns, unless it was blocked before one ran. `ciState` is the result of the CI watch of a `ci` entry.
 */
export function phoneNotificationKind(attention: Pick<Attention, "reason" | "sessionId" | "automation">, ciState?: string | null): PhoneNotification["kind"] | null {
  switch (attention.reason) {
    case "question": case "approval": case "script-review": return "needs-input";
    case "completed": return "finished";
    case "failed": return "failed";
    case "ci": return ["success", "neutral", "skipped"].includes(ciState ?? "") ? "finished" : "failed";
    case "automation": {
      const status = attention.automation?.status;
      if (status === "blocked") return "failed";
      if (attention.sessionId !== null) return null;
      return status === "completed" ? "finished" : status === "stopped" ? "stopped" : status === "failed" || status === "partial" ? "failed" : null;
    }
    default: return null;
  }
}
export type PhoneCommandType = (typeof PHONE_COMMAND_TYPES)[number];
const phoneCommands = new Set<string>(PHONE_COMMAND_TYPES);

/** Why a phone may not send this command, or null when it is in scope. */
export function phoneScopeViolation(command: { type: string; remember?: unknown } & Record<string, unknown>): string | null {
  if (!phoneCommands.has(command.type)) return `A paired phone cannot send "${command.type}". Use Moguri on your computer for that.`;
  // Remembering an approval writes a lasting permission rule, which a phone may never change.
  if (command.type === "approval.respond" && command.remember !== undefined) return "A paired phone can allow or deny one tool call, but cannot save a permission rule.";
  if (command.type === "queue.add" && command.client !== undefined) return "A paired phone can queue a prompt, but cannot name the client that sent it.";
  if (command.type === "queue.add" || command.type === "queue.edit") {
    const violation = phoneSlashViolation(command.text);
    if (violation) return violation;
  }
  if (command.type === "session.create") {
    const { type: _type, projectId, overrides, reference, ...options } = command;
    if (projectId !== null && (typeof projectId !== "string" || !projectId) || Object.keys(options).length) {
      return "A paired phone can start a session in an existing project or a free chat and choose its model, effort, Env and budget, but cannot change its other defaults.";
    }
    if (reference !== undefined && (reference !== "moguri" || projectId !== null)) return "A paired phone can start Ask Moguri only as a free chat.";
    if (overrides !== undefined) return phoneOverridesViolation(overrides);
  }
  if (command.type === "session.configure") {
    const { type: _type, sessionId: _sessionId, expectedRevision: _expectedRevision, controls: _controls, ...options } = command;
    // Remembering the selection would change the model new chats on the computer start with, so a phone's choice stays in its session.
    if (Object.keys(options).length) return "A paired phone can change a session's model, effort, Env and budget, but cannot save the choice as the default for new chats.";
  }
  const fields = (PHONE_ATTACHMENT_FIELDS as Record<string, readonly string[] | undefined>)[command.type];
  if (fields && Object.keys(command).some((key) => key !== "type" && !fields.includes(key))) {
    return "A paired phone can attach an image, a file or pasted text by its content, but never by a path on your computer.";
  }
  const lifecycle = (PHONE_LIFECYCLE_FIELDS as Record<string, readonly string[] | undefined>)[command.type];
  if (lifecycle) {
    if (Object.keys(command).some((key) => key !== "type" && !lifecycle.includes(key))) return "A paired phone can archive, restore, delete or continue a session, but cannot change how that is done.";
    if (command.type === "session.delete" && command.confirm !== true) return "A paired phone deletes a session only after you confirm it.";
  }
  const choice = (PHONE_CHOICE_FIELDS as Record<string, readonly string[] | undefined>)[command.type];
  if (choice && Object.keys(command).some((key) => key !== "type" && !choice.includes(key))) {
    return "A paired phone can dismiss an interruption, choose whether a chat continues when its limit resets and star a model, but cannot add other fields.";
  }
  const review = ("pullRequest" in command ? PHONE_PULL_REQUEST_REVIEW_FIELDS as Record<string, readonly string[] | undefined> : {})[command.type] ??
    (PHONE_REVIEW_FIELDS as Record<string, readonly string[] | undefined>)[command.type];
  if (review) {
    if (Object.keys(command).some((key) => key !== "type" && !review.includes(key))) return "A paired phone can add, resolve and send review notes and start or stop a review, but cannot add other fields.";
    if (command.type === "review.run.start" && command.confirmCost !== true) return "A paired phone starts a review only after you confirm its cost.";
  }
  if (command.type === "terminal.open" && (command.root !== undefined || command.scriptId !== undefined)) return "A paired phone can open a terminal in the session's folder, but cannot choose another folder or a script.";
  return phoneExternalViolation(command) ?? phoneAccountCommandViolation(command) ?? phonePaneCommandViolation(command);
}

const login = Type.String({ minLength: 3, maxLength: 254, pattern: "^[^\\s@]+@[^\\s@]+$" });
export const PhoneGatewaySettingsSchema = Type.Object({
  enabled: Type.Boolean(),
  port: Type.Integer({ minimum: 1024, maximum: 65_535 }),
  /** Tailscale logins (`Tailscale-User-Login`) that may pair and use phones. Empty means nobody can. */
  allowedLogins: Type.Array(login, { maxItems: PHONE_MAX_LOGINS, uniqueItems: true }),
  /** Protocol 132 (D99): paired phones may open a session's user terminal, type into it and read it. Absent means off. */
  terminals: Type.Optional(Type.Boolean()),
  /** Protocol 132 (D99): paired phones may receive notifications (live and Web Push). Absent means off. */
  notifications: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type PhoneGatewaySettings = Static<typeof PhoneGatewaySettingsSchema>;
export const defaultPhoneGatewaySettings = (): PhoneGatewaySettings => ({ enabled: false, port: PHONE_GATEWAY_DEFAULT_PORT, allowedLogins: [] });

export interface PhoneDevice {
  id: string; profileId: string; name: string; login: string; pairedAt: string;
  revokedAt: string | null; revokedBy: "computer" | "device" | null;
}
/** The durable device record. Only the SHA-256 digest of its bearer token is retained, never the token. */
export interface PhoneDeviceRecord extends PhoneDevice { tokenDigest: string }

/** What a paired phone learns about the computer's Moguri: version strings and nothing else (D113). */
export interface PhoneHostVersions {
  /** The service's SDK version, or `source` when it runs from unbuilt sources. */
  sdk: string;
  /** The installed Moguri app's version, or null when the service does not run inside one. */
  app: string | null;
}
export interface PhoneGatewayStatus {
  revision: number;
  settings: PhoneGatewaySettings;
  /** The live listener, or null when off or when it could not bind (see diagnostic). */
  listening: { host: "127.0.0.1"; port: number } | null;
  diagnostic: string | null;
  /** Devices paired with the requesting profile, newest first. */
  devices: PhoneDevice[];
  /** The requesting profile's unused pairing code expiry, never the code. */
  pairingExpiresAt: string | null;
  /** The exact command a user can run to expose the listener on their tailnet. Moguri never runs it. */
  serveCommand: string;
}

export const PhoneGatewayCommandSchema = Type.Union([
  Type.Object({
    type: Type.Literal("application.phone.configure"), expectedRevision: Type.Integer({ minimum: 0 }),
    changes: Type.Object({
      enabled: Type.Optional(Type.Boolean()),
      port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65_535 })),
      allowedLogins: Type.Optional(Type.Array(login, { maxItems: PHONE_MAX_LOGINS, uniqueItems: true })),
      terminals: Type.Optional(Type.Boolean()), notifications: Type.Optional(Type.Boolean()),
    }, { minProperties: 1, additionalProperties: false }),
  }, { additionalProperties: false }),
  /** Issues a one-time pairing code bound to the command's profile. The code is in the live reply only, never the receipt. */
  Type.Object({ type: Type.Literal("application.phone.pair") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.phone.revoke"), deviceId: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }),
]);
export type PhoneGatewayCommand = Static<typeof PhoneGatewayCommandSchema>;
export const isPhoneGatewayCommand = (command: { type: string }): command is PhoneGatewayCommand => command.type.startsWith("application.phone.");
export const PhoneGatewayQuerySchema = Type.Object({ type: Type.Literal("application.phone.status") }, { additionalProperties: false });
export type PhoneGatewayQuery = Static<typeof PhoneGatewayQuerySchema>;
export type PhoneGatewayResponse = { type: "application.phone.status"; gateway: PhoneGatewayStatus };

export interface PhoneGatewayEventPayloads {
  "application.phone_configured": { revision: number; settings: PhoneGatewaySettings };
  "application.phone_device_paired": { device: PhoneDeviceRecord };
  "application.phone_device_revoked": { deviceId: string; revokedAt: string; revokedBy: "computer" | "device" };
  /** Provenance written before a phone command runs: the actual user acted through this paired device. */
  /** Protocol 132 (D99): the gateway's Web Push identity. The private key stays in the encrypted store. */
  "application.phone_push_keys": { publicKey: string; privateKey: string };
  /** Protocol 132 (D99): a paired phone's browser push subscription, or null when it unsubscribed or the browser dropped it. */
  "application.phone_push_subscription": { deviceId: string; subscription: { endpoint: string; keys: { p256dh: string; auth: string } } | null };
  "application.phone_command_admitted": { deviceId: string; profileId: string; commandId: string; commandType: PhoneCommandType; commandDigest: string };
}
export const phoneGatewayEventTypes = ["application.phone_configured", "application.phone_device_paired", "application.phone_device_revoked", "application.phone_command_admitted",
  "application.phone_push_keys", "application.phone_push_subscription"] as const;

export const phoneServeCommand = (port: number) => `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;
