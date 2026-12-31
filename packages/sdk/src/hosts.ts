import { ClientError, type ClientState } from "../../client/src/index.ts";
import { attentionSnoozed, PROTOCOL_VERSION, type Connection, type HostAccessStatus, type HostStatus, type PairedHost, type Session, type Snapshot } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";
import type { SlashResult } from "./slash.ts";

/** One connection to another computer, or to this one (`host: null`). */
export interface HostView { host: PairedHost | null; sdk: MoguriSdk; status: ClientState["status"]; error: string | null; snapshot: Snapshot | null }
export interface HostSession { host: PairedHost | null; session: Session; projectName: string | null; needsYou: boolean; live: boolean }

/**
 * The chats of several computers in one list: those waiting for the user first, then by last change. A host that cannot be reached
 * keeps its last known chats, marked not live. Side chats and archived ones are left out.
 */
export function combinedSessions(views: readonly Pick<HostView, "host" | "status" | "snapshot">[]): HostSession[] {
  return views.flatMap(({ host, status, snapshot }) => {
    if (!snapshot) return [];
    const waiting = new Set(snapshot.attention.filter((entry) => entry.active && !entry.acknowledged && !entry.deleted && !attentionSnoozed(entry)).map((entry) => entry.sessionId)), names = new Map(snapshot.projects.map((project) => [project.id, project.name]));
    return snapshot.sessions.filter((session) => session.status !== "archived" && session.kind !== "side").map((session) => ({ host, session, live: status === "connected",
      projectName: session.projectId ? names.get(session.projectId) ?? null : null,
      needsYou: session.status === "waiting_input" || session.pendingApproval !== null || session.pendingQuestionId !== null || waiting.has(session.id) }));
  }).sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || b.session.updatedAt.localeCompare(a.session.updatedAt));
}

export function createHostsApi(sdk: MoguriSdk, open: (connection: () => Connection, profileId: string) => MoguriSdk) {
  const list = async (check = false): Promise<HostStatus[]> => (await sdk.query({ type: "application.hosts.status", ...(check ? { check } : {}) })).hosts;
  const find = async (value: string): Promise<HostStatus> => {
    const hosts = await list(), wanted = value.trim().toLowerCase(), found = hosts.filter((host) => host.id === value || host.name.toLowerCase() === wanted);
    if (found.length !== 1) throw new ClientError("host_missing", found.length ? `More than one host is named "${value}". Use its ID.` : `No paired host is named "${value}". ${hosts.length ? `Paired: ${hosts.map((host) => host.name).join(", ")}.` : "Pair one first."}`);
    return found[0]!;
  };
  /** Through this computer's own service, which adds the host's credential. It is never in this process. */
  const relay = (host: PairedHost) => (): Connection => {
    const { baseUrl, wsUrl, token, pid } = sdk.connection, path = `/v1/hosts/${host.id}`;
    return { protocolVersion: PROTOCOL_VERSION, baseUrl: `${baseUrl}${path}`, wsUrl: wsUrl.replace(/\/v1\/events$/, `${path}/v1/events`), token, pid };
  };
  return {
    /** The paired hosts. `check` asks each whether it is there; otherwise their last known state. */
    list, find,
    pair: async (address: string, code: string, options: { name?: string; clientName: string }): Promise<{ hostId: string }> => {
      const { id } = await sdk.command({ type: "application.hosts.pair", address, code, clientName: options.clientName, ...(options.name?.trim() ? { name: options.name.trim() } : {}) });
      if (!id) throw new ClientError("host_missing", "The host was paired without an identity. Check the host list before you try again.");
      return { hostId: id };
    },
    rename: (hostId: string, name: string) => sdk.command({ type: "application.hosts.rename", hostId, name }),
    /** Forgets the host here and, when it can be reached, revokes this computer there. Work on the host goes on. */
    remove: (hostId: string) => sdk.command({ type: "application.hosts.remove", hostId }),
    /** An SDK for a host, already connected. It has every method, but what belongs to the host itself is refused there. */
    connect: async (host: PairedHost | string): Promise<MoguriSdk> => { const found = typeof host === "string" ? await find(host) : host; return open(relay(found), found.profileId).ready(); },
    /** Connections to this computer and every host, each reconnecting on its own. */
    open: async (): Promise<HostSet> => { const set = new HostSet(sdk, (host) => open(relay(host), host.profileId)); await set.update(await list()); return set; },
  };
}

export class HostSet {
  private readonly remote = new Map<string, { host: PairedHost; sdk: MoguriSdk; stop: () => void }>();
  private readonly listeners = new Set<() => void>();
  private views: HostView[] = [];
  private readonly stopLocal: () => void;
  constructor(private readonly local: MoguriSdk, private readonly open: (host: PairedHost) => MoguriSdk) { this.stopLocal = local.subscribe(this.publish); this.publish(); }
  private readonly publish = () => {
    const view = (host: PairedHost | null, sdk: MoguriSdk): HostView => { const { status, error, snapshot } = sdk.getState(); return { host, sdk, status, error, snapshot }; };
    this.views = [view(null, this.local), ...[...this.remote.values()].map(({ host, sdk }) => view(host, sdk))];
    for (const listener of this.listeners) listener();
  };
  /** Opens new hosts and closes removed ones. Hosts that cannot be reached keep trying and never hold up the others. */
  async update(hosts: readonly PairedHost[]): Promise<void> {
    for (const [id, entry] of this.remote) if (!hosts.some((host) => host.id === id)) { entry.stop(); entry.sdk.disconnect(); this.remote.delete(id); }
    for (const host of hosts) {
      const known = this.remote.get(host.id);
      if (known) { known.host = host; continue; }
      const sdk = this.open(host);
      this.remote.set(host.id, { host, sdk, stop: sdk.subscribe(this.publish) });
      void sdk.connect({ retry: true }).catch((error: unknown) => console.error(`Moguri could not connect to ${host.name}:`, error instanceof ClientError ? error.code : "unreachable"));
    }
    this.publish();
  }
  getState = (): readonly HostView[] => this.views;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  sessions = (): HostSession[] => combinedSessions(this.views);
  /** Closes the connections to other computers. The local one belongs to the caller. */
  close(): void { this.stopLocal(); for (const { sdk, stop } of this.remote.values()) { stop(); sdk.disconnect(); } this.remote.clear(); this.listeners.clear(); }
}

const STATE = { unknown: "not checked", online: "online", unreachable: "cannot be reached", revoked: "access ended", update_needed: "needs an update" } as const;
export function hostAccessSummary(status: HostAccessStatus): string {
  const clients = status.clients.filter((client) => !client.revokedAt);
  return [`Access from other computers: ${status.settings.enabled ? "on" : "off"}${status.listening ? ` (${status.listening.host}:${status.listening.port})` : ""}`,
    ...(status.diagnostic ? [`Problem: ${status.diagnostic}`] : []),
    `Paired computers: ${clients.length ? clients.map((client) => `${client.name} (${client.id}${client.connected ? ", connected" : ""})`).join("; ") : "none"}`,
    ...(status.pairingExpiresAt ? [`An unused pairing code expires at ${status.pairingExpiresAt}.`] : []),
    ...(status.settings.enabled ? [`Put it on your tailnet (Moguri never runs this): ${status.serveCommand}`] : [])].join("\n");
}
const usage = "Use /hosts [list|check|add ADDRESS CODE [NAME]|rename HOST NAME|remove HOST|access [on|off|port NUMBER|pair|revoke CLIENT_ID]].";
export async function hostsSlash(sdk: MoguriSdk, argument: string, clientName = "Moguri"): Promise<SlashResult> {
  const [action = "list", first, second, ...rest] = argument.trim().split(/\s+/).filter(Boolean), text = (value: string): SlashResult => ({ kind: "text", text: value });
  const hosts = async (check = false) => {
    const found = await sdk.hosts.list(check);
    return text(found.length ? found.map((host) => `${host.name} (${host.id}): ${STATE[host.state]}, ${host.address}${host.reason ? `\n    ${host.reason}` : ""}`).join("\n") : "No other computer is paired. On the host, run /hosts access on and /hosts access pair; then here /hosts add ADDRESS CODE.");
  };
  const access = async () => text(hostAccessSummary(await sdk.application.hostAccess.status()));
  const configure = async (changes: { enabled?: boolean; port?: number }) => { await sdk.application.hostAccess.configure(changes, (await sdk.application.hostAccess.status()).revision); return access(); };
  if ((action === "list" || action === "check") && !first) return hosts(action === "check");
  if (action === "add" && first && second) { await sdk.hosts.pair(first, second, { clientName, name: rest.join(" ") }); return hosts(); }
  if (action === "rename" && first && second) { await sdk.hosts.rename((await sdk.hosts.find(first)).id, [second, ...rest].join(" ")); return hosts(); }
  if (action === "remove" && first && !second) { await sdk.hosts.remove((await sdk.hosts.find(first)).id); return hosts(); }
  if (action === "access" && !rest.length) {
    if (!first) return access();
    if ((first === "on" || first === "off") && !second) return configure({ enabled: first === "on" });
    if (first === "port" && second && /^\d{4,5}$/.test(second)) return configure({ port: Number(second) });
    if (first === "revoke" && second) { await sdk.application.hostAccess.revoke(second); return access(); }
    if (first === "pair" && !second) { const { code, expiresAt } = await sdk.application.hostAccess.pair(); return text(`Pairing code: ${code} (one use, expires ${expiresAt}).\nOn the other computer, use it with this host's address.`); }
  }
  throw new ClientError("hosts_input", usage);
}
