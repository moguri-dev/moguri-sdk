import { Type, type Static } from "typebox";
import type { Attention } from "./engagement.ts";
import { phonePaneCommandViolation } from "./phone-panes.ts";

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
 * Commands a paired phone may send, matching the mobile client's `src/gateway/scope.ts`. The gateway refuses every other command,
 * `approval.respond` with `remember`, `queue.edit` with `attachments`, `queue.add` with `client`, and `session.create` (protocol 131)
 * with anything beyond `projectId`.
 */
export const PHONE_COMMAND_TYPES = [
  "session.create", "draft.save", "message.send", "queue.add", "queue.send-now", "queue.edit", "queue.reorder", "queue.remove",
  "session.stop", "approval.respond", "question.answer", "question.answer_batch", "attention.acknowledge",
  "terminal.open", "terminal.close",
  ...PHONE_PANE_COMMAND_TYPES,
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
  if (command.type === "queue.edit" && command.attachments !== undefined) return "A paired phone can edit the text of a queued prompt, but cannot change its attachments.";
  // Which client queued a prompt is the gateway's provenance record, not the phone's claim.
  if (command.type === "queue.add" && command.client !== undefined) return "A paired phone can queue a prompt, but cannot name the client that sent it.";
  // Only the project is the phone's choice, so a new session always gets the Env, model, autonomy and budget set on the computer.
  if (command.type === "session.create") {
    const { type: _type, projectId, ...options } = command;
    if (projectId !== null && (typeof projectId !== "string" || !projectId) || Object.keys(options).length) {
      return "A paired phone can start a session in an existing project or a free chat, but cannot change its defaults.";
    }
  }
  // A phone terminal always opens in the session's own folder: no other root and no project script.
  if (command.type === "terminal.open" && (command.root !== undefined || command.scriptId !== undefined)) return "A paired phone can open a terminal in the session's folder, but cannot choose another folder or a script.";
  return phonePaneCommandViolation(command);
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
