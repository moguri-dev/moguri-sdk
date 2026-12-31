import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Type } from "typebox";
import type { WebSocket } from "ws";
import { defaultHostAccessSettings, GLOBAL_PROFILE_ID, HOST_MAX_CLIENTS, HOST_PAIRING_TTL_MS, hostServeCommand, MoguriError, parse, PHONE_CODE_ALPHABET, PROTOCOL_VERSION,
  type CommandEnvelope, type CommandResult, type EventInput, type HostAccessCommand, type HostAccessSettings, type HostAccessStatus, type HostClient, type HostClientRecord } from "../../../packages/protocol/src/index.ts";
import { digest, type EventStore } from "./store.ts";

export interface HostAccessOptions {
  /** Overrides the configured port, for example 0 in tests. */
  port?: number;
  /** Listens on every interface instead of loopback. Only for a container, whose port mapping decides who reaches it. */
  container?: boolean;
}
export interface HostAccessHandlers {
  profileReady(profileId: string): boolean;
  request(request: IncomingMessage, response: ServerResponse, client: HostClient): void;
  /** Upgrades the event connection. The client authenticates in its first frame, through `HostAccess.socket`. */
  upgrade(request: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void;
}
type Finish = (events: EventInput[], result?: CommandResult) => CommandResult;
const MAX_PAIR_BODY = 4096, MAX_PAIRING_FAILURES = 10, MAX_SOCKETS = 8, MAX_REQUESTS = 128;
const PairSchema = Type.Object({ code: Type.String({ minLength: 8, maxLength: 16 }), name: Type.String({ minLength: 1, maxLength: 64, pattern: "\\S" }), protocolVersion: Type.Integer() }, { additionalProperties: false });
const publicClient = ({ tokenDigest: _digest, ...client }: HostClientRecord): HostClient => client;
const loginOf = (request: IncomingMessage) => { const value = request.headers["tailscale-user-login"]; return typeof value === "string" && value ? value : null; };

/** D150. Lets paired computers reach this service through its own listener, each with its own revocable token. */
export class HostAccess {
  private revision = 0;
  private settings: HostAccessSettings = defaultHostAccessSettings();
  private readonly clients = new Map<string, HostClientRecord>();
  private readonly byDigest = new Map<string, string>();
  private readonly pairings = new Map<string, { code: string; expiresAt: number }>();
  private pairingFailures = 0;
  private readonly sockets = new Map<WebSocket, string>();
  private readonly responses = new Map<ServerResponse, string>();
  private server: Server | null = null;
  private listening: { host: string; port: number } | null = null;
  private diagnostic: string | null = null;
  private transition: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly global: EventStore, private readonly handlers: HostAccessHandlers, private readonly changed: () => void, private readonly options: HostAccessOptions = {}) {
    for (const event of global.events()) {
      if (event.event_type === "application.host_access_configured") { this.revision = event.payload.revision; this.settings = { ...event.payload.settings }; }
      else if (event.event_type === "application.host_client_paired") this.remember({ ...event.payload.client });
      else if (event.event_type === "application.host_client_revoked") {
        const client = this.clients.get(event.payload.clientId);
        if (client) Object.assign(client, { revokedAt: event.payload.revokedAt, revokedBy: event.payload.revokedBy });
      }
    }
  }
  private remember(client: HostClientRecord) { this.clients.set(client.id, client); this.byDigest.set(client.tokenDigest, client.id); }

  /** Starts the listener when it was left on. A port in use is reported in the status, never fatal. */
  start(): Promise<void> { return this.reconcile(); }

  status(profileId: string): HostAccessStatus {
    const pairing = this.pairing(profileId), connected = new Set(this.sockets.values());
    return { revision: this.revision, settings: { ...this.settings }, listening: this.listening && { ...this.listening }, diagnostic: this.diagnostic,
      clients: [...this.clients.values()].filter((client) => client.profileId === profileId).map((client) => ({ ...publicClient(client), connected: connected.has(client.id) }))
        .sort((a, b) => b.pairedAt.localeCompare(a.pairedAt)),
      pairingExpiresAt: pairing ? new Date(pairing.expiresAt).toISOString() : null, serveCommand: hostServeCommand(this.listening?.port ?? this.options.port ?? this.settings.port) };
  }

  async dispatch(envelope: CommandEnvelope, command: HostAccessCommand, finish: Finish): Promise<CommandResult> {
    if (this.closed) throw new MoguriError("shutting_down", "Moguri is closing. Nothing was changed.", 503);
    switch (command.type) {
      case "application.host_access.configure": {
        if (command.expectedRevision !== this.revision) throw new MoguriError("host_access_changed", "Host access settings changed. Reload them before saving.", 409);
        const settings = { ...this.settings, ...command.changes }, revision = this.revision + 1;
        finish([{ event_type: "application.host_access_configured", profile_id: GLOBAL_PROFILE_ID, payload: { revision, settings } }], { revision });
        this.revision = revision; this.settings = settings;
        if (!settings.enabled) this.pairings.clear();
        await this.reconcile(); this.changed();
        return { revision };
      }
      case "application.host_access.pair": {
        if (!this.settings.enabled) throw new MoguriError("host_access_off", "Turn on access from other computers before pairing one.", 409);
        if (this.active(envelope.profileId).length >= HOST_MAX_CLIENTS) throw new MoguriError("host_client_limit", `${HOST_MAX_CLIENTS} computers are already paired. Revoke one first.`, 409);
        const code = Array.from({ length: 8 }, () => PHONE_CODE_ALPHABET[randomInt(PHONE_CODE_ALPHABET.length)]).join(""), expiresAt = Date.now() + HOST_PAIRING_TTL_MS, expiry = new Date(expiresAt).toISOString();
        finish([], { hostPairing: { code: null, expiresAt: expiry } });
        this.pairings.set(envelope.profileId, { code, expiresAt }); this.pairingFailures = 0; this.changed();
        return { hostPairing: { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: expiry } };
      }
      case "application.host_access.revoke": {
        const client = this.clients.get(command.clientId);
        if (!client || client.profileId !== envelope.profileId) throw new MoguriError("host_client_missing", "That computer is not paired with this profile.", 404);
        if (client.revokedAt) return finish([]);
        this.revoke(client, "host", finish);
        return {};
      }
    }
  }

  /** The live client behind a token. A client that paired through Tailscale must keep coming from the same login. */
  private authenticate(token: string | null, login: string | null, profileId: unknown): HostClientRecord {
    const id = token ? this.byDigest.get(digest(token)) : undefined, client = id ? this.clients.get(id) : undefined;
    if (!this.settings.enabled || this.closed) throw new MoguriError("host_access_off", "Access from other computers is off on this host.", 403);
    if (!client) throw new MoguriError("host_client_unknown", "This computer is not paired with the host. Pair it again.", 401);
    if (client.revokedAt) throw new MoguriError("host_client_revoked", "The host no longer lets this computer in. Pair it again to reconnect.", 401);
    if (client.login !== null && client.login !== login) throw new MoguriError("host_client_identity", "This computer was paired by a different Tailscale user.", 403);
    if (profileId !== client.profileId) throw new MoguriError("profile_scope", "This computer is paired with a different Moguri profile.", 403);
    if (!this.handlers.profileReady(client.profileId)) throw new MoguriError("profile_missing", "The profile this computer is paired with is not available.", 404);
    return client;
  }
  /** Admits an event connection from its first frame and keeps it until the client is revoked. */
  socket(socket: WebSocket, request: IncomingMessage, token: string, profileId: string): HostClient {
    const client = this.authenticate(token, loginOf(request), profileId);
    if ([...this.sockets.values()].filter((id) => id === client.id).length >= MAX_SOCKETS) throw new MoguriError("host_client_connections", "This computer has too many open connections.", 429);
    this.sockets.set(socket, client.id);
    socket.once("close", () => { this.sockets.delete(socket); if (!this.closed) this.changed(); });
    this.changed();
    return publicClient(client);
  }
  /** The actual computer behind a command is on record before the command can take effect. */
  admit(client: HostClient, envelope: CommandEnvelope): void {
    this.global.commit([{ event_type: "application.host_command_admitted", profile_id: GLOBAL_PROFILE_ID, payload: { clientId: client.id, profileId: client.profileId, commandId: envelope.id,
      commandType: envelope.command.type, commandDigest: digest(JSON.stringify(envelope.command)) } }]);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, value: unknown) => {
      if (!response.headersSent && !response.destroyed) response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }).end(JSON.stringify(value));
    };
    try {
      // No web page is a client here; browsers always name themselves in Origin.
      if (request.headers.origin !== undefined) throw new MoguriError("origin_denied", "Web pages cannot use a Moguri host.", 403);
      if (request.url === "/v1/pair" && request.method === "POST") { reply(200, await this.pair(request)); return; }
      const token = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
      const client = this.authenticate(token, loginOf(request), request.headers["x-moguri-profile"]);
      if (request.url === "/v1/leave" && request.method === "POST") { reply(200, { revoked: true }); this.revoke(client, "client"); return; }
      if (request.url === "/v1/health" && request.method === "GET") { reply(200, { protocolVersion: PROTOCOL_VERSION }); return; }
      if ([...this.responses.values()].filter((id) => id === client.id).length >= MAX_REQUESTS) throw new MoguriError("host_client_requests", "This computer has too many requests in progress. Try again in a moment.", 429);
      this.responses.set(response, client.id);
      response.once("close", () => this.responses.delete(response));
      this.handlers.request(request, response, publicClient(client));
    } catch (error) {
      const known = error instanceof MoguriError;
      if (!known) console.error("A request from a paired computer failed:", error instanceof Error ? error.message : "unknown error");
      reply(known ? error.status : 500, { error: { code: known ? error.code : "internal_error", message: known ? error.message : "The host could not answer. No success was recorded." } });
    }
  }
  private async pair(request: IncomingMessage) {
    if (!request.headers["content-type"]?.startsWith("application/json")) throw new MoguriError("content_type", "Requests require application/json.", 415);
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((bytes += data.length) > MAX_PAIR_BODY) throw new MoguriError("body_limit", "The pairing request is too large.", 413);
      chunks.push(data);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new MoguriError("invalid_json", "The pairing request is not valid JSON."); }
    const input = parse(PairSchema, body);
    if (input.protocolVersion !== PROTOCOL_VERSION) throw new MoguriError("protocol_mismatch", `This computer speaks protocol ${input.protocolVersion}; the host speaks ${PROTOCOL_VERSION}. Update the older one.`, 409);
    const code = input.code.toUpperCase().replace(/[\s-]/g, ""), match = [...this.pairings].find(([profileId, pairing]) => this.pairing(profileId) && pairing.code === code);
    if (!match) {
      // Repeated wrong guesses use up every open code.
      if (++this.pairingFailures >= MAX_PAIRING_FAILURES) { this.pairings.clear(); this.pairingFailures = 0; this.changed(); }
      throw new MoguriError("pairing_code", "That pairing code is not valid or has expired. Create a new one on the host.", 403);
    }
    const [profileId] = match;
    if (!this.handlers.profileReady(profileId)) throw new MoguriError("profile_missing", "The profile this code belongs to is not available.", 404);
    if (this.active(profileId).length >= HOST_MAX_CLIENTS) throw new MoguriError("host_client_limit", "Too many computers are paired with the host. Revoke one first.", 409);
    this.pairings.delete(profileId);
    const token = randomBytes(32).toString("base64url"), client: HostClientRecord = { id: `client-${randomUUID()}`, profileId, name: input.name.trim(), login: loginOf(request),
      pairedAt: new Date().toISOString(), revokedAt: null, revokedBy: null, tokenDigest: digest(token) };
    this.global.commit([{ event_type: "application.host_client_paired", profile_id: GLOBAL_PROFILE_ID, payload: { client } }]);
    this.remember(client); this.changed();
    return { clientId: client.id, token, profileId, protocolVersion: PROTOCOL_VERSION };
  }

  private active(profileId: string) { return [...this.clients.values()].filter((client) => client.profileId === profileId && !client.revokedAt); }
  private pairing(profileId: string) {
    const pairing = this.pairings.get(profileId);
    if (pairing && pairing.expiresAt <= Date.now()) { this.pairings.delete(profileId); return null; }
    return pairing ?? null;
  }
  private revoke(client: HostClientRecord, revokedBy: "host" | "client", finish?: Finish): void {
    const revokedAt = new Date().toISOString(), event: EventInput = { event_type: "application.host_client_revoked", profile_id: GLOBAL_PROFILE_ID, payload: { clientId: client.id, revokedAt, revokedBy } };
    if (finish) finish([event]); else this.global.commit([event]);
    Object.assign(client, { revokedAt, revokedBy });
    this.drop((id) => id === client.id);
    this.changed();
  }
  /** Ends open event connections and unanswered requests at once. */
  private drop(which: (id: string) => boolean) {
    for (const [socket, id] of this.sockets) if (which(id)) { this.sockets.delete(socket); socket.close(1008, "The host ended this computer's access."); setTimeout(() => socket.terminate(), 1000).unref(); }
    for (const [response, id] of this.responses) if (which(id)) { this.responses.delete(response); response.destroy(); }
  }

  private reconcile(): Promise<void> {
    this.transition = this.transition.catch(() => undefined).then(async () => {
      const port = this.options.port ?? this.settings.port;
      if (this.closed || !this.settings.enabled) { await this.stop(); this.diagnostic = null; return; }
      if (this.server && (this.options.port !== undefined || this.listening?.port === port)) return;
      await this.stop();
      const server = createServer((request, response) => void this.handle(request, response)), host = this.options.container ? "0.0.0.0" : "127.0.0.1";
      server.on("upgrade", (request, socket, head) => {
        if (request.url !== "/v1/events" || request.headers.origin !== undefined) { socket.destroy(); return; }
        this.handlers.upgrade(request, socket, head);
      });
      try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.off("error", reject); resolve(); }); }); }
      catch (error) {
        this.diagnostic = `Moguri could not listen on ${host}:${port} (${error instanceof Error && "code" in error ? String(error.code) : "bind failed"}). Choose another port.`;
        console.error(this.diagnostic); return;
      }
      const address = server.address();
      this.server = server; this.diagnostic = null; this.listening = { host, port: typeof address === "object" && address ? address.port : port };
    });
    return this.transition;
  }
  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null; this.listening = null;
    this.drop(() => true);
    if (server?.listening) await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); });
  }
  async close(): Promise<void> {
    this.closed = true; this.pairings.clear();
    await this.transition.catch(() => undefined);
    await this.stop();
    if (this.global.db.isOpen) this.global.close();
  }
}
