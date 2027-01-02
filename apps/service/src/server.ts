import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { Type, type Static } from "typebox";
import { ControlPlane } from "./controller.ts";
import { digest, EventStore } from "./store.ts";
import type { ProviderAdapter } from "./provider.ts";
import { CommandSchema, GLOBAL_PROFILE_ID, isApplicationCommand, isApplicationQuery, isUpdateQuery, isProfileCommand, isProfileQuery, MoguriError, parse, PROFILE_ID, PROTOCOL_VERSION, queryTimeoutMs, QUERY_ID_PATTERN, QueryCancellationSchema, QuerySchema, SpeechCaptureRequestSchema, StorageMoveRequestSchema, UpdateInstallRequestSchema, isRecord, TerminalInputSchema, hostScopeViolation, type HostClient, type Connection, type StoredEvent, type RuntimeCloseOptions } from "../../../packages/protocol/src/index.ts";
import type { PlatformOptions } from "./platform.ts";
import { retentionKey } from "./retention-key.ts";
import { ProfileRuntime } from "./profiles.ts";
import { NEMOTRON_MODEL } from "./voice.ts";
import { ApplicationRuntime } from "./application.ts";
import { VirtualDiskRuntime, type VirtualDiskOptions } from "./virtual-disk.ts";
import { acknowledgeMovedDatabase, storedStorageOptions, type StorageOptions } from "./storage-relocation.ts";
import { claimStoreIdentity, readDefaultStateLocation, readStateLocation } from "../../../packages/client/src/state-location.ts";
import type { UpdateOptions } from "./updates.ts";
import { pinnedInstalledApplication } from "./bundle-tree.ts";
import type { CommandEnvironment, CommandOwner } from "./queued-commands.ts";
import type { CommandEnvelope, CommandResult, PlatformQuery, PlatformResponse } from "../../../packages/protocol/src/index.ts";
import { assertOwnedServiceFile, readPrivateServiceFile, readServiceGeneration, readServiceLock, removeOwnedServiceFile, rotateServiceGeneration, type PrivateServiceFile, type ServiceLaunch } from "../../../packages/client/src/service-files.ts";
import { processMayExist } from "../../../packages/client/src/process-exists.ts";
import { LoopDelay } from "./loop-delay.ts";
import { PhoneGateway, queryCancelled, type PhoneGatewayOptions } from "./phone-gateway.ts";
import { HostAccess, type HostAccessOptions } from "./host-access.ts";
import { PairedHosts, type PairedHostsOptions } from "./paired-hosts.ts";
import { McpKeychain } from "./gateway.ts";
import { SettingsFileRuntime } from "./settings-file.ts";
import { isUserPrivate, makePrivateDirectory, replaceFile } from "../../../packages/client/src/private-files.ts";

const authenticateSchema = Type.Object({
  type: Type.Literal("authenticate"), protocolVersion: Type.Literal(PROTOCOL_VERSION),
  token: Type.String({ minLength: 1, maxLength: 256 }), after: Type.Integer({ minimum: 0 }),
  profileId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
// Names the request type and short session ID so service.log lines can be matched to a session.
function failureContext(request: { type: string; sessionId?: unknown }): string {
  return typeof request.sessionId === "string" ? `${request.type} session ${request.sessionId.slice(0, 8)}` : request.type;
}
function missingPathError(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error) || !["ENOENT", "ENOTDIR"].includes(String(error.code)) || !("path" in error) || typeof error.path !== "string") return error;
  return new MoguriError("path_missing", `A required local path no longer exists: ${error.path}. Restore or relocate it, then retry; no success was recorded.`, 409);
}
const HOST_ROUTE = /^\/v1\/hosts\/([a-f0-9-]{36})(\/v1\/[a-z-]+)$/;
function tokenMatches(value: string | undefined, expected: string): boolean {
  if (!value) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function claimLock(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  try { return await open(path, "wx", 0o600); } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    const old = await readServiceLock(path);
    if (!old) return open(path, "wx", 0o600);
    if (old.pid !== null && !processMayExist(old.pid)) {
      const recoveryPath = `${path}.recovery`;
      let recovery;
      try { recovery = await open(recoveryPath, "wx", 0o600); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        throw new Error("Another or interrupted service-lock recovery remains. Inspect service.lock.recovery and the original log; no lock was removed or second writer started.", { cause: error });
      }
      let nextLock: Awaited<ReturnType<typeof open>> | undefined;
      let ownedRecovery;
      try {
        await recovery.writeFile(JSON.stringify({ pid: process.pid, token: randomBytes(16).toString("hex") }));
        await recovery.sync();
        ownedRecovery = await readPrivateServiceFile(recoveryPath);
        await assertOwnedServiceFile(path, old);
        if (processMayExist(old.pid)) throw new Error("The original writer PID is no longer absent. No lock was removed and no owner was inferred.");
        await removeOwnedServiceFile(path, old);
        nextLock = await open(path, "wx", 0o600);
      } finally {
        try {
          await recovery.close();
          if (!ownedRecovery) throw new Error("The private service-lock recovery claim could not be published. Its exact file was retained for inspection.");
          await removeOwnedServiceFile(recoveryPath, ownedRecovery);
        } catch (error) {
          await nextLock?.close();
          throw new Error("Service-lock recovery cleanup is unconfirmed. Its original metadata was retained; no service became ready.", { cause: error });
        }
      }
      return nextLock;
    }
    throw new Error("Another Moguri service owns this state directory. Connect to it instead.");
  }
}
async function assertCurrentLaunch(stateDir: string, launch: ServiceLaunch | undefined): Promise<void> {
  if (launch && await readServiceGeneration(stateDir) !== launch.generation) {
    throw new Error("This service launch was requested for an earlier startup state, and another Moguri service has owned this state directory since. It exited without becoming the owner; connect to the current service or start it again.");
  }
}
export interface ServiceOptions {
  stateDir: string; provider?: ProviderAdapter; workerPath?: string; platform?: PlatformOptions; retentionKey?: Buffer;
  /** The startup state a client observed before launching this process; omitted for a direct start. */
  launch?: ServiceLaunch;
  profiles?: { provider?: (profileId: string) => ProviderAdapter | undefined; platform?: (profileId: string) => PlatformOptions };
  storage?: StorageOptions;
  updates?: UpdateOptions;
  virtualDisk?: VirtualDiskOptions;
  /** D86. The phone gateway listener: a port override (0 in tests) and the built mobile client it serves. */
  phone?: PhoneGatewayOptions;
  /** D150. The listener for paired computers: a port override (0 in tests) and whether this service runs in a container. */
  hostAccess?: HostAccessOptions;
  /** D150. The keychain and network used for other computers this one is paired with. */
  pairedHosts?: Partial<PairedHostsOptions>;
  /** D102. The home whose `.moguri` folder holds the global settings and instructions files; omitted leaves that folder alone. */
  configHome?: string;
}
// One event type dominating a large history means a background writer is appending unchanged state, which slows every start.
export const HISTORY_WARNING = { events: 50_000, dominantShare: 0.5, bytes: 1024 ** 3, readyMs: 5_000 };
export function startupHealth(health: ReturnType<EventStore["historyHealth"]>, readyMs: number): { info: string; warning: string | null } {
  const mib = Math.round(health.bytes / 1024 ** 2), top = health.types[0];
  const info = `Service ready in ${Math.round(readyMs)} ms with ${health.events} retained events (${mib} MiB).`;
  const reasons = [
    ...(top && health.events >= HISTORY_WARNING.events && top.count / health.events >= HISTORY_WARNING.dominantShare ?
      [`${top.type} holds ${top.count} of ${health.events} retained events; a background writer may be appending unchanged state`] : []),
    ...(health.bytes >= HISTORY_WARNING.bytes ? [`state.sqlite is ${mib} MiB`] : []),
    ...(readyMs >= HISTORY_WARNING.readyMs ? [`startup took ${Math.round(readyMs)} ms`] : []),
  ];
  const types = health.types.slice(0, 5).map((entry) => `${entry.type}=${entry.count}`).join(", ");
  return { info, warning: reasons.length ? `Startup health: ${reasons.join("; ")}. Largest event types: ${types}.` : null };
}
export async function startService(options: ServiceOptions) {
  const startedAt = Date.now();
  await makePrivateDirectory(options.stateDir, { recursive: true });
  const directory = await lstat(options.stateDir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || !isUserPrivate(options.stateDir, directory)) {
    throw new Error("Moguri's state directory must be a user-owned, non-symlink directory with mode 0700.");
  }
  if (options.storage) {
    const location = readDefaultStateLocation(options.storage.locatorDirectory);
    const canonical = await realpath(options.stateDir);
    if (location && location.dataDir !== canonical && location.move.source === canonical) throw new Error("This original root is retired by the authoritative store locator. No old or empty fallback was opened.");
  }
  const lockPath = join(options.stateDir, "service.lock");
  await assertCurrentLaunch(options.stateDir, options.launch);
  const lock = await claimLock(lockPath);
  await lock.writeFile(JSON.stringify({ pid: process.pid }));
  const ownedLock = await readPrivateServiceFile(lockPath);
  let store: EventStore | undefined;
  let controller: ControlPlane | undefined;
  let profiles: ProfileRuntime | undefined;
  let application: ApplicationRuntime | undefined;
  let virtualDisk: VirtualDiskRuntime | undefined;
  let phone: PhoneGateway | undefined;
  let hostAccess: HostAccess | undefined, pairedHosts: PairedHosts | undefined;
  let releaseIdentity: (() => Promise<void>) | undefined;
  let closeEndpoints: (() => Promise<void>) | undefined;
  let publishedConnection: PrivateServiceFile | undefined;
  let pendingConnectionFile: { path: string; original: PrivateServiceFile } | undefined;
  const connectionPath = join(options.stateDir, "connection.json");
  const commandEnvironment = Promise.withResolvers<CommandEnvironment>();
  void commandEnvironment.promise.catch(() => console.error("The original queued-command service environment could not initialize."));
  try {
    // Recheck under the exclusive lock: an owner that started and stopped since the first check rotated the generation.
    await assertCurrentLaunch(options.stateDir, options.launch);
    await rotateServiceGeneration(options.stateDir);
    const dbPath = join(options.stateDir, "state.sqlite");
    const dbFile = await open(dbPath, "a", 0o600);
    await dbFile.close();
    await chmod(dbPath, 0o600);
    const stored = storedStorageOptions(dbPath);
    if (stored.locatorDirectory && options.storage && resolve(options.storage.locatorDirectory) !== stored.locatorDirectory) throw new Error("The whole store already binds a different locator authority. No new alias or writer was created.");
    const storage = options.storage ?? (stored.locatorDirectory ? { locatorDirectory: stored.locatorDirectory, explicitOverride: true } : undefined);
    const retention = await retentionKey(dbPath, options.retentionKey);
    if (stored.locatorDirectory && !readStateLocation(stored.locatorDirectory, retention.id)) throw new Error("The whole store's exact bound locator is missing. No retired, copied or empty fallback was opened.");
    if (storage) {
      releaseIdentity = await claimStoreIdentity(storage.locatorDirectory, retention.id, options.stateDir);
      await acknowledgeMovedDatabase(dbPath, storage, retention.id);
    }
    store = new EventStore(dbPath, retention.key, retention.id);
    try {
      const compacted = store.compactPollingHistory();
      if (compacted.issues || compacted.jobs) console.error(`Compacted ${compacted.issues} polling-only card revisions and ${compacted.jobs} repeated refresh outcomes in ${Math.round(compacted.ms)} ms.`);
    } catch (error) {
      console.error("Polling history compaction failed; all history was kept:", error instanceof Error ? error.message : "unknown error");
    }
    try {
      const streamed = store.compactStreamHistory();
      if (streamed.deltas) console.error(`Compacted ${streamed.deltas} streamed text fragments of completed responses in ${Math.round(streamed.ms)} ms.`);
    } catch (error) {
      console.error("Streamed text compaction failed; all history was kept:", error instanceof Error ? error.message : "unknown error");
    }
    const resourceBase = stored.resourceBase ?? options.stateDir;
    const packagedRoot = options.platform?.sandbox?.distribution ? undefined : (await pinnedInstalledApplication())?.root;
    const nativeDistribution = options.platform?.sandbox?.distribution ?? (packagedRoot ? join(packagedRoot, "Contents", "Resources", "moguri-native") : undefined);
    if (stored.resourceBase) {
      const resources = await lstat(stored.resourceBase);
      if (!resources.isDirectory() || resources.isSymbolicLink() || !isUserPrivate(stored.resourceBase, resources)) throw new Error("The retained original resource root changed. No cache, worktree, profile or terminal directory was rebound.");
    }
    const authenticated = new Map<WebSocket, string>();
    const authenticating = new Set<WebSocket>();
    const send = (socket: WebSocket, value: unknown) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.close(1013, "Reconnect to replay missed events."); return; }
      socket.send(JSON.stringify(value));
    };
    let publishedDisk = "";
    const waitingDisk = new WeakSet<WebSocket>();
    /**
     * D76. The disk's status is one current value, not an event to replay, so a socket still draining a large `ready` snapshot gets the
     * latest status once it drains instead of being closed for backpressure like an event stream would be.
     */
    const sendDisk = (socket: WebSocket) => {
      if (socket.readyState !== WebSocket.OPEN || !publishedDisk) return;
      if (socket.bufferedAmount <= 4 * 1024 * 1024) { socket.send(publishedDisk); return; }
      if (waitingDisk.has(socket)) return;
      waitingDisk.add(socket);
      setTimeout(() => { waitingDisk.delete(socket); sendDisk(socket); }, 50).unref();
    };
    /** D76. The root-owned disk's status goes to every profile's clients live, without a snapshot refresh; unchanged status is not resent. */
    const publishDisk = () => {
      const text = virtualDisk ? JSON.stringify({ type: "disk", disk: virtualDisk.status() }) : "";
      if (!text || text === publishedDisk) return;
      publishedDisk = text;
      for (const socket of authenticated.keys()) sendDisk(socket);
    };
    const changed = (profileId: string, events: StoredEvent[]) => {
      application?.settingsFile?.noticed(profileId, events);
      phone?.publish(profileId, events);
      for (const [socket, scope] of authenticated) {
        if (profileId === GLOBAL_PROFILE_ID) { send(socket, { type: "invalidate" }); continue; }
        if (profileId !== scope) continue;
        if (events.length) { for (const event of events) if (event.profile_id === scope) send(socket, { type: "event", event }); }
        else send(socket, { type: "invalidate" });
      }
    };
    let diskProfiles: ProfileRuntime | undefined;
    const disk = virtualDisk = new VirtualDiskRuntime(store.view(GLOBAL_PROFILE_ID), resourceBase, {
      changed: () => { changed(GLOBAL_PROFILE_ID, []); publishDisk(); for (const controller of diskProfiles?.loaded() ?? []) controller.wake(); },
      usage: () => publishDisk(),
      reclaim: async (diskId, enough) => {
        const runtime = diskProfiles;
        if (!runtime) return;
        for (const profile of runtime.catalog().profiles.filter((profile) => profile.status === "ready")) {
          const managed = (await runtime.control(profile.id)).platform.managed;
          for (const id of managed.diskParkCandidates(diskId)) {
            if (enough()) return;
            await managed.park(id, "disk-pressure");
          }
        }
      },
      owners: (diskId) => diskProfiles?.loaded().flatMap((controller) => controller.platform.managed.diskOwners(diskId)) ?? [],
      worktrees: (diskId) => diskProfiles?.diskWorktrees(diskId) ?? 0,
    }, options.virtualDisk);
    await disk.initialize();
    profiles = new ProfileRuntime(store, resourceBase, {
      controller: (view, stateDir, profileHooks) => {
        const scopedPlatform = options.profiles?.platform?.(view.profileId) ?? (view.profileId === PROFILE_ID ? options.platform : {
          mcpWorkerPath: options.platform?.mcpWorkerPath,
          speech: { executable: options.platform?.speech?.executable, transcribeHost: options.platform?.speech?.transcribeHost, transcribeLibrary: options.platform?.speech?.transcribeLibrary },
        });
        const platform = { ...scopedPlatform, mcpWorkerPath: scopedPlatform?.mcpWorkerPath ?? options.platform?.mcpWorkerPath,
          sandbox: { ...scopedPlatform?.sandbox, distribution: scopedPlatform?.sandbox?.distribution ?? nativeDistribution },
          speech: { ...scopedPlatform?.speech, executable: scopedPlatform?.speech?.executable ?? options.platform?.speech?.executable,
            transcribeHost: scopedPlatform?.speech?.transcribeHost ?? options.platform?.speech?.transcribeHost,
            transcribeLibrary: scopedPlatform?.speech?.transcribeLibrary ?? options.platform?.speech?.transcribeLibrary } };
        const provider = options.profiles?.provider?.(view.profileId) ?? (view.profileId === PROFILE_ID ? options.provider : undefined);
        const model = platform?.speech?.model;
        const officialSpeech = !model || model.id === NEMOTRON_MODEL.id && model.revision === NEMOTRON_MODEL.revision && model.sha256 === NEMOTRON_MODEL.sha256;
        return new ControlPlane(view, provider, options.workerPath, {
          ...platform, stateDir, profileHooks, virtualDisk: disk,
          external: { ...platform?.external, clients: platform?.external?.clients ??
            (() => [...authenticated.values()].filter((profileId) => profileId === view.profileId).length + (phone?.connected(view.profileId) ?? 0)),
            phones: platform?.external?.phones ?? (() => phone?.notifies(view.profileId) ?? false) },
          cache: { ...platform?.cache, cacheDirectory: platform?.cache?.cacheDirectory ?? join(resourceBase, "dependency-cache") },
          speech: { ...platform?.speech, modelDirectory: platform?.speech?.modelDirectory ?? (officialSpeech ? join(resourceBase, "speech-models") : undefined),
            managedModelDirectory: platform?.speech?.modelDirectory === undefined ? true : platform.speech.managedModelDirectory },
        }, () => commandEnvironment.promise);
      },
      changed,
    });
    diskProfiles = profiles;
    const cleanInstall = !profiles.catalog().profiles.length && store.historyHealth().events === 0;
    controller = await profiles.initialize();
    const control = controller;
    const rootProfiles = profiles;
    let quiescing: Promise<void> | undefined;
    const ready = (profileId: string) => rootProfiles.catalog().profiles.some((profile) => profile.id === profileId && profile.status === "ready");
    const pendingCommands = new Map<string, { digest: string; result: Promise<CommandResult> }>();
    const readReceipt = async (command: CommandEnvelope): Promise<{ status: "committed"; result: CommandResult } | { status: "pending" | "unknown" }> => {
      const profileId = command.profileId, control = await rootProfiles.control(profileId);
      const result = isApplicationCommand(command.command) ? rootApplication.receipt(command) :
        isProfileCommand(command.command) ? rootProfiles.receipt(command) : control.store.receipt(command.id, digest(JSON.stringify(command.command)));
      if (result !== undefined) return { status: "committed", result };
      const pending = pendingCommands.get(`${profileId}:${command.id}`);
      if (pending && pending.digest !== digest(JSON.stringify(command.command))) throw new MoguriError("idempotency_conflict", "The pending command has different original arguments.", 409);
      return { status: pending ? "pending" : "unknown" };
    };
    phone = new PhoneGateway(store.view(GLOBAL_PROFILE_ID), {
      profileReady: ready,
      snapshot: (profileId) => rootProfiles.snapshot(profileId),
      events: async (profileId, after) => (await rootProfiles.control(profileId)).events(after),
      execute: (envelope) => executeCommand(envelope),
      receipt: readReceipt,
      query: async (profileId, query, signal) => (await rootProfiles.control(profileId)).platform.query(query, AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(queryTimeoutMs(query.type))])),
      terminalInput: async (profileId, input) => (await rootProfiles.control(profileId)).platform.sessions.input(input),
      startup: async (profileId, projectId, overrides) => (await rootProfiles.control(profileId)).assertStartup(projectId, overrides),
    }, () => changed(GLOBAL_PROFILE_ID, []), options.phone);
    const phoneGateway = phone;
    const keyId = store.db.prepare("SELECT value FROM retention_metadata WHERE id='key_id'").get()?.value;
    const hosts = pairedHosts = new PairedHosts(store.view(GLOBAL_PROFILE_ID), () => changed(GLOBAL_PROFILE_ID, []),
      { ...options.pairedHosts, vault: options.pairedHosts?.vault ?? new McpKeychain(`dev.moguri.application.hosts.${String(keyId)}`) });
    const access = hostAccess = new HostAccess(store.view(GLOBAL_PROFILE_ID), {
      profileReady: ready,
      request: (request, response, client) => respond(request, response, client),
      upgrade: (request, socket, head) => websockets.handleUpgrade(request, socket, head, (ws) => accept(ws, async (auth) => {
        const profileId = auth.profileId ?? PROFILE_ID;
        access.socket(ws, request, auth.token, profileId);
        return profileId;
      })),
    }, () => changed(GLOBAL_PROFILE_ID, []), options.hostAccess);
    application = new ApplicationRuntime(store, () => changed(GLOBAL_PROFILE_ID, []), {
      resourceBase, storage, updates: options.updates, facts: () => rootProfiles.maintenanceFacts(), disk, phone: phoneGateway, hostAccess: access, pairedHosts: hosts, configHome: options.configHome,
      quiesce: () => { quiescing ??= rootProfiles.close({ preserveTerminals: true }); void quiescing.catch((error: unknown) => console.error("Relocation quiescence is unconfirmed:", error instanceof Error ? error.message : "owned profile cleanup failed")); },
    });
    const rootApplication = application;
    await rootApplication.updates.initialize();
    const performCommand = async (envelope: CommandEnvelope, owner?: CommandOwner): Promise<CommandResult> => {
      if (owner && owner.profileId !== envelope.profileId) throw new MoguriError("command_profile", "The queued command cannot change its immutable owning profile.", 403);
      owner?.guard();
      if (isApplicationCommand(envelope.command)) {
        if (!rootProfiles.catalog().profiles.some((profile) => profile.id === envelope.profileId && profile.status === "ready")) throw new MoguriError("profile_missing", "Choose an actual ready profile before changing application configuration.", 404);
        return rootApplication.dispatch(envelope, envelope.command);
      }
      if (isProfileCommand(envelope.command)) return rootProfiles.dispatch(envelope, envelope.command);
      return (await rootProfiles.control(envelope.profileId)).dispatch(envelope, owner);
    };
    const executeCommand = (envelope: CommandEnvelope, owner?: CommandOwner): Promise<CommandResult> => {
      const key = `${envelope.profileId}:${envelope.id}`, hash = digest(JSON.stringify(envelope.command)), pending = pendingCommands.get(key);
      if (pending) {
        if (pending.digest !== hash) return Promise.reject(new MoguriError("idempotency_conflict", "This pending command has different original arguments.", 409));
        return pending.result;
      }
      const result = performCommand(envelope, owner).finally(() => pendingCommands.delete(key));
      pendingCommands.set(key, { digest: hash, result }); return result;
    };
    const settingsFile = rootApplication.settingsFile = new SettingsFileRuntime(store.view(GLOBAL_PROFILE_ID), options.configHome, {
      catalog: () => rootProfiles.catalog(), application: () => rootApplication.configuration(), material: (profileId) => rootProfiles.settingsMaterial(profileId),
      snapshot: (profileId) => rootProfiles.snapshot(profileId), createProfile: (name, color) => rootProfiles.createReady(name, color),
      execute: (profileId, command) => executeCommand({ id: randomUUID(), profileId, command }), changed: () => changed(GLOBAL_PROFILE_ID, []),
    });
    await settingsFile.start(cleanInstall);
    rootApplication.instructions.follow(rootApplication.configuration().values.instructionsSource ?? null);
    const executeQuery = async (profileId: string, query: PlatformQuery, signal: AbortSignal, owner?: CommandOwner): Promise<PlatformResponse> => {
      if (owner && owner.profileId !== profileId) throw new MoguriError("command_profile", "The queued read cannot inherit another profile.", 403);
      owner?.guard(); signal.throwIfAborted();
      let result: PlatformResponse;
      if (isApplicationQuery(query)) {
        if (!rootProfiles.catalog().profiles.some((profile) => profile.id === profileId && profile.status === "ready")) throw new MoguriError("profile_missing", "Choose an actual ready profile before reading application configuration.", 404);
        result = isUpdateQuery(query) ? await rootApplication.updateQuery(query) :
          query.type === "application.storage.status" ? { type: query.type, storage: rootApplication.storage.status() } :
          query.type === "application.storage.preview" ? { type: query.type, review: await rootApplication.storage.preview(query.path) } :
          query.type === "application.virtual_disk.status" ? { type: query.type, disk: disk.status() } :
          query.type === "application.instructions.status" ? { type: query.type, instructions: await rootApplication.instructions.status() } :
          query.type === "application.settings.status" ? { type: query.type, settings: await settingsFile.status() } :
          query.type === "application.settings.export" ? { type: query.type, export: settingsFile.export() } :
          query.type === "application.settings.preview" ? { type: query.type, preview: await settingsFile.preview(query.path) } :
          query.type === "application.phone.status" ? { type: query.type, gateway: phoneGateway.status(profileId) } :
          query.type === "application.host_access.status" ? { type: query.type, access: access.status(profileId) } :
          query.type === "application.hosts.status" ? { type: query.type, hosts: await hosts.status(query.check) } :
          { type: query.type, configuration: rootApplication.configuration() };
      } else if (isProfileQuery(query)) {
        if (!rootProfiles.catalog().profiles.some((profile) => profile.id === profileId && profile.status === "ready")) throw new MoguriError("profile_missing", "This profile is missing/unready. No registry fallback was used.", 404);
        result = { type: query.type, catalog: rootProfiles.catalog() };
      } else if (query.type === "model.readiness" && query.runtimeReviewId) {
        result = await (await rootProfiles.control(profileId)).inspectReviewedRuntime(query, signal);
      } else result = await (await rootProfiles.control(profileId)).platform.query(query, signal);
      signal.throwIfAborted(); owner?.guard(); return result;
    };
    const token = randomBytes(32).toString("hex");
    let closeRuntime!: (options?: RuntimeCloseOptions, preserveInstaller?: boolean) => Promise<void>;
    let lifecycle: { action: "stop" | "restart"; status: "stopping" | "unconfirmed"; diagnostic: string | null } | null = null;
    const activeQueries = new Map<string, AbortController>(), cancelledQueries = new Map<string, number>();
    const pruneQueries = () => { for (const [key, expires] of cancelledQueries) if (expires <= Date.now()) cancelledQueries.delete(key); };
    let expectedHost = "";
    const acceptable = (request: IncomingMessage) => request.headers.host === expectedHost &&
      (request.headers.origin === undefined || request.headers.origin === "moguri://app");
    const responsiveness = new LoopDelay();
    const respond = (request: IncomingMessage, response: ServerResponse, client?: HostClient) => {
      const began = performance.now();
      const json = (value: unknown) => {
        const body = JSON.stringify(value);
        response.setHeader("Server-Timing", `moguri-service;dur=${(performance.now() - began).toFixed(3)}${responsiveness.timing("service")}`);
        response.end(body);
      };
      let context = "";
      const handle = async () => {
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        // A paired computer was authenticated by its own listener.
        if (!client) {
          if (!acceptable(request)) throw new MoguriError("origin_denied", "Host or Origin is not an authorized Moguri client.", 403);
          if (!tokenMatches(request.headers.authorization, `Bearer ${token}`)) throw new MoguriError("unauthorized", "A valid local connection token is required.", 401);
          const relayed = HOST_ROUTE.exec(request.url ?? "");
          if (relayed) { await hosts.forward(relayed[1]!, relayed[2]!, request, response); return; }
        }
        if (request.url === "/v1/health" && request.method === "GET") { json({ protocolVersion: PROTOCOL_VERSION, pid: process.pid, lifecycle }); return; }
        const suppliedProfile = request.headers["x-moguri-profile"];
        const profileId = suppliedProfile === undefined ? PROFILE_ID : typeof suppliedProfile === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(suppliedProfile) ? suppliedProfile : null;
        if (!profileId || profileId === GLOBAL_PROFILE_ID) throw new MoguriError("profile_scope", "Choose one explicit user profile. No Default fallback was used.", 403);
        if (request.url === "/v1/snapshot" && request.method === "GET") { json(await rootProfiles.snapshot(profileId)); return; }
        if (!["/v1/commands", "/v1/command-receipt", "/v1/query", "/v1/query-cancel", "/v1/terminal", "/v1/voice", "/v1/lifecycle", "/v1/application"].includes(request.url ?? "") || request.method !== "POST") throw new MoguriError("not_found", "Unknown protocol route.", 404);
        if (client && ["/v1/voice", "/v1/lifecycle", "/v1/application"].includes(request.url ?? "")) throw new MoguriError("host_scope", "This can only be done on the host itself.", 403);
        if (!request.headers["content-type"]?.startsWith("application/json")) throw new MoguriError("content_type", "Commands require application/json.", 415);
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request) {
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += data.length;
          if (bytes > 16 * 1024 * 1024) throw new MoguriError("body_limit", "Command body exceeds 16 MiB.", 413);
          chunks.push(data);
        }
        let body: unknown;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new MoguriError("invalid_json", "Command body is not valid JSON."); }
        if (client) {
          // Scope comes before the schema, so something out of scope never gets feedback about its shape.
          const value = !isRecord(body) ? null : request.url === "/v1/query" ? body : ["/v1/commands", "/v1/command-receipt"].includes(request.url ?? "") ? body.command : null;
          const violation = isRecord(value) && typeof value.type === "string" ? hostScopeViolation({ type: value.type }) : null;
          if (violation) throw new MoguriError("host_scope", violation, 403);
        }
        if (request.url === "/v1/voice") {
          json(await (await rootProfiles.control(profileId)).platform.captureVoice(parse(SpeechCaptureRequestSchema, body))); return;
        }
        if (request.url === "/v1/application") {
          if (!rootProfiles.catalog().profiles.some((profile) => profile.id === profileId && profile.status === "ready")) throw new MoguriError("profile_missing", "Choose an actual ready profile before reviewing whole-store maintenance.", 404);
          if (isRecord(body) && body.action === "update-install") {
            // A client that disconnects before the reply is written will never confirm this install: its unarmed installer is cancelled and the install recorded as failed.
            const lost = new AbortController(), replyLost = () => { if (!response.writableFinished) lost.abort(); };
            response.once("close", replyLost);
            const accepted = await rootApplication.updates.prepareInstallation(parse(UpdateInstallRequestSchema, body), profileId, lost.signal);
            if (lost.signal.aborted) { await rootApplication.updates.abandonInstallation(accepted.id); return; }
            response.off("close", replyLost);
            response.once("close", () => { if (!response.writableFinished) void rootApplication.updates.abandonInstallation(accepted.id); });
            response.once("finish", () => {
              void (async () => {
                try { await closeRuntime({ preserveTerminals: true }, true); await rootApplication.updates.armInstallation(); }
                catch (error) { console.error("The original update shutdown/installer arm is unconfirmed:", error instanceof Error ? error.message : "inspect retained journal and backup"); }
              })();
            });
            json({ ...accepted, accepted: true }); return;
          }
          const accepted = await rootApplication.storage.begin(parse(StorageMoveRequestSchema, body));
          response.once("finish", () => {
            void (async () => {
              try { await closeRuntime({ preserveTerminals: true }); await rootApplication.storage.copyAfterClose(); }
              catch (error) {
                await rootApplication.storage.failed(error);
                console.error("Moguri store relocation is partial:", error instanceof Error ? error.message : "the original encrypted source and destination were retained");
              }
            })().catch((error: unknown) => console.error("Relocation diagnostic persistence is unconfirmed:", error instanceof Error ? error.message : "inspect original locator and source"));
          });
          json({ ...accepted, accepted: true }); return;
        }
        if (request.url === "/v1/lifecycle") {
          const requested = parse(Type.Object({ action: Type.Union([Type.Literal("stop"), Type.Literal("restart")]) }, { additionalProperties: false }), body);
          if (lifecycle && lifecycle.action !== requested.action) throw new MoguriError("lifecycle_conflict", "A different explicit lifecycle operation is stopping or has unconfirmed cleanup. Retry that original action; no opposite terminal action was accepted.", 409);
          lifecycle = { action: requested.action, status: "stopping", diagnostic: null };
          response.once("finish", () => {
            void closeRuntime({ preserveTerminals: requested.action === "restart" }).catch((error: unknown) => {
              console.error("Moguri lifecycle shutdown is unconfirmed:", error instanceof MoguriError ? error.code : "service_shutdown");
            });
          });
          json({ accepted: true, pid: process.pid, protocolVersion: PROTOCOL_VERSION }); return;
        }
        if (request.url === "/v1/terminal") {
          await (await rootProfiles.control(profileId)).platform.sessions.input(parse(TerminalInputSchema, body));
          json({ accepted: true }); return;
        }
        if (request.url === "/v1/query-cancel") {
          const { requestId } = parse(QueryCancellationSchema, body), key = `${profileId}:${requestId}`;
          pruneQueries();
          if (!cancelledQueries.has(key) && cancelledQueries.size >= 1024) throw new MoguriError("query_capacity", "Too many recent query cancellations. Wait for their short-lived markers to expire.", 429);
          cancelledQueries.set(key, Date.now() + 30_000);
          activeQueries.get(key)?.abort(queryCancelled());
          json({ requested: true }); return;
        }
        if (request.url === "/v1/query") {
          const query = parse(QuerySchema, body);
          context = failureContext(query);
          const abort = new AbortController();
          const deadlineMs = queryTimeoutMs(query.type);
          const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(deadlineMs)]);
          const requestId = request.headers["x-moguri-query-id"];
          if (requestId !== undefined && (typeof requestId !== "string" || !new RegExp(QUERY_ID_PATTERN).test(requestId))) throw new MoguriError("query_identity", "Use one exact UUID for this cancellable query.");
          const key = requestId ? `${profileId}:${requestId}` : null;
          if (key) {
            pruneQueries();
            if (cancelledQueries.has(key)) throw queryCancelled();
            if (activeQueries.has(key)) throw new MoguriError("query_identity", "This exact query is already active. No second source read was started.", 409);
            if (activeQueries.size >= 1024) throw new MoguriError("query_capacity", "Too many active cancellable queries. Finish or cancel existing reads first.", 429);
            activeQueries.set(key, abort);
          }
          const disconnected = () => { if (!response.writableEnded) abort.abort(queryCancelled()); };
          response.once("close", disconnected);
          try {
            abort.signal.throwIfAborted();
            const result = await new Promise<PlatformResponse>((resolve, reject) => {
              const cancelled = () => reject(signal.reason);
              signal.addEventListener("abort", cancelled, { once: true });
              void executeQuery(profileId, query, signal).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled));
              if (signal.aborted) cancelled();
            });
            if (!response.destroyed) json(result);
          } catch (error) {
            if (signal.aborted && !abort.signal.aborted) throw new MoguriError("query_timeout", `This source read reached its ${Math.round(deadlineMs / 1000)}-second service deadline. No state was changed or original tool replayed. Inspect the selected source before explicitly reading again.`, 504);
            throw error;
          } finally { response.off("close", disconnected); if (key) activeQueries.delete(key); }
          return;
        }
        const command = parse(CommandSchema, body);
        context = failureContext(command.command);
        if (command.profileId !== profileId) throw new MoguriError("profile_scope", "Request scope and command profile differ. No foreign receipt or effect was used.", 403);
        if (request.url === "/v1/command-receipt") { json(await readReceipt(command)); return; }
        if (client && (await readReceipt(command)).status === "unknown") access.admit(client, command);
        json(await executeCommand(command));
      };
      void handle().catch((caught: unknown) => {
        const error = missingPathError(caught);
        const known = error instanceof MoguriError;
        if (!known || error.code === "path_missing") console.error("Moguri command failed:", error instanceof Error && "code" in error ? error.code : "internal_error", context);
        if (response.destroyed) return;
        response.statusCode = known ? error.status : 500;
        if (response.headersSent) { response.destroy(); return; }
        json({ error: { code: known ? error.code : "internal_error", message: known ? error.message : "The operation failed. Check local paths, permissions and service diagnostics; no success was recorded." } });
      });
    };
    const server = createServer((request, response) => respond(request, response));
    const websockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    let socketsClosed = false, serverClosed = false;
    const closeServer = async () => {
      responsiveness.close();
      await phone?.close();
      await hostAccess?.close();
      pairedHosts?.close();
      if (!socketsClosed) {
        for (const socket of websockets.clients) socket.terminate();
        await new Promise<void>((resolve) => websockets.close(() => resolve()));
        socketsClosed = true;
      }
      if (!serverClosed) {
        if (server.listening) await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
        serverClosed = true;
      }
    };
    closeEndpoints = closeServer;
    server.on("upgrade", (request, socket, head) => {
      const relayed = HOST_ROUTE.exec(request.url ?? "");
      if (!acceptable(request) || (relayed ? relayed[2] : request.url) !== "/v1/events") { socket.destroy(); return; }
      websockets.handleUpgrade(request, socket, head, (ws) => accept(ws, async (auth) => {
        if (!tokenMatches(auth.token, token)) throw new Error("Authentication failed.");
        const profileId = auth.profileId ?? PROFILE_ID;
        if (!relayed) return profileId;
        await hosts.link(relayed[1]!, ws, profileId, auth.after);
        return null;
      }));
    });
    /** `admit` checks the first frame and names the profile to follow, or null when another host's stream was joined instead. */
    const accept = (socket: WebSocket, admit: (auth: Static<typeof authenticateSchema>) => Promise<string | null>) => {
      let relaying = false;
      const timer = setTimeout(() => socket.close(1008, "Authentication required."), 5000);
      socket.on("error", () => { console.error("Moguri event connection failed."); });
      socket.on("message", (data) => {
        if (relaying || authenticated.has(socket) || authenticating.has(socket)) { socket.close(1008, "Unexpected client event."); return; }
        authenticating.add(socket);
        void (async () => {
          try {
            const auth = parse(authenticateSchema, JSON.parse(data.toString()));
            const profileId = await admit(auth);
            if (profileId === null) { relaying = true; clearTimeout(timer); return; }
            const scoped = await rootProfiles.control(profileId);
            if (socket.readyState !== WebSocket.OPEN) return;
            clearTimeout(timer);
            for (const event of scoped.events(auth.after)) send(socket, { type: "event", event });
            authenticated.set(socket, profileId);
            // The disk status rides in `ready`: a separate frame right behind a large snapshot would trip the backpressure close.
            send(socket, { type: "ready", snapshot: await rootProfiles.snapshot(profileId), ...(virtualDisk ? { disk: virtualDisk.status() } : {}) });
          } catch { socket.close(1008, "Authentication, profile or protocol negotiation failed."); }
          finally { authenticating.delete(socket); }
        })();
      });
      socket.on("close", () => { clearTimeout(timer); authenticated.delete(socket); });
    };
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Loopback binding failed.");
    expectedHost = `127.0.0.1:${address.port}`;
    const connection: Connection = { protocolVersion: PROTOCOL_VERSION, baseUrl: `http://${expectedHost}`, wsUrl: `ws://${expectedHost}/v1/events`, token, pid: process.pid, storeId: digest(retention.id) };
    const pendingConnection = join(options.stateDir, `connection-${process.pid}.tmp`);
    await writePrivate(pendingConnection, JSON.stringify(connection));
    const ownedConnection = await readPrivateServiceFile(pendingConnection);
    pendingConnectionFile = { path: pendingConnection, original: ownedConnection };
    let closeTask: Promise<void> | undefined;
    let lockClosed = false;
    closeRuntime = (options: RuntimeCloseOptions = {}, preserveInstaller = false) => {
      if (closeTask) return closeTask;
      const action = options.preserveTerminals ? "restart" : "stop";
      if (lifecycle && lifecycle.action !== action) return Promise.reject(new MoguriError("lifecycle_conflict", "Original lifecycle cleanup is unconfirmed. Retry the same action; terminal preservation cannot change after cleanup started.", 409));
      lifecycle = { action, status: "stopping", diagnostic: null };
      closeTask ??= (async () => {
        // Fence owned admission before the first await; registry I/O must not release pending opens.
        const nativeClosing = rootApplication.close(preserveInstaller), ownersClosing = rootProfiles.close(options);
        await Promise.all([nativeClosing, ownersClosing]);
        await assertOwnedServiceFile(lockPath, ownedLock);
        await assertOwnedServiceFile(connectionPath, ownedConnection, true);
        await closeServer();
        if (store!.db.isOpen) store!.close();
        await releaseIdentity?.();
        releaseIdentity = undefined;
        await assertOwnedServiceFile(lockPath, ownedLock);
        await removeOwnedServiceFile(connectionPath, ownedConnection, true);
        if (!lockClosed) { await lock.close(); lockClosed = true; }
        await removeOwnedServiceFile(lockPath, ownedLock);
      })().catch((error: unknown) => {
        lifecycle = { action: options.preserveTerminals ? "restart" : "stop", status: "unconfirmed",
          diagnostic: "Shutdown did not complete. The registry and writer lock remain; restore the explicit terminal backend or inspect its processes, then retry lifecycle cleanup." };
        closeTask = undefined; throw error;
      });
      return closeTask;
    };
    await replaceFile(pendingConnection, connectionPath);
    publishedConnection = ownedConnection; pendingConnectionFile = undefined;
    await assertOwnedServiceFile(connectionPath, ownedConnection);
    await phoneGateway.start();
    await access.start();
    commandEnvironment.resolve({ connection, command: executeCommand, query: (profileId, query, owner, signal) => executeQuery(profileId, query, signal, owner) });
    try {
      const health = startupHealth(store.historyHealth(), Date.now() - startedAt);
      console.error(health.info);
      if (health.warning) console.error(health.warning);
    } catch (error) { console.error("Startup health could not be read:", error instanceof Error ? error.message : "unknown error"); }
    return {
      connection, controller: control, store, profiles: rootProfiles, application: rootApplication, virtualDisk: disk,
      close: closeRuntime,
    };
  } catch (error) {
    commandEnvironment.reject(error);
    try {
      const nativeClosing = application ? application.close() : virtualDisk?.close(), ownersClosing = profiles ? profiles.close({ preserveTerminals: true }) : controller?.close({ preserveTerminals: true });
      await Promise.all([nativeClosing, ownersClosing]);
      await closeEndpoints?.();
      if (store?.db.isOpen) store.close();
      await releaseIdentity?.();
      if (publishedConnection) await removeOwnedServiceFile(connectionPath, publishedConnection, true);
      if (pendingConnectionFile) await removeOwnedServiceFile(pendingConnectionFile.path, pendingConnectionFile.original);
      await lock.close();
      await removeOwnedServiceFile(lockPath, ownedLock);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `Moguri startup failed (${error instanceof Error ? error.message : "unknown startup error"}) and original cleanup is unconfirmed. Preserve the registry/lock and inspect the service log; no replacement was authorized.`);
    }
    throw error;
  }
}
async function writePrivate(path: string, contents: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
}
