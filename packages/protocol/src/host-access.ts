import { Type, type Static } from "typebox";

/**
 * Protocol 149 (D150). Host access: a second listener, off by default, that lets Moguri on another computer work with this service.
 * A paired client gets its own revocable token, never the service token. See docs/architecture/host-access.md.
 */
export const HOST_ACCESS_DEFAULT_PORT = 47_841;
export const HOST_PAIRING_TTL_MS = 5 * 60_000;
export const HOST_MAX_CLIENTS = 20;
/** How many other computers one Moguri can be paired with. */
export const HOST_MAX_HOSTS = 20;

/** Everything a paired client may use, by the first part of the type. A new group stays refused until it is added here. */
const CLIENT_GROUPS = new Set(["activity", "analytics", "approval", "artifact", "artifacts", "attachment", "attention", "automation", "board", "browser", "budget", "cache", "candidate",
  "capability", "chat", "checkpoint", "checkpoints", "compaction", "compound", "configuration", "containment", "coordination", "dashboard", "decisions", "dependency_roundup", "draft", "external",
  "git", "github", "harness", "hook", "idea", "integrations", "issue", "issues", "job", "kanban", "knowledge", "linear", "marketplace", "mcp", "one_chat", "memory", "message", "metachat", "model", "models", "moguri",
  "my_work", "notification", "permissions", "persona", "plan", "plugin", "policy", "pr_automation", "pricing", "profile", "project", "projects", "prompt", "proposal", "provider", "question", "queue", "remote",
  "repository", "result", "retention", "review", "rewind", "role", "routing", "runtime", "sandbox", "script", "session", "sessions", "settings", "skill", "skills", "slash", "stainless", "subagent",
  "suggestions", "telemetry", "terminal", "tooling", "voice", "watch", "winddown", "workflow", "workspace"]);
/** Credentials, sign-ins, trust and the host itself stay with the person at the host. */
const HOST_ONLY = [
  /^application\./, /^profile\.(?!list$)/, /^policy\.set$/, /^provider\.(login|logout|cancel)$/, /^retention\.run$/,
  /(^|\.)(tokens?|model-token|keys?|credentials?|oauth)\./, /^models\.hosted\./, /^harness\.(account\.(add|remove)|update)$/, /^external\.hooks\.(install|remove)$/,
  /^telemetry\.export\.configure$/, /^skill\.(trust|publisher\.save|revoke)/, /^sandbox\.setup\.(apply|cancel|check|prepare)$/, /^mcp\.remote\.(grant|revoke)$/,
  // These use the microphone, the screen or a browser of the computer they run on.
  /^voice\.(?!status$|models\.discover$)/, /^browser\.host\./, /^stainless\.(?!status$)/,
];
/** Reads a client needs to draw its window that say nothing about access, storage or updates. */
const HOST_READS = new Set(["application.status", "application.virtual_disk.status", "mcp.oauth.status"]);

/** Why a paired client may not send this command or query, or null when it may. Checked before the body's schema. */
export function hostScopeViolation(value: { type: string }): string | null {
  if (HOST_READS.has(value.type)) return null;
  if (HOST_ONLY.some((pattern) => pattern.test(value.type))) return "This can only be done on the host itself: a paired computer cannot change its credentials, sign-ins, trust, profiles, updates or access.";
  return CLIENT_GROUPS.has(value.type.split(".")[0]!) ? null : "A paired computer cannot use this. Open Moguri on the host.";
}

const id = Type.String({ minLength: 1, maxLength: 64 }), name = Type.String({ minLength: 1, maxLength: 64, pattern: "\\S" });
export const HostAccessSettingsSchema = Type.Object({ enabled: Type.Boolean(), port: Type.Integer({ minimum: 1024, maximum: 65_535 }) }, { additionalProperties: false });
export type HostAccessSettings = Static<typeof HostAccessSettingsSchema>;
export const defaultHostAccessSettings = (): HostAccessSettings => ({ enabled: false, port: HOST_ACCESS_DEFAULT_PORT });

/** A computer that may work with this host. */
export interface HostClient {
  id: string; profileId: string; name: string;
  /** The Tailscale login it paired with, or null through an SSH tunnel. A client paired with a login keeps needing it. */
  login: string | null;
  pairedAt: string; revokedAt: string | null; revokedBy: "host" | "client" | null;
}
/** Only the SHA-256 digest of the token is kept. */
export interface HostClientRecord extends HostClient { tokenDigest: string }
export interface HostAccessStatus {
  revision: number;
  settings: HostAccessSettings;
  listening: { host: string; port: number } | null;
  diagnostic: string | null;
  clients: (HostClient & { connected: boolean })[];
  pairingExpiresAt: string | null;
  /** The command that puts the listener on the user's tailnet. Moguri never runs it. */
  serveCommand: string;
}

/** Another computer this Moguri is paired with. Its token stays in this computer's keychain. */
export interface PairedHost { id: string; name: string; address: string; profileId: string; clientId: string; pairedAt: string }
export type HostState = "unknown" | "online" | "unreachable" | "revoked" | "update_needed";
export interface HostStatus extends PairedHost {
  state: HostState;
  /** What is wrong and what to do about it, or null. */
  reason: string | null;
  checkedAt: string | null;
}

export const HostAccessCommandSchema = Type.Union([
  Type.Object({ type: Type.Literal("application.host_access.configure"), expectedRevision: Type.Integer({ minimum: 0 }),
    changes: Type.Object({ enabled: Type.Optional(Type.Boolean()), port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65_535 })) }, { minProperties: 1, additionalProperties: false }) }, { additionalProperties: false }),
  /** A one-time code for the command's profile. Only the live reply has it, never the receipt. */
  Type.Object({ type: Type.Literal("application.host_access.pair") }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.host_access.revoke"), clientId: id }, { additionalProperties: false }),
]);
export type HostAccessCommand = Static<typeof HostAccessCommandSchema>;
export const isHostAccessCommand = (command: { type: string }): command is HostAccessCommand => command.type.startsWith("application.host_access.");
export const PairedHostCommandSchema = Type.Union([
  Type.Object({ type: Type.Literal("application.hosts.pair"), address: Type.String({ minLength: 8, maxLength: 512 }), code: Type.String({ minLength: 8, maxLength: 16 }),
    name: Type.Optional(name), clientName: name }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("application.hosts.rename"), hostId: id, name }, { additionalProperties: false }),
  /** Also asks the host to revoke this computer. The host is forgotten here even when it cannot be reached. */
  Type.Object({ type: Type.Literal("application.hosts.remove"), hostId: id }, { additionalProperties: false }),
]);
export type PairedHostCommand = Static<typeof PairedHostCommandSchema>;
export const isPairedHostCommand = (command: { type: string }): command is PairedHostCommand => command.type.startsWith("application.hosts.");
export const HostAccessQuerySchema = Type.Object({ type: Type.Literal("application.host_access.status") }, { additionalProperties: false });
/** `check` contacts every host; without it the last known state is returned. */
export const PairedHostsQuerySchema = Type.Object({ type: Type.Literal("application.hosts.status"), check: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
export type HostAccessQuery = Static<typeof HostAccessQuerySchema> | Static<typeof PairedHostsQuerySchema>;
export type HostAccessResponse = { type: "application.host_access.status"; access: HostAccessStatus } | { type: "application.hosts.status"; hosts: HostStatus[] };

export interface HostAccessEventPayloads {
  "application.host_access_configured": { revision: number; settings: HostAccessSettings };
  "application.host_client_paired": { client: HostClientRecord };
  "application.host_client_revoked": { clientId: string; revokedAt: string; revokedBy: "host" | "client" };
  /** Written before a paired client's command runs. */
  "application.host_command_admitted": { clientId: string; profileId: string; commandId: string; commandType: string; commandDigest: string };
  "application.host_saved": { host: PairedHost };
  "application.host_removed": { hostId: string };
}
export const hostAccessEventTypes = ["application.host_access_configured", "application.host_client_paired", "application.host_client_revoked", "application.host_command_admitted",
  "application.host_saved", "application.host_removed"] as const;

/** Its own HTTPS port, so it can share the computer with the phone gateway on 443 and other apps. */
export const hostServeCommand = (port: number) => `tailscale serve --bg --https=8446 http://127.0.0.1:${port}`;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The origin of a host address, or null when it is not one Moguri may send a token to: only HTTPS, or plain HTTP to this computer (an SSH tunnel). */
export function hostOrigin(address: string): string | null {
  const text = address.trim();
  let url: URL;
  try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  return url.protocol === "https:" || url.protocol === "http:" && LOOPBACK.has(url.hostname) ? url.origin : null;
}
