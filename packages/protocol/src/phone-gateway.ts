import { Type, type Static } from "typebox";

/**
 * Protocol 127 (D86). The phone gateway: a second loopback listener, off by default, that a paired phone reaches through
 * Tailscale Serve. It never shares the main service token. See docs/architecture/phone-gateway.md.
 */
export const PHONE_GATEWAY_DEFAULT_PORT = 47_821;
export const PHONE_PAIRING_TTL_MS = 5 * 60_000;
export const PHONE_MAX_DEVICES = 20;
export const PHONE_MAX_LOGINS = 20;
/** Unambiguous upper-case characters for typed pairing codes (no 0/O, 1/I/L). */
export const PHONE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * Commands a paired phone may send. The gateway refuses every other command, `approval.respond` with `remember`, and
 * `session.create` (protocol 131) with anything beyond a project, title and workspace mode.
 */
export const PHONE_COMMAND_TYPES = [
  "draft.save", "message.send", "queue.send-now", "session.stop", "approval.respond",
  "question.answer", "question.answer_batch", "attention.acknowledge", "session.create",
] as const;
export type PhoneCommandType = (typeof PHONE_COMMAND_TYPES)[number];
const phoneCommands = new Set<string>(PHONE_COMMAND_TYPES);
/** What a phone may set on a new chat. Its controls come from the computer's saved defaults. */
const phoneSessionFields = new Set(["type", "projectId", "title", "workspaceMode"]);

/** Why a phone may not send this command, or null when it is in scope. */
export function phoneScopeViolation(command: { type: string; remember?: unknown } & Record<string, unknown>): string | null {
  if (!phoneCommands.has(command.type)) return `A paired phone cannot send "${command.type}". Use Moguri on your computer for that.`;
  // Remembering an approval writes a lasting permission rule, which a phone may never change.
  if (command.type === "approval.respond" && command.remember !== undefined) return "A paired phone can allow or deny one tool call, but cannot save a permission rule.";
  // Overrides would let a phone pick the Env, autonomy, model or budget; groups and folders need review on the computer.
  if (command.type === "session.create" && Object.keys(command).some((key) => !phoneSessionFields.has(key))) {
    return "A paired phone can start a chat in a project with your saved defaults. Choose its Env, autonomy, model, budget or group on your computer.";
  }
  return null;
}

const login = Type.String({ minLength: 3, maxLength: 254, pattern: "^[^\\s@]+@[^\\s@]+$" });
export const PhoneGatewaySettingsSchema = Type.Object({
  enabled: Type.Boolean(),
  port: Type.Integer({ minimum: 1024, maximum: 65_535 }),
  /** Tailscale logins (`Tailscale-User-Login`) that may pair and use phones. Empty means nobody can. */
  allowedLogins: Type.Array(login, { maxItems: PHONE_MAX_LOGINS, uniqueItems: true }),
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
  "application.phone_command_admitted": { deviceId: string; profileId: string; commandId: string; commandType: PhoneCommandType; commandDigest: string };
}
export const phoneGatewayEventTypes = ["application.phone_configured", "application.phone_device_paired", "application.phone_device_revoked", "application.phone_command_admitted"] as const;

export const phoneServeCommand = (port: number) => `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;
