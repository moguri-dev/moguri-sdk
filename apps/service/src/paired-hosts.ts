import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { WebSocket } from "ws";
import { GLOBAL_PROFILE_ID, HOST_MAX_HOSTS, hostOrigin, isRecord, MoguriError, PROTOCOL_VERSION,
  type CommandResult, type EventInput, type HostState, type HostStatus, type PairedHost, type PairedHostCommand } from "../../../packages/protocol/src/index.ts";
import type { SecretVault } from "./gateway.ts";
import type { EventStore } from "./store.ts";

export interface PairedHostsOptions { vault: SecretVault; fetch?: typeof fetch }
type Finish = (events: EventInput[], result?: CommandResult) => CommandResult;
type Seen = { state: HostState; reason: string | null; checkedAt: string };
const CHECK_MS = 8000, VAULT_MS = 15_000, MAX_REPLY = 64 * 1024, MAX_BUFFERED = 8 * 1024 * 1024;
const slot = (id: string) => `host-${id}`;
const ROUTES = new Set(["/v1/snapshot", "/v1/commands", "/v1/command-receipt", "/v1/query", "/v1/query-cancel", "/v1/terminal"]);

const unreachable = (host: { name: string }) => new MoguriError("host_unreachable", `${host.name} cannot be reached. It may be asleep, offline or not running Moguri. Work already running there goes on; this keeps trying.`, 503);
/** A host's own refusal, in words for this side. Anything else is not a Moguri host. */
async function refusal(response: Response): Promise<{ code: string; message: string }> {
  let body: unknown = null;
  try { const text = await response.text(); if (text.length <= MAX_REPLY) body = JSON.parse(text); } catch { /* Another program answered. */ }
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  return typeof error?.code === "string" && typeof error.message === "string" ? { code: error.code, message: error.message } :
    { code: "host_answer", message: `What answered at this address is not a Moguri host (HTTP ${response.status}). Check the address and port.` };
}

/** D150. Other computers this Moguri works with. Local clients reach them through this service, so a host's token never leaves it. */
export class PairedHosts {
  private readonly hosts = new Map<string, PairedHost>();
  private readonly seen = new Map<string, Seen>();
  private readonly links = new Map<WebSocket, string>();
  private closed = false;
  private readonly fetch: typeof fetch;
  constructor(private readonly global: EventStore, private readonly changed: () => void, private readonly options: PairedHostsOptions) {
    this.fetch = options.fetch ?? fetch;
    for (const event of global.events()) {
      if (event.event_type === "application.host_saved") this.hosts.set(event.payload.host.id, { ...event.payload.host });
      else if (event.event_type === "application.host_removed") this.hosts.delete(event.payload.hostId);
    }
  }
  private host(id: string): PairedHost {
    const host = this.hosts.get(id);
    if (!host) throw new MoguriError("host_missing", "That host is not paired with this Moguri.", 404);
    return host;
  }
  private async token(host: PairedHost): Promise<string> {
    const token = await this.options.vault.read(slot(host.id), AbortSignal.timeout(VAULT_MS));
    if (!token) throw new MoguriError("host_credential_missing", `The credential for ${host.name} is not in this computer's keychain. Remove the host and pair it again.`, 401);
    return token;
  }
  private note(id: string, state: HostState, reason: string | null) {
    const before = this.seen.get(id);
    this.seen.set(id, { state, reason, checkedAt: new Date().toISOString() });
    if (before?.state !== state && !this.closed) this.changed();
  }

  async status(check = false): Promise<HostStatus[]> {
    if (check) await Promise.all([...this.hosts.values()].map((host) => this.check(host)));
    return [...this.hosts.values()].sort((a, b) => a.name.localeCompare(b.name)).map((host) => ({ ...host, ...(this.seen.get(host.id) ?? { state: "unknown" as const, reason: null, checkedAt: null }) }));
  }
  private async check(host: PairedHost): Promise<void> {
    let response: Response;
    try {
      const token = await this.token(host);
      response = await this.fetch(`${host.address}/v1/health`, { headers: this.headers(host, token), redirect: "error", signal: AbortSignal.timeout(CHECK_MS) });
    } catch (error) {
      if (error instanceof MoguriError && error.code === "host_credential_missing") this.note(host.id, "revoked", error.message);
      else this.note(host.id, "unreachable", unreachable(host).message);
      return;
    }
    if (!response.ok) { const { message } = await refusal(response); this.note(host.id, response.status === 401 ? "revoked" : "unreachable", message); return; }
    const body: unknown = await response.json().catch(() => null), served = isRecord(body) && typeof body.protocolVersion === "number" ? body.protocolVersion : null;
    if (served === null) this.note(host.id, "unreachable", "What answered at this address is not a Moguri host.");
    else if (served !== PROTOCOL_VERSION) this.note(host.id, "update_needed", `${host.name} runs a different version of Moguri (protocol ${served}; this one speaks ${PROTOCOL_VERSION}). Update the older one.`);
    else this.note(host.id, "online", null);
  }
  private headers(host: PairedHost, token: string) { return { Authorization: `Bearer ${token}`, "X-Moguri-Profile": host.profileId }; }

  async dispatch(command: PairedHostCommand, finish: Finish): Promise<CommandResult> {
    if (this.closed) throw new MoguriError("shutting_down", "Moguri is closing. Nothing was changed.", 503);
    if (command.type === "application.hosts.pair") return this.pair(command, finish);
    const host = this.host(command.hostId);
    if (command.type === "application.hosts.rename") {
      const renamed = { ...host, name: command.name.trim() }, result = finish([{ event_type: "application.host_saved", profile_id: GLOBAL_PROFILE_ID, payload: { host: renamed } }], { id: host.id });
      this.hosts.set(host.id, renamed); this.changed(); return result;
    }
    // The host is told first, while the token is still here. An unreachable host keeps a useless token until someone revokes it there.
    try {
      const response = await this.fetch(`${host.address}/v1/leave`, { method: "POST", headers: this.headers(host, await this.token(host)), redirect: "error", signal: AbortSignal.timeout(CHECK_MS) });
      await response.body?.cancel();
    } catch (error) { console.error("A removed host could not be told:", error instanceof MoguriError ? error.code : "unreachable"); }
    await this.options.vault.remove(slot(host.id), AbortSignal.timeout(VAULT_MS));
    const result = finish([{ event_type: "application.host_removed", profile_id: GLOBAL_PROFILE_ID, payload: { hostId: host.id } }], { id: host.id });
    this.hosts.delete(host.id); this.seen.delete(host.id);
    for (const [socket, id] of this.links) if (id === host.id) socket.close(1008, "This host was removed.");
    this.changed(); return result;
  }
  private async pair(command: Extract<PairedHostCommand, { type: "application.hosts.pair" }>, finish: Finish): Promise<CommandResult> {
    const address = hostOrigin(command.address);
    if (!address) throw new MoguriError("host_address", "Use the host's https:// address without a path, such as https://server.example.ts.net:8446, or http://127.0.0.1 with the port of an SSH tunnel. Plain HTTP to another computer would show the credential to the network.");
    if (this.hosts.size >= HOST_MAX_HOSTS) throw new MoguriError("host_limit", `${HOST_MAX_HOSTS} hosts are already paired. Remove one first.`, 409);
    if ([...this.hosts.values()].some((host) => host.address === address)) throw new MoguriError("host_exists", "A host at this address is already paired. Remove it first to pair it again.", 409);
    let response: Response;
    try {
      response = await this.fetch(`${address}/v1/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", signal: AbortSignal.timeout(CHECK_MS),
        body: JSON.stringify({ code: command.code, name: command.clientName.trim(), protocolVersion: PROTOCOL_VERSION }) });
    } catch { throw new MoguriError("host_unreachable", "Nothing answered at this address. Check that the host is on, that access from other computers is turned on there and that both are on the same tailnet. Nothing was paired.", 503); }
    if (!response.ok) { const { code, message } = await refusal(response); throw new MoguriError(code, message, response.status >= 400 && response.status < 500 ? response.status : 502); }
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || typeof body.token !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(body.token) || typeof body.clientId !== "string" || typeof body.profileId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.profileId)) {
      throw new MoguriError("host_answer", "What answered at this address is not a Moguri host. Nothing was paired.", 502);
    }
    const host: PairedHost = { id: randomUUID(), name: command.name?.trim() || new URL(address).hostname.split(".")[0]!, address, profileId: body.profileId, clientId: body.clientId, pairedAt: new Date().toISOString() };
    await this.options.vault.write(slot(host.id), body.token, AbortSignal.timeout(VAULT_MS));
    const result = finish([{ event_type: "application.host_saved", profile_id: GLOBAL_PROFILE_ID, payload: { host } }], { id: host.id });
    this.hosts.set(host.id, host); this.note(host.id, "online", null);
    return result;
  }

  /** Passes one request of a local client on to the host with the host's own token, and its answer back unchanged. */
  async forward(id: string, path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const host = this.host(id);
    if (!ROUTES.has(path)) throw new MoguriError("host_scope", "This works only on the computer itself, not through another one.", 403);
    if (request.headers["x-moguri-profile"] !== host.profileId) throw new MoguriError("profile_scope", "This host is paired with a different profile.", 403);
    const abort = new AbortController(), stop = () => { if (!response.writableFinished) abort.abort(); };
    response.once("close", stop);
    let answer: Response;
    try {
      const query = request.headers["x-moguri-query-id"], body = request.method === "POST";
      answer = await this.fetch(`${host.address}${path}`, { method: body ? "POST" : "GET", redirect: "error", signal: abort.signal,
        headers: { ...this.headers(host, await this.token(host)), ...(body ? { "Content-Type": "application/json" } : {}), ...(typeof query === "string" ? { "X-Moguri-Query-Id": query } : {}) },
        ...(body ? { body: Readable.toWeb(request) as ReadableStream, duplex: "half" } as RequestInit : {}) });
    } catch (error) {
      response.off("close", stop);
      if (error instanceof MoguriError) throw error;
      if (!abort.signal.aborted) this.note(host.id, "unreachable", unreachable(host).message);
      throw unreachable(host);
    }
    if (answer.status === 401) this.note(host.id, "revoked", `${host.name} no longer lets this computer in. Pair it again to reconnect.`);
    else if (!answer.headers.get("content-type")?.startsWith("application/json")) {
      await answer.body?.cancel(); response.off("close", stop);
      throw new MoguriError("host_answer", `What answered at ${host.name}'s address is not a Moguri host.`, 502);
    } else this.note(host.id, "online", null);
    response.statusCode = answer.status;
    if (!answer.body) { response.end(); return; }
    await new Promise<void>((resolve, reject) => {
      const source = Readable.fromWeb(answer.body as import("node:stream/web").ReadableStream);
      // The status line may be out already, so a break in the middle ends the connection and the client reads it as a failure.
      source.once("error", () => { response.destroy(); resolve(); });
      response.once("close", resolve); response.once("error", reject);
      source.pipe(response);
    });
  }

  /** Joins a local client's event connection to the host's. `after` is the client's own position in the host's events. */
  async link(id: string, socket: WebSocket, profileId: string, after: number): Promise<void> {
    const host = this.host(id);
    if (profileId !== host.profileId) throw new MoguriError("profile_scope", "This host is paired with a different profile.", 403);
    const token = await this.token(host);
    if (socket.readyState !== WebSocket.OPEN || this.closed) return;
    const remote = new WebSocket(`${host.address.replace(/^http/, "ws")}/v1/events`, { handshakeTimeout: CHECK_MS, followRedirects: false });
    this.links.set(socket, id);
    // A dropped network leaves a half-open connection behind; the host answers pings by itself.
    let alive = true;
    const beat = setInterval(() => { if (!alive) { remote.terminate(); return; } alive = false; if (remote.readyState === WebSocket.OPEN) remote.ping(); }, 20_000);
    beat.unref();
    remote.on("pong", () => { alive = true; });
    remote.once("open", () => remote.send(JSON.stringify({ type: "authenticate", protocolVersion: PROTOCOL_VERSION, token, after, profileId })));
    remote.on("message", (data, binary) => {
      alive = true;
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > MAX_BUFFERED) { socket.close(1013, "Reconnect to replay missed events."); return; }
      if (this.seen.get(id)?.state !== "online") this.note(id, "online", null);
      socket.send(data, { binary });
    });
    remote.on("error", () => undefined);
    remote.once("close", (code) => {
      clearInterval(beat); this.links.delete(socket);
      if (this.hosts.has(id)) this.note(id, code === 1008 ? "revoked" : "unreachable", code === 1008 ? `${host.name} ended this computer's access or runs another version of Moguri.` : unreachable(host).message);
      if (code === 1008 && this.hosts.has(id)) void this.check(host);
      if (socket.readyState === WebSocket.OPEN) socket.close(code === 1008 || code === 1013 ? code : 1012, code === 1008 ? "The host refused this computer." : "The host cannot be reached.");
    });
    socket.once("close", () => { clearInterval(beat); this.links.delete(socket); remote.terminate(); });
  }
  close(): void {
    this.closed = true;
    for (const socket of this.links.keys()) socket.terminate();
    this.links.clear();
    if (this.global.db.isOpen) this.global.close();
  }
}
