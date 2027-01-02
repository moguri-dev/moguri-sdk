import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, sep } from "node:path";
import semver from "semver";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { WebSocket, WebSocketServer } from "ws";
import {
  CommandSchema, defaultPhoneGatewaySettings, GithubProjectResponseSchema, GLOBAL_PROFILE_ID, MoguriError, parse, PHONE_CODE_ALPHABET, PHONE_MAX_DEVICES, PHONE_PAIRING_TTL_MS,
  isRecord, isRepositoryCreationCall, SDK_BUILD, phoneControlsViolation, phoneSlashViolation, PHONE_UPLOAD_BODY_BYTES, PHONE_UPLOAD_COMMAND_TYPES, phoneScopeViolation, phoneServeCommand, PROTOCOL_VERSION, PHONE_TERMINAL_COMMAND_TYPES, PHONE_TERMINAL_QUERY_TYPES, phoneGithubOperation, phoneGithubTarget, phoneQueryViolation, QueryCancellationSchema, QuerySchema, TerminalInputSchema,
  type ControlDefaults, type PhoneNotification, type PlatformQuery, type GithubScope, type TerminalInput, type CommandEnvelope, type CommandResult, type EventInput, type PhoneCommandType,
  type PhoneDevice, type PhoneDeviceRecord, type PhoneGatewayCommand, type PhoneGatewaySettings, type PhoneGatewayStatus, type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { missedNotices, phoneNotices } from "./phone-notifications.ts";
import { digest, type EventStore } from "./store.ts";
import { generateVapidKeys, pushEndpoint, sendPush, type PushSubscription, type VapidKeys } from "./web-push.ts";

/** What the gateway needs from the service. It reaches the same command, receipt, snapshot and event paths as the main listener. */
export interface PhoneGatewayHost {
  profileReady(profileId: string): boolean;
  snapshot(profileId: string): Promise<Snapshot>;
  events(profileId: string, after: number): Promise<StoredEvent[]>;
  execute(envelope: CommandEnvelope): Promise<CommandResult>;
  receipt(envelope: CommandEnvelope): Promise<{ status: "committed"; result: CommandResult } | { status: "pending" | "unknown" }>;
  /** D113: refuses the controls a phone chose for a new session when the Env policy, budget rules or offered models exclude them. */
  startup?(profileId: string, projectId: string | null, overrides: ControlDefaults): Promise<void>;
  /** D99, D109: a read on behalf of a paired phone; the gateway admits only what `phoneQueryViolation` allows. */
  query?(profileId: string, query: PlatformQuery, signal?: AbortSignal): Promise<unknown>;
  /** D99: keystrokes or a resize for a terminal of the phone's profile. */
  terminalInput?(profileId: string, input: TerminalInput): Promise<void>;
}
export interface PhoneGatewayOptions {
  /** Overrides the configured port, for example 0 in tests. */
  port?: number;
  /** The built mobile client served at `/`. Without it, `/` explains how to install one. */
  staticDir?: string;
  /** The installed app's version, shown to paired phones. Anything but a SemVer version is withheld. */
  appVersion?: string;
  /** Sends Web Push requests; tests supply generated responses. */
  fetch?: typeof fetch;
}
const PushSubscriptionSchema = Type.Object({ endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
  keys: Type.Object({ p256dh: Type.String({ minLength: 80, maxLength: 100, pattern: "^[A-Za-z0-9_-]+$" }), auth: Type.String({ minLength: 20, maxLength: 30, pattern: "^[A-Za-z0-9_-]+$" }) }, { additionalProperties: false }),
}, { additionalProperties: false });
const SubscribeSchema = Type.Object({ subscription: PushSubscriptionSchema }, { additionalProperties: false });
type Finish = (events: EventInput[], result?: CommandResult) => CommandResult;

const bodyLimit = (limit: number) => new MoguriError("body_limit", `Request body exceeds ${Math.round(limit / (1024 * 1024))} MiB.`, 413);
const MAX_BODY = 1024 * 1024, MAX_SOCKETS_PER_DEVICE = 4, MAX_PAIRING_FAILURES = 10, REPOSITORY_TTL_MS = 5 * 60_000, MAX_READS = 64;
/** Events that can add or withdraw a notification; every other event skips the snapshot read. */
const NOTICE_EVENTS = new Set<string>(["attention.raised", "attention.cleared", "attention.acknowledged", "attention.deleted", "attention.snoozed", "turn.started", "turn.finished",
  "external.approval_requested", "external.approval_answered", "external.approval_expired", "external.session_observed", "external.session_followed"]);
const PairSchema = Type.Object({
  code: Type.String({ minLength: 8, maxLength: 16 }), deviceName: Type.String({ minLength: 1, maxLength: 64 }), protocolVersion: Type.Integer(),
}, { additionalProperties: false });
const AuthenticateSchema = Type.Object({
  type: Type.Literal("authenticate"), protocolVersion: Type.Literal(PROTOCOL_VERSION), token: Type.String({ minLength: 1, maxLength: 256 }),
  after: Type.Integer({ minimum: 0 }), profileId: Type.String({ minLength: 1, maxLength: 128 }),
}, { additionalProperties: false });
const contentTypes: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".webmanifest": "application/manifest+json", ".json": "application/json", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8" };
const placeholder = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Moguri</title>
<body style="font-family:system-ui;margin:2rem;max-width:36rem"><h1>Moguri phone gateway</h1>
<p>The gateway is on, but this Moguri install has no mobile client to serve. Install a Moguri build that bundles it, or set <code>MOGURI_PHONE_CLIENT_DIR</code> to a built client.</p></body>`;

const normalizeCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, "");
const login = (request: IncomingMessage) => { const value = request.headers["tailscale-user-login"]; return typeof value === "string" ? value : null; };
const bearer = (request: IncomingMessage) => /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
export const queryCancelled = () => new MoguriError("query_cancelled", "The client cancelled this query. No result was published.", 409);
const publicDevice = ({ tokenDigest: _digest, ...device }: PhoneDeviceRecord): PhoneDevice => device;

export class PhoneGateway {
  private revision = 0;
  private settings: PhoneGatewaySettings = defaultPhoneGatewaySettings();
  private readonly devices = new Map<string, PhoneDeviceRecord>();
  private readonly byDigest = new Map<string, string>();
  private readonly pairings = new Map<string, { code: string; expiresAt: number }>();
  private pairingFailures = 0;
  private server: Server | null = null;
  private sockets = new Map<WebSocket, PhoneDeviceRecord>();
  /** Sockets that asked only for notifications (the native apps' background connection), with the last event each one has covered. */
  private notificationSockets = new Map<WebSocket, { device: PhoneDeviceRecord; seq: number }>();
  private vapid: VapidKeys | null = null;
  private readonly subscriptions = new Map<string, PushSubscription>();
  /** Notices are built one batch at a time, so a reconnecting phone's replay and the live stream neither overlap nor leave a gap. */
  private notices: Promise<void> = Promise.resolve();
  /** The phone that stopped a session does not need to be told that it stopped. */
  private readonly stoppedBy = new Map<string, string>();
  private readonly repositories = new Map<string, { repository: string; remote: string; expiresAt: number }>();
  /** Reads in progress by device and request ID, so that a phone that moved on does not keep its computer reading. */
  private readonly reads = new Map<string, AbortController>();
  private websockets: WebSocketServer | null = null;
  private listening: { host: "127.0.0.1"; port: number } | null = null;
  private diagnostic: string | null = null;
  private transition: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly global: EventStore, private readonly host: PhoneGatewayHost, private readonly changed: () => void, private readonly options: PhoneGatewayOptions = {}) {
    for (const event of global.events()) {
      if (event.event_type === "application.phone_configured") { this.revision = event.payload.revision; this.settings = { ...event.payload.settings }; }
      else if (event.event_type === "application.phone_device_paired") { this.devices.set(event.payload.device.id, { ...event.payload.device }); this.byDigest.set(event.payload.device.tokenDigest, event.payload.device.id); }
      else if (event.event_type === "application.phone_device_revoked") {
        const device = this.devices.get(event.payload.deviceId);
        if (device) Object.assign(device, { revokedAt: event.payload.revokedAt, revokedBy: event.payload.revokedBy });
        this.subscriptions.delete(event.payload.deviceId);
      }
      else if (event.event_type === "application.phone_push_keys") this.vapid = { ...event.payload };
      else if (event.event_type === "application.phone_push_subscription") {
        if (event.payload.subscription) this.subscriptions.set(event.payload.deviceId, event.payload.subscription); else this.subscriptions.delete(event.payload.deviceId);
      }
    }
  }

  /** Starts the listener when the retained settings have it on. A bind failure is reported in status, never fatal to the service. */
  start(): Promise<void> { return this.reconcile(); }

  /** Phones of this profile with an open connection. */
  connected(profileId: string): number { return [...this.sockets.values()].filter((device) => device.profileId === profileId).length; }

  status(profileId: string): PhoneGatewayStatus {
    const pairing = this.livePairing(profileId), port = this.listening?.port ?? this.options.port ?? this.settings.port;
    return {
      revision: this.revision, settings: structuredClone(this.settings), listening: this.listening ? { ...this.listening } : null, diagnostic: this.diagnostic,
      devices: [...this.devices.values()].filter((device) => device.profileId === profileId).map(publicDevice).sort((a, b) => b.pairedAt.localeCompare(a.pairedAt)),
      pairingExpiresAt: pairing ? new Date(pairing.expiresAt).toISOString() : null, serveCommand: phoneServeCommand(port),
    };
  }

  async dispatch(envelope: CommandEnvelope, command: PhoneGatewayCommand, finish: Finish): Promise<CommandResult> {
    if (this.closed) throw new MoguriError("shutting_down", "The phone gateway is closing. Nothing was changed.", 503);
    switch (command.type) {
      case "application.phone.configure": {
        if (command.expectedRevision !== this.revision) throw new MoguriError("phone_gateway_changed", "Phone gateway settings changed. Reload them before saving.", 409);
        const settings = { ...this.settings, ...command.changes }, revision = this.revision + 1;
        if (settings.enabled && !settings.allowedLogins.length) throw new MoguriError("phone_allowlist_empty", "Add at least one Tailscale login before turning the phone gateway on.");
        finish([{ event_type: "application.phone_configured", profile_id: GLOBAL_PROFILE_ID, payload: { revision, settings } }], { revision });
        this.revision = revision; this.settings = settings;
        if (!settings.enabled) this.pairings.clear();
        for (const [socket, device] of this.sockets) if (!settings.enabled || !settings.allowedLogins.includes(device.login)) socket.close(1008, "Phone gateway access changed.");
        for (const [socket, { device }] of this.notificationSockets) if (!settings.enabled || !settings.notifications || !settings.allowedLogins.includes(device.login)) socket.close(1008, "Phone gateway access changed.");
        await this.reconcile();
        this.changed();
        return { revision };
      }
      case "application.phone.pair": {
        if (!this.settings.enabled) throw new MoguriError("phone_gateway_off", "Turn the phone gateway on before pairing a phone.", 409);
        if (this.activeDevices(envelope.profileId).length >= PHONE_MAX_DEVICES) throw new MoguriError("phone_device_limit", `This profile already has ${PHONE_MAX_DEVICES} paired phones. Revoke one first.`, 409);
        const code = Array.from({ length: 8 }, () => PHONE_CODE_ALPHABET[randomInt(PHONE_CODE_ALPHABET.length)]).join("");
        const expiresAt = Date.now() + PHONE_PAIRING_TTL_MS, expiry = new Date(expiresAt).toISOString();
        // The receipt keeps only the expiry: a one-time code is never written to durable state.
        finish([], { phonePairing: { code: null, expiresAt: expiry } });
        this.pairings.set(envelope.profileId, { code, expiresAt }); this.pairingFailures = 0;
        this.changed();
        return { phonePairing: { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: expiry } };
      }
      case "application.phone.revoke": {
        const device = this.devices.get(command.deviceId);
        if (!device || device.profileId !== envelope.profileId) throw new MoguriError("phone_device_missing", "That phone is not paired with this profile.", 404);
        if (device.revokedAt) return finish([]);
        this.revoke(device, "computer", finish);
        return {};
      }
    }
  }

  private pushKeys(): VapidKeys {
    if (!this.vapid) {
      this.vapid = generateVapidKeys();
      this.global.commit([{ event_type: "application.phone_push_keys", profile_id: GLOBAL_PROFILE_ID, payload: { ...this.vapid } }]);
    }
    return this.vapid;
  }
  private subscribe(device: PhoneDeviceRecord, subscription: PushSubscription | null): void {
    if (subscription) pushEndpoint(subscription.endpoint);
    if (!subscription && !this.subscriptions.has(device.id)) return;
    this.global.commit([{ event_type: "application.phone_push_subscription", profile_id: GLOBAL_PROFILE_ID, payload: { deviceId: device.id, subscription } }]);
    if (subscription) this.subscriptions.set(device.id, subscription); else this.subscriptions.delete(device.id);
  }
  /** Whether a notification would reach a phone of this profile now. */
  notifies(profileId: string): boolean {
    return this.settings.enabled && this.settings.notifications === true && ([...this.notificationSockets.values()].some(({ device }) => device.profileId === profileId) ||
      this.activeDevices(profileId).some((device) => this.subscriptions.has(device.id)));
  }
  /** D99, D109: tells the profile's phones that a session needs input or reached a final state, only when the user turned it on. */
  private notify(profileId: string, events: StoredEvent[]): void {
    const relevant = events.filter((event) => event.profile_id === profileId && NOTICE_EVENTS.has(event.event_type) && (event.event_type !== "external.session_observed" || event.payload.from !== undefined));
    if (!relevant.length || !this.notifies(profileId)) return;
    this.notices = this.notices.then(async () => {
      if (this.closed) return;
      for (const event of relevant) if (event.event_type === "turn.started" && event.session_id) this.stoppedBy.delete(event.session_id);
      const snapshot = await this.host.snapshot(profileId);
      for (const { seq, notification, dismiss } of phoneNotices(snapshot, relevant)) {
        const stopper = notification?.kind === "stopped" && notification.sessionId ? this.stoppedBy.get(notification.sessionId) : undefined;
        if (notification?.sessionId) this.stoppedBy.delete(notification.sessionId);
        for (const [socket, live] of this.notificationSockets) {
          if (live.device.profileId !== profileId || live.seq >= seq) continue;
          if (notification && live.device.id !== stopper) this.send(socket, { type: "notification", seq, notification });
          if (dismiss) this.send(socket, { type: "dismiss", seq, ids: dismiss });
        }
        if (notification) this.push(profileId, notification, stopper);
      }
      const last = relevant.at(-1)!.seq;
      for (const live of this.notificationSockets.values()) if (live.device.profileId === profileId) live.seq = Math.max(live.seq, last);
    }).catch((error: unknown) => console.error("Phone notifications could not be prepared:", error instanceof Error ? error.message : "unknown error"));
  }
  private push(profileId: string, notification: PhoneNotification, except?: string): void {
    for (const device of this.activeDevices(profileId)) {
      const subscription = this.subscriptions.get(device.id);
      if (!subscription || device.id === except || !this.settings.allowedLogins.includes(device.login)) continue;
      void sendPush(subscription, notification, this.pushKeys(), { subject: "https://github.com/moguri-dev/moguri", fetch: this.options.fetch }).then((outcome) => {
        if (outcome === "gone" && !this.closed && this.global.db.isOpen) this.subscribe(device, null);
        else if (outcome === "failed") console.error("A phone push notification was not accepted by its push service.");
      }, (error: unknown) => console.error("A phone push notification could not be sent:", error instanceof Error ? error.message : "unknown error"));
    }
  }
  /** Catches a native app up from its last covered event, then keeps the socket on the live stream. `after` 0 starts with nothing to catch up. */
  private listen(socket: WebSocket, device: PhoneDeviceRecord, after: number): Promise<void> {
    const listening = this.notices.then(async () => {
      const snapshot = await this.host.snapshot(device.profileId);
      // A cursor beyond this store's history belongs to other saved data, so it starts over.
      const missed = after > 0 && after < snapshot.seq ? missedNotices(snapshot, (await this.host.events(device.profileId, after)).filter((event) => event.seq <= snapshot.seq)) : [];
      if (socket.readyState !== WebSocket.OPEN || device.revokedAt) { socket.close(1008, "This phone was unpaired."); return; }
      for (const { seq, notification, dismiss } of missed) this.send(socket, notification ? { type: "notification", seq, notification } : { type: "dismiss", seq, ids: dismiss });
      this.notificationSockets.set(socket, { device, seq: snapshot.seq });
      this.send(socket, { type: "ready", seq: snapshot.seq });
    });
    this.notices = listening.catch(() => undefined);
    return listening;
  }

  /** Fans service changes out to the phone sockets of the same profile, like the main event stream. */
  publish(profileId: string, events: StoredEvent[]): void {
    if (profileId !== GLOBAL_PROFILE_ID && events.length) this.notify(profileId, events);
    for (const [socket, device] of this.sockets) {
      if (profileId === GLOBAL_PROFILE_ID) { this.send(socket, { type: "invalidate" }); continue; }
      if (profileId !== device.profileId) continue;
      if (events.length) { for (const event of events) if (event.profile_id === device.profileId) this.send(socket, { type: "event", event }); }
      else this.send(socket, { type: "invalidate" });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pairings.clear();
    await this.stopListener();
    // Its own store view must close too, or the encrypted database keeps an uncheckpointed WAL.
    if (this.global.db.isOpen) this.global.close();
  }

  private activeDevices(profileId: string) { return [...this.devices.values()].filter((device) => device.profileId === profileId && !device.revokedAt); }

  private livePairing(profileId: string) {
    const pairing = this.pairings.get(profileId);
    if (pairing && pairing.expiresAt <= Date.now()) { this.pairings.delete(profileId); return null; }
    return pairing ?? null;
  }

  private revoke(device: PhoneDeviceRecord, revokedBy: "computer" | "device", finish?: Finish): void {
    const revokedAt = new Date().toISOString(), event: EventInput = { event_type: "application.phone_device_revoked", profile_id: GLOBAL_PROFILE_ID, payload: { deviceId: device.id, revokedAt, revokedBy } };
    if (finish) finish([event]); else this.global.commit([event]);
    Object.assign(device, { revokedAt, revokedBy });
    for (const [socket, owner] of this.sockets) if (owner.id === device.id) socket.close(1008, "This phone was unpaired.");
    for (const [socket, live] of this.notificationSockets) if (live.device.id === device.id) socket.close(1008, "This phone was unpaired.");
    this.subscriptions.delete(device.id);
    this.changed();
  }

  private reconcile(): Promise<void> {
    this.transition = this.transition.catch(() => undefined).then(async () => {
      const port = this.options.port ?? this.settings.port;
      if (this.closed || !this.settings.enabled) { await this.stopListener(); this.diagnostic = null; return; }
      if (this.server && (this.options.port !== undefined || this.listening?.port === port)) return;
      await this.stopListener();
      await this.startListener(port);
    });
    return this.transition;
  }

  private async startListener(port: number): Promise<void> {
    const server = createServer((request, response) => void this.handle(request, response));
    const websockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    server.on("upgrade", (request, socket, head) => {
      const notifications = request.url === "/phone/v1/notifications";
      if (request.url !== "/phone/v1/events" && !notifications || notifications && !this.settings.notifications || !this.sameOrigin(request) || !this.allowedLogin(login(request))) { socket.destroy(); return; }
      websockets.handleUpgrade(request, socket, head, (ws) => this.accept(ws, login(request)!, notifications));
    });
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
    } catch (error) {
      websockets.close();
      this.diagnostic = `The phone gateway could not listen on 127.0.0.1:${port} (${error instanceof Error && "code" in error ? String(error.code) : "bind failed"}). Choose another port.`;
      console.error(this.diagnostic);
      return;
    }
    const address = server.address();
    this.server = server; this.websockets = websockets; this.diagnostic = null;
    this.listening = { host: "127.0.0.1", port: typeof address === "object" && address ? address.port : port };
  }

  private async stopListener(): Promise<void> {
    const server = this.server, websockets = this.websockets;
    this.server = null; this.websockets = null; this.listening = null;
    for (const socket of [...this.sockets.keys(), ...this.notificationSockets.keys()]) socket.terminate();
    this.sockets.clear(); this.notificationSockets.clear();
    if (websockets) await new Promise<void>((resolve) => websockets.close(() => resolve()));
    if (server?.listening) await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); });
  }

  private sameOrigin(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    return origin === undefined || origin === `https://${request.headers.host}` || origin === `http://${request.headers.host}`;
  }

  private allowedLogin(value: string | null): value is string { return value !== null && this.settings.enabled && this.settings.allowedLogins.includes(value); }

  /** Identity headers alone are forgeable on loopback, so every request also needs a live device token bound to the same login. */
  private device(token: string | null, requestLogin: string, profileId: unknown): PhoneDeviceRecord {
    const id = token ? this.byDigest.get(digest(token)) : undefined, device = id ? this.devices.get(id) : undefined;
    if (!device) throw new MoguriError("device_unknown", "This phone is not paired with Moguri. Pair it again from Settings → Integrations → Phone.", 401);
    if (device.revokedAt) throw new MoguriError("device_revoked", "This phone was unpaired in Moguri. Pair it again to reconnect.", 401);
    if (device.login !== requestLogin) throw new MoguriError("device_identity", "This phone was paired by a different Tailscale user.", 403);
    if (profileId !== device.profileId) throw new MoguriError("device_profile", "This phone is paired with a different Moguri profile.", 403);
    if (!this.host.profileReady(device.profileId)) throw new MoguriError("profile_missing", "The profile this phone is paired with is not available.", 404);
    return device;
  }

  private async body(request: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
    if (!request.headers["content-type"]?.startsWith("application/json")) throw new MoguriError("content_type", "Requests require application/json.", 415);
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += data.length;
      if (bytes > limit) throw bodyLimit(limit);
      chunks.push(data);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new MoguriError("invalid_json", "Request body is not valid JSON."); }
    // Only an image or file a phone attaches may be larger than every other request (D113).
    const command = isRecord(body) && isRecord(body.command) ? body.command.type : undefined;
    if (bytes > MAX_BODY && !(typeof command === "string" && PHONE_UPLOAD_COMMAND_TYPES.includes(command))) throw bodyLimit(MAX_BODY);
    return body;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    const path = new URL(request.url ?? "/", "http://phone.invalid").pathname;
    const json = (status: number, value: unknown) => {
      if (response.headersSent) return;
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
    };
    try {
      if (!this.sameOrigin(request)) throw new MoguriError("origin_denied", "Cross-site requests are refused.", 403);
      if (!path.startsWith("/phone/")) { await this.serveStatic(path, request, response); return; }
      const requestLogin = login(request);
      if (!this.allowedLogin(requestLogin)) throw new MoguriError("identity_not_allowed", "This Tailscale user may not use Moguri's phone gateway. Add the login in Settings → Integrations → Phone.", 403);
      if (path === "/phone/v1/pair" && request.method === "POST") { json(200, this.pair(parse(PairSchema, await this.body(request)), requestLogin)); return; }
      const device = this.device(bearer(request), requestLogin, request.headers["x-moguri-profile"]);
      if (path === "/phone/v1/snapshot" && request.method === "GET") { json(200, await this.snapshot(device)); return; }
      if (path === "/phone/v1/device/revoke" && request.method === "POST") { this.revoke(device, "device"); json(200, { revoked: true }); return; }
      if (path.startsWith("/phone/v1/push/")) {
        if (!this.settings.notifications) throw new MoguriError("phone_notifications_off", "Phone notifications are off. Turn them on in Settings → Integrations → Phone.", 403);
        if (path === "/phone/v1/push/key" && request.method === "GET") { json(200, { publicKey: this.pushKeys().publicKey, subscribed: this.subscriptions.has(device.id) }); return; }
        if (path === "/phone/v1/push/subscribe" && request.method === "POST") {
          const { subscription } = parse(SubscribeSchema, await this.body(request));
          try { this.subscribe(device, subscription); } catch (error) { throw new MoguriError("push_subscription", error instanceof Error ? error.message : "The push subscription is not valid."); }
          json(200, { subscribed: true }); return;
        }
        if (path === "/phone/v1/push/unsubscribe" && request.method === "POST") { this.subscribe(device, null); json(200, { subscribed: false }); return; }
        throw new MoguriError("not_found", "Unknown phone gateway route.", 404);
      }
      if (request.method === "POST" && path === "/phone/v1/terminal") {
        this.requireTerminals();
        const input = parse(TerminalInputSchema, await this.body(request)), snapshot = await this.host.snapshot(device.profileId);
        if (!this.host.terminalInput || !snapshot.terminals.some((terminal) => terminal.id === input.terminalId)) throw new MoguriError("terminal_missing", "Terminal is outside this profile.", 404);
        await this.host.terminalInput(device.profileId, input); json(200, { accepted: true }); return;
      }
      if (request.method === "POST" && path === "/phone/v1/query") {
        const body = await this.body(request), requestId = request.headers["x-moguri-query-id"], key = `${device.id}:${typeof requestId === "string" ? requestId : randomUUID()}`, abort = new AbortController();
        if (this.reads.size >= MAX_READS || this.reads.has(key)) throw new MoguriError("query_capacity", "Too many reads are in progress. Try again in a moment.", 429);
        const closed = () => { if (!response.writableEnded) abort.abort(queryCancelled()); };
        this.reads.set(key, abort); response.once("close", closed);
        try { json(200, await this.read(device, body, abort.signal)); }
        finally { response.off("close", closed); this.reads.delete(key); }
        return;
      }
      if (request.method === "POST" && path === "/phone/v1/query-cancel") {
        this.reads.get(`${device.id}:${parse(QueryCancellationSchema, await this.body(request)).requestId}`)?.abort(queryCancelled());
        json(200, { requested: true }); return;
      }
      if (request.method !== "POST" || (path !== "/phone/v1/commands" && path !== "/phone/v1/command-receipt")) throw new MoguriError("not_found", "Unknown phone gateway route.", 404);
      const body = await this.body(request, PHONE_UPLOAD_BODY_BYTES);
      // Scope comes before schema validation, so an out-of-scope command never gets shape feedback.
      const requested = typeof body === "object" && body !== null && "command" in body && typeof body.command === "object" && body.command !== null ? body.command as Record<string, unknown> : null;
      const violation = typeof requested?.type === "string" ? phoneScopeViolation({ ...requested, type: requested.type }) : null;
      if (violation) throw new MoguriError("phone_scope", violation, 403);
      if (typeof requested?.type === "string" && PHONE_TERMINAL_COMMAND_TYPES.includes(requested.type)) this.requireTerminals();
      const envelope = parse(CommandSchema, body);
      if (envelope.profileId !== device.profileId) throw new MoguriError("device_profile", "This phone is paired with a different Moguri profile.", 403);
      if (path === "/phone/v1/command-receipt") { json(200, await this.host.receipt(envelope)); return; }
      json(200, await this.command(device, envelope));
    } catch (error) {
      const known = error instanceof MoguriError;
      if (!known) console.error("Phone gateway request failed:", error instanceof Error ? error.message : "unknown error");
      json(known ? error.status : 500, { error: { code: known ? error.code : "internal_error", message: known ? error.message : "The phone gateway request failed. No success was recorded." } });
    }
  }

  /** The profile's snapshot as a phone reads it: unfiltered, plus the computer's Moguri versions. */
  private async snapshot(device: PhoneDevice): Promise<Snapshot> {
    return { ...await this.host.snapshot(device.profileId), hostVersions: { sdk: SDK_BUILD.version, app: semver.valid(this.options.appVersion) } };
  }
  private pair(input: { code: string; deviceName: string; protocolVersion: number }, requestLogin: string) {
    if (input.protocolVersion !== PROTOCOL_VERSION) throw new MoguriError("protocol_mismatch", `This phone app speaks protocol ${input.protocolVersion}; Moguri speaks ${PROTOCOL_VERSION}. Update the older one.`, 409);
    const code = normalizeCode(input.code);
    const match = [...this.pairings].find(([profileId, pairing]) => this.livePairing(profileId) && pairing.code === code);
    if (!match) {
      // Repeated wrong guesses burn every open code instead of letting an attacker keep trying.
      if (++this.pairingFailures >= MAX_PAIRING_FAILURES) { this.pairings.clear(); this.pairingFailures = 0; this.changed(); }
      throw new MoguriError("pairing_code", "That pairing code is not valid or has expired. Create a new one in Moguri.", 403);
    }
    const [profileId] = match;
    if (!this.host.profileReady(profileId)) throw new MoguriError("profile_missing", "The profile this code belongs to is not available.", 404);
    if (this.activeDevices(profileId).length >= PHONE_MAX_DEVICES) throw new MoguriError("phone_device_limit", "This profile has too many paired phones. Revoke one first.", 409);
    this.pairings.delete(profileId);
    const token = randomBytes(32).toString("base64url");
    const device: PhoneDeviceRecord = { id: `phone-${randomUUID()}`, profileId, name: input.deviceName.trim().slice(0, 64) || "Phone", login: requestLogin,
      pairedAt: new Date().toISOString(), revokedAt: null, revokedBy: null, tokenDigest: digest(token) };
    this.global.commit([{ event_type: "application.phone_device_paired", profile_id: GLOBAL_PROFILE_ID, payload: { device } }]);
    this.devices.set(device.id, device); this.byDigest.set(device.tokenDigest, device.id);
    this.changed();
    return { deviceId: device.id, token, profileId, protocolVersion: PROTOCOL_VERSION };
  }

  private requireTerminals(): void {
    if (!this.settings.terminals) throw new MoguriError("phone_terminals_off", "Phone terminals are off. Turn them on in Settings → Integrations → Phone.", 403);
  }

  /** One allowlisted read of the phone's profile. Scope comes before schema validation, so an out-of-scope read never gets shape feedback. */
  private async read(device: PhoneDeviceRecord, body: unknown, signal: AbortSignal): Promise<unknown> {
    const requested = typeof body === "object" && body !== null ? body as Record<string, unknown> : {}, violation = phoneQueryViolation(requested);
    if (violation || !this.host.query) throw new MoguriError("phone_scope", violation ?? "A paired phone cannot read that. Use Moguri on your computer.", 403);
    if ((PHONE_TERMINAL_QUERY_TYPES as readonly unknown[]).includes(requested.type)) this.requireTerminals();
    const query = parse(QuerySchema, body);
    if (query.type === "github.read") {
      const operation = (await this.host.snapshot(device.profileId)).githubOperations.find((operation) => operation.id === query.operationId);
      if (!operation || !phoneGithubOperation(operation.kind)) throw new MoguriError("phone_scope", "A paired phone can read only the GitHub changes a phone may make.", 403);
    }
    if (query.type === "github.browse" || query.type === "github.preview") await this.ownTarget(device, query.scope, requested);
    signal.throwIfAborted();
    return this.host.query(device.profileId, query, signal);
  }

  /** The computer's GitHub account reaches more than one repository; a phone reads and changes only the session project's own, through its own remote. */
  private async ownTarget(device: PhoneDeviceRecord, scope: GithubScope, value: Record<string, unknown>): Promise<void> {
    const target = phoneGithubTarget(value);
    if (target === "checkout") return;
    const key = JSON.stringify([device.profileId, scope]), cached = this.repositories.get(key);
    let known = cached && cached.expiresAt > Date.now() ? cached : null;
    if (!known) {
      const context = await this.host.query?.(device.profileId, { type: "github.project", scope });
      if (Value.Check(GithubProjectResponseSchema, context)) known = { repository: context.repository, remote: context.remote.name, expiresAt: Date.now() + REPOSITORY_TTL_MS };
      if (this.repositories.size >= 100) this.repositories.clear();
      if (known) this.repositories.set(key, known);
    }
    const own = known && target && ("remote" in target ? target.remote === known.remote : target.repository.toLowerCase() === known.repository.toLowerCase());
    if (!own) throw new MoguriError("phone_scope", "A paired phone uses only the GitHub repository of the session's project.", 403);
  }

  /**
   * The commands whose scope depends on the profile's state: a session's options, a draft sent as a slash command, GitHub changes,
   * sessions from GitHub items and cancelling such a change. The service rechecks the same revision, so a later change is a conflict.
   */
  private async commandTarget(device: PhoneDeviceRecord, command: CommandEnvelope["command"]): Promise<void> {
    if (command.type === "session.create" && command.overrides && Object.keys(command.overrides).length) {
      if (!this.host.startup) throw new MoguriError("phone_scope", "A paired phone cannot choose a new session's options here. Use Moguri on your computer.", 403);
      await this.host.startup(device.profileId, command.projectId ?? null, command.overrides);
    } else if (command.type === "session.configure" || command.type === "message.send") {
      const session = (await this.host.snapshot(device.profileId)).sessions.find((session) => session.id === command.sessionId);
      if (!session) throw new MoguriError("not_found", "Session not found in the active profile.", 404);
      if ((command.type === "message.send" ? session.draft.revision : session.revision) !== command.expectedRevision) {
        throw new MoguriError("revision_conflict", "Another client changed this data. Reload the current version before editing.", 409);
      }
      const violation = command.type === "message.send" ? phoneSlashViolation(session.draft.text) : phoneControlsViolation(session.controls, command.controls);
      if (violation) throw new MoguriError("phone_scope", violation, 403);
    } else if (command.type === "github.execute") await this.ownTarget(device, command.scope, command);
    else if (command.type === "session.from-work") {
      await this.ownTarget(device, { env: "Local", projectId: command.projectId, ...(command.workspaceId ? { workspaceId: command.workspaceId } : {}) }, command);
    } else if (command.type === "approval.respond" && command.allow) {
      // D114: creating a repository is approved where its owner, name and visibility are shown in full, so a phone can only deny it.
      const { sessions } = await this.host.snapshot(device.profileId);
      const pending = sessions.find((session) => session.id === command.sessionId)?.pendingApproval;
      if (pending?.id === command.approvalId && isRepositoryCreationCall(pending.call)) {
        throw new MoguriError("phone_scope", "A paired phone cannot approve creating a repository. Approve it in Moguri on your computer, or deny it here.", 403);
      }
    } else if (command.type === "job.cancel") {
      const { githubOperations } = await this.host.snapshot(device.profileId);
      if (!githubOperations.some((operation) => operation.jobId === command.jobId && phoneGithubOperation(operation.kind))) {
        throw new MoguriError("phone_scope", "A paired phone can cancel only the GitHub changes a phone may make.", 403);
      }
    }
  }

  private async command(device: PhoneDeviceRecord, envelope: CommandEnvelope): Promise<CommandResult> {
    const existing = await this.host.receipt(envelope);
    if (existing.status === "committed") return existing.result;
    if (existing.status === "unknown") {
      await this.commandTarget(device, envelope.command);
      // Provenance is durable before the command can take effect: this exact command came from this paired device.
      this.global.commit([{ event_type: "application.phone_command_admitted", profile_id: GLOBAL_PROFILE_ID, payload: {
        deviceId: device.id, profileId: device.profileId, commandId: envelope.id, commandType: envelope.command.type as PhoneCommandType,
        commandDigest: digest(JSON.stringify(envelope.command)) } }]);
    }
    if (envelope.command.type === "session.stop") {
      if (this.stoppedBy.size >= 100) this.stoppedBy.clear();
      this.stoppedBy.set(envelope.command.sessionId, device.id);
    }
    return this.host.execute(envelope);
  }

  private accept(socket: WebSocket, requestLogin: string, notifications = false): void {
    const timer = setTimeout(() => socket.close(1008, "Authentication required."), 5000);
    socket.on("error", () => console.error("A phone event connection failed."));
    socket.once("message", (data) => {
      void (async () => {
        try {
          const auth = parse(AuthenticateSchema, JSON.parse(data.toString()));
          const device = this.device(auth.token, requestLogin, auth.profileId);
          const owners = notifications ? [...this.notificationSockets.values()].map((live) => live.device) : [...this.sockets.values()];
          if (owners.filter((owner) => owner.id === device.id).length >= MAX_SOCKETS_PER_DEVICE) throw new Error("Too many live connections for this phone.");
          if (notifications) {
            clearTimeout(timer);
            socket.on("message", () => socket.close(1008, "Unexpected client event."));
            await this.listen(socket, device, auth.after);
            return;
          }
          const replay = await this.host.events(device.profileId, auth.after);
          if (socket.readyState !== WebSocket.OPEN || device.revokedAt) { socket.close(1008, "This phone was unpaired."); return; }
          clearTimeout(timer);
          for (const event of replay) this.send(socket, { type: "event", event });
          this.sockets.set(socket, device);
          this.send(socket, { type: "ready", snapshot: await this.snapshot(device) });
          socket.on("message", () => socket.close(1008, "Unexpected client event."));
        } catch {
          socket.close(1008, "Authentication, profile or protocol negotiation failed.");
        }
      })();
    });
    socket.on("close", () => { clearTimeout(timer); this.sockets.delete(socket); this.notificationSockets.delete(socket); });
  }

  private send(socket: WebSocket, value: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.close(1013, "Reconnect to replay missed events."); return; }
    socket.send(JSON.stringify(value));
  }

  private async serveStatic(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") throw new MoguriError("not_found", "Unknown phone gateway route.", 404);
    const headers = { "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" };
    const base = this.options.staticDir ? await realpath(this.options.staticDir).catch(() => null) : null;
    if (!base) { response.writeHead(200, { ...headers, "Content-Type": contentTypes[".html"], "Cache-Control": "no-store" }).end(placeholder); return; }
    const read = async (relative: string) => {
      const file = await realpath(join(base, relative));
      if (file !== base && !file.startsWith(base + sep)) throw new MoguriError("not_found", "Not found.", 404);
      return { file, body: await readFile(file) };
    };
    let found: { file: string; body: Buffer };
    try { found = await read(path === "/" ? "index.html" : decodeURIComponent(path)); }
    catch { found = await read("index.html"); }
    const type = contentTypes[extname(found.file)] ?? "application/octet-stream";
    response.writeHead(200, { ...headers, "Content-Type": type, "Cache-Control": found.file.endsWith("index.html") || found.file.endsWith("sw.js") ? "no-cache" : "public, max-age=3600" });
    response.end(request.method === "HEAD" ? undefined : found.body);
  }
}
