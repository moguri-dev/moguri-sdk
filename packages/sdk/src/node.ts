import { fileURLToPath } from "node:url";
import { ensureConnection as ensureTransportConnection, readAuthenticatedServiceHealth, readConnection, readPrivateConnection, reviewServiceStartup, serviceUpgradeReview, ServiceHealthTimeout, ServiceProtocolMismatch, ServiceStartupUnconfirmed, stateDirectory, verifyServiceInstallation, waitForStartupService, type ServiceStartupReview, type ServiceUpgradeReview } from "../../client/src/node.ts";
import type { ServiceOptions } from "../../../apps/service/src/server.ts";
import { MoguriSdk } from "./index.ts";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { lstat, mkdir, open, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isRecord, MoguriError, PROFILE_ID, PROTOCOL_VERSION, type ArtifactExport, type Connection, type HostAccessStatus, type RuntimeCloseOptions, type SkillSource } from "../../protocol/src/index.ts";
import { writeArtifactExport } from "../../../apps/service/src/artifact-export.ts";
import type { SecretVault } from "../../../apps/service/src/gateway.ts";
import type { PlatformOptions } from "../../../apps/service/src/platform.ts";
import type { ProviderAdapter } from "../../../apps/service/src/provider.ts";
import { MAX_NOTIFICATION_AUDIO_BYTES, validateNotificationWav } from "../../protocol/src/notification-sounds.ts";
import { missingServiceFile, ServiceFileDisappeared } from "../../client/src/service-files.ts";
import { makePrivateDirectory, openNoFollow } from "../../client/src/private-files.ts";

export { readConnection, stateDirectory };
export function globalSkillSources(home = homedir()): Array<Extract<SkillSource, { kind: "local" }>> {
  if (!isAbsolute(home) || /[\0\r\n]/.test(home)) throw new Error("Global skill presets need an explicit absolute home directory without control characters.");
  return [
    { id: "global-agents", name: "Global agent skills", kind: "local", path: join(home, ".agents", "skills"), enabled: false },
    { id: "global-moguri", name: "Global Moguri skills", kind: "local", path: join(home, ".moguri", "skills"), enabled: false },
  ];
}
/** Creates only an exact global preset folder the user just chose, never an arbitrary path. */
export async function createGlobalSkillFolder(id: string, home = homedir()) {
  const preset = globalSkillSources(home).find((source) => source.id === id);
  if (!preset) throw new Error("Unknown global skill folder. No folder was created.");
  await mkdir(preset.path, { recursive: true });
  if (!(await stat(preset.path)).isDirectory()) throw new Error(`${preset.path} exists but is not a folder.`);
  return preset;
}
export { ServiceProtocolMismatch, type ServiceUpgradeReview };
export { reviewServiceStartup, ServiceStartupUnconfirmed, waitForStartupService, type ServiceStartupReview };
export class ServiceUpgradeCancelled extends Error {
  constructor() { super("Service upgrade was declined. The original service, state and user terminals were left unchanged."); this.name = "ServiceUpgradeCancelled"; }
}
export { readDefaultStateLocation, readStateLocation, stateLocationDirectory, waitForStorageRelocation } from "../../client/src/state-location.ts";
export { desktopSession } from "../../client/src/host-environment.ts";
export { waitForUpdateInstallArm } from "../../../apps/service/src/update-installation.ts";
export { LoopDelay } from "../../../apps/service/src/loop-delay.ts";
const source = import.meta.url.endsWith(".ts");
const worker = (name: string) => fileURLToPath(new URL(source ? `../../../apps/service/src/${name}.ts` : `../${name}.mjs`, import.meta.url));
export async function ensureConnection(options: Parameters<typeof ensureTransportConnection>[0] & {
  confirmUpgrade?: (review: ServiceUpgradeReview) => Promise<boolean>;
} = {}): Promise<Connection> {
  const { confirmUpgrade, ...transport } = options;
  const selected = { ...transport, servicePath: transport.servicePath ?? sdkServicePath() };
  try { return await ensureTransportConnection(selected); }
  catch (error) {
    if (!(error instanceof ServiceProtocolMismatch) || !error.review.canRestart || !confirmUpgrade) throw error;
    if (!await confirmUpgrade(structuredClone(error.review))) throw new ServiceUpgradeCancelled();
    return restartMoguriService({ ...selected, stateDir: error.review.stateDir }, error.review);
  }
}
export async function restartMoguriService(options: Parameters<typeof ensureTransportConnection>[0] & { expectedConnection?: Connection } = {}, expected?: ServiceUpgradeReview): Promise<Connection> {
  const { expectedConnection, ...transport } = options;
  const stateDir = transport.stateDir ?? stateDirectory();
  const selected = { ...transport, stateDir, servicePath: transport.servicePath ?? sdkServicePath(),
    explicitStateDir: transport.explicitStateDir ?? Boolean(transport.stateDir || process.env.MOGURI_STATE_DIR && process.env.MOGURI_STATE_DIR_EXPLICIT !== "0") };
  await verifyServiceInstallation(selected);
  await stopMoguriService(stateDir, { preserveTerminals: true, ...(expectedConnection ? { expectedConnection } : {}) }, expected);
  return ensureTransportConnection(selected);
}
/**
 * Where an embedded runtime keeps credentials and its store key. `os-keychain` (the default) is durable and shared by every Moguri
 * runtime of this OS user. `memory` never opens the OS keychain: the store key and every credential die with the process, so the
 * state directory must be new each time.
 */
export type RuntimeSecrets = "os-keychain" | "memory";
const MEMORY_STATE_MARKER = "memory-secrets";
function memoryVault(): SecretVault {
  const values = new Map<string, string>();
  return { read: async (id) => values.get(id) ?? null, write: async (id, value) => { values.set(id, value); }, remove: async (id) => { values.delete(id); } };
}
function signedOutProvider(): ProviderAdapter {
  const unavailable = () => new MoguriError("provider_secrets", "GitHub Copilot sign-in stores its credential in the OS keychain, and this runtime was started with secrets: \"memory\". Configure an endpoint in settings.localModels or a hosted provider key, or start the runtime with the default OS keychain secrets.", 409);
  const provider: ProviderAdapter = {
    state: { status: "disconnected", models: [], login: null, diagnostic: null }, onChange: () => {},
    refresh: async () => provider.onChange(), login: () => { throw unavailable(); }, cancel: async () => {}, logout: async () => {},
    prepare: async () => { throw unavailable(); },
  };
  return provider;
}
/** Fills every secret backend the service would otherwise open in the OS keychain; explicitly configured backends are kept. */
function memoryPlatform(configured: PlatformOptions, vault: (namespace: string) => SecretVault): PlatformOptions {
  return {
    ...configured, vault: configured.vault ?? vault("mcp"),
    models: { ...configured.models, vault: configured.models?.vault ?? vault("models") },
    remote: { ...configured.remote, vault: configured.remote?.vault ?? vault("remote-runs"), modelsVault: configured.remote?.modelsVault ?? vault("remote-models") },
    sandbox: { ...configured.sandbox, vault: configured.sandbox?.vault ?? vault("sandbox-runs") },
    terminal: { ...configured.terminal, vault: configured.terminal?.vault ?? vault("terminal-owners") },
    telemetry: { ...configured.telemetry, vault: configured.telemetry?.vault ?? vault("telemetry") },
    integrations: { ...configured.integrations, vault: configured.integrations?.vault ?? vault("integrations") },
    cache: { ...configured.cache, vault: configured.cache?.vault ?? vault("dependency-cache") },
  };
}
export async function createRuntime(options: ServiceOptions & { secrets?: RuntimeSecrets }) {
  const { secrets = "os-keychain", ...service } = options;
  if (secrets !== "os-keychain" && secrets !== "memory") throw new Error(`Unknown runtime secrets "${String(secrets)}". Use "os-keychain" (the default) or "memory".`);
  const runtime: typeof import("../../../apps/service/src/server.ts") = await import(new URL(source ? "../../../apps/service/src/server.ts" : "../runtime.mjs", import.meta.url).href);
  const profilePlatform = service.profiles?.platform;
  const platform = (configured: PlatformOptions | undefined): PlatformOptions => ({
    ...configured, mcpWorkerPath: configured?.mcpWorkerPath ?? worker("mcp-worker"),
    terminal: { ...configured?.terminal, brokerPath: configured?.terminal?.brokerPath ?? worker("terminal-broker") },
    speech: { ...configured?.speech, executable: configured?.speech?.executable ?? fileURLToPath(new URL(source ? "../../../.native/speech/bin/nemo-speech" : "../native/speech/bin/nemo-speech", import.meta.url)) },
  });
  const started = { ...service, workerPath: service.workerPath ?? worker("worker"), platform: platform(service.platform) };
  const marker = join(service.stateDir, MEMORY_STATE_MARKER);
  const exists = async (path: string) => {
    try { await lstat(path); return true; }
    catch (error) { if (!missingServiceFile(error)) throw error; return false; }
  };
  if (!service.retentionKey && (secrets === "memory" ? await exists(join(service.stateDir, "state.sqlite")) : await exists(marker))) {
    throw new Error(`${service.stateDir} holds Moguri state ${secrets === "memory" ? "already" : "written by a runtime with secrets: \"memory\""}. A runtime with secrets: "memory" generates a store key that is gone when its process exits, so its state cannot be opened again. Use a new state directory for each run, or start every runtime of a directory with the default OS keychain secrets to keep state between runs. No existing state was changed.`);
  }
  if (secrets === "os-keychain") {
    return runtime.startService({ ...started,
      ...(profilePlatform ? { profiles: { ...service.profiles, platform: (id: string) => platform(profilePlatform(id) ?? service.platform) } } : {}) });
  }
  const vaults = new Map<string, SecretVault>();
  const vault = (profileId: string) => (namespace: string) => {
    const key = `${profileId}.${namespace}`;
    if (!vaults.has(key)) vaults.set(key, memoryVault());
    return vaults.get(key)!;
  };
  const providers = new Map<string, ProviderAdapter>();
  await makePrivateDirectory(service.stateDir, { recursive: true });
  await (await open(marker, "a", 0o600)).close();
  return runtime.startService({ ...started, retentionKey: service.retentionKey ?? randomBytes(32),
    platform: memoryPlatform(started.platform, vault(PROFILE_ID)),
    pairedHosts: { ...service.pairedHosts, vault: service.pairedHosts?.vault ?? vault("application")("hosts") },
    ...(service.updates ? { updates: { ...service.updates, vault: service.updates.vault ?? vault("application")("updates") } } : {}),
    profiles: { ...service.profiles,
      provider: (id: string) => {
        const configured = service.profiles?.provider?.(id) ?? (id === PROFILE_ID ? service.provider : undefined);
        if (configured) return configured;
        if (!providers.has(id)) providers.set(id, signedOutProvider());
        return providers.get(id);
      },
      platform: (id: string) => memoryPlatform(platform(profilePlatform ? profilePlatform(id) ?? service.platform : id === PROFILE_ID ? service.platform : undefined), vault(id)) } });
}
export async function connectMoguri(options: { stateDir?: string; runtime?: string; autoStart?: boolean; profileId?: string; confirmUpgrade?: (review: ServiceUpgradeReview) => Promise<boolean> } = {}): Promise<MoguriSdk> {
  const stateDir = options.stateDir ?? stateDirectory();
  const connection = options.autoStart === false ? await readConnection(stateDir).catch((error: unknown) => {
    if (!missingServiceFile(error)) throw error;
    throw Object.assign(new Error(`No Moguri service is running for ${stateDir}. With autoStart: false nothing is started: first start a runtime for that directory (createRuntime({ stateDir }) in this process, or the app that owns it), or omit autoStart: false to start the shared service.`, { cause: error }), { code: "ENOENT" });
  }) : await ensureConnection({
    stateDir, explicitStateDir: Boolean(options.stateDir || process.env.MOGURI_STATE_DIR && process.env.MOGURI_STATE_DIR_EXPLICIT !== "0"),
    runtime: options.runtime, confirmUpgrade: options.confirmUpgrade, servicePath: sdkServicePath(),
  });
  return new MoguriSdk(connection, () => readConnection(stateDir), options.profileId).ready();
}
export interface MoguriHost { sdk: MoguriSdk; access: HostAccessStatus; pairing: { code: string; expiresAt: string } | null; /** Whether this call started the service, so that stopping belongs to the caller. */ started: boolean }
/**
 * D150. Makes this computer a host: finds or starts the service, turns on access for paired computers and, with `pair`, makes a one-time
 * code. It needs no window. `moguri serve` and `moguri-serve` are this function.
 */
export async function serveMoguri(options: { stateDir?: string; runtime?: string; profileId?: string; port?: number; pair?: boolean } = {}): Promise<MoguriHost> {
  const started = await serviceFilesAbsent(options.stateDir ?? stateDirectory());
  const sdk = await connectMoguri(options);
  try {
    const before = await sdk.application.hostAccess.status(), port = options.port ?? before.settings.port;
    if (!before.settings.enabled || before.settings.port !== port || !before.listening) await sdk.application.hostAccess.configure({ enabled: true, port }, before.revision);
    const access = await sdk.application.hostAccess.status();
    if (!access.listening) throw new Error(access.diagnostic ?? "The listener for other computers did not start. Read service.log in the state folder.");
    return { sdk, access, pairing: options.pair ? await sdk.application.hostAccess.pair() : null, started };
  } catch (error) {
    sdk.disconnect();
    if (started) await stopMoguriService(options.stateDir).catch((failure: unknown) => console.error("The service that was just started could not be stopped:", failure instanceof Error ? failure.message : "unknown error"));
    throw error;
  }
}
async function serviceFilesAbsent(stateDir: string): Promise<boolean> {
  for (const name of ["connection.json", "service.lock", "service.lock.recovery"]) {
    try { await lstat(join(stateDir, name)); return false; }
    catch (error) { if (!missingServiceFile(error)) throw error; }
  }
  return true;
}
// Windows retries a refused loopback connection for about two seconds before it reports it.
async function capturedServiceGone(stateDir: string, connection: Connection, acknowledged = false): Promise<boolean> {
  if (!await serviceFilesAbsent(stateDir)) return false;
  try {
    const response = await fetch(`${connection.baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${connection.token}` }, redirect: "error", signal: AbortSignal.timeout(process.platform === "win32" ? 6000 : 2000) });
    await response.body?.cancel();
    return false;
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof Error && "code" in error.cause && error.cause.code === "ECONNREFUSED") return serviceFilesAbsent(stateDir);
    if (acknowledged && (error instanceof Error && error.name === "TimeoutError" ||
      error instanceof TypeError && error.cause instanceof Error && "code" in error.cause && ["ECONNRESET", "UND_ERR_SOCKET"].includes(String(error.cause.code)))) return false;
    throw new Error("The captured service endpoint did not confirm exit. Shutdown is unconfirmed; inspect the original service log and retained cleanup. No replacement was started.", { cause: error });
  }
}
export async function stopMoguriService(stateDir = stateDirectory(), options: RuntimeCloseOptions & { expectedConnection?: Connection } = {}, expected?: ServiceUpgradeReview): Promise<void> {
  const deadline = performance.now() + 30_000;
  let value: Connection;
  try { value = await readPrivateConnection(stateDir); }
  catch (error) {
    if (!missingServiceFile(error) && !(options.expectedConnection && error instanceof ServiceFileDisappeared)) throw error;
    for (const name of ["service.lock", "service.lock.recovery"]) {
      try { await lstat(join(stateDir, name)); throw new Error("The original service registry is missing but its writer lock or recovery claim remains. Shutdown is unconfirmed; no other owner was stopped."); }
      catch (lockError) { if (!missingServiceFile(lockError)) throw lockError; }
    }
    if (!options.expectedConnection) {
      if (expected) throw new Error("The exact service reviewed for upgrade is no longer registered. Its shutdown is unconfirmed; review discovery again. No replacement was started.");
      return;
    }
    if (await capturedServiceGone(stateDir, options.expectedConnection)) return;
    throw new Error("The captured service still responds or acquired new registry/lock metadata. Shutdown is unconfirmed; no different owner was adopted.");
  }
  if (options.expectedConnection && (await serviceUpgradeReview(value, stateDir)).fingerprint !== (await serviceUpgradeReview(options.expectedConnection, stateDir)).fingerprint) throw new Error("The app's captured service connection changed. No replacement or different owner was stopped.");
  if (expected && (!expected.canRestart || !options.preserveTerminals || (await serviceUpgradeReview(value, stateDir)).fingerprint !== expected.fingerprint)) throw new Error("The exact service/root reviewed for upgrade changed. No different owner was stopped; review the current service again.");
  const fingerprint = (await serviceUpgradeReview(value, stateDir)).fingerprint;
  const url = new URL(value.baseUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) throw new Error("Refusing to signal an unverified service.");
  let health: Record<string, unknown>;
  try { health = await readAuthenticatedServiceHealth(value, stateDir, deadline); }
  catch (error) {
    if (!(error instanceof ServiceHealthTimeout) && !(error instanceof TypeError && error.cause instanceof Error) &&
      !missingServiceFile(error) && !(error instanceof ServiceFileDisappeared)) throw error;
    if (await capturedServiceGone(stateDir, value)) return;
    throw new Error(`The registered Moguri service could not authenticate a lifecycle request. Inspect ${join(stateDir, "service.log")} and the original cleanup before retrying. No PID was signalled and no replacement was started.`, { cause: error });
  }
  const unchanged = async () => {
    let current: Connection;
    try { current = await readPrivateConnection(stateDir); }
    catch (error) { if (missingServiceFile(error) || error instanceof ServiceFileDisappeared) return false; throw error; }
    if ((await serviceUpgradeReview(current, stateDir)).fingerprint !== fingerprint) throw new Error("The service connection changed during lifecycle inspection. No different owner was stopped or adopted.");
    return true;
  };
  if (!await unchanged()) {
    if (await capturedServiceGone(stateDir, value)) return;
    throw new Error("The authenticated service registry disappeared before lifecycle acceptance. Shutdown is unconfirmed; no request was sent to a different owner.");
  }
  if (typeof health.protocolVersion === "number" && health.protocolVersion >= 23) {
    let closing: Response;
    try {
      closing = await fetch(`${url.origin}/v1/lifecycle`, { method: "POST", headers: { Authorization: `Bearer ${value.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: options.preserveTerminals ? "restart" : "stop" }), redirect: "error", signal: AbortSignal.timeout(5000) });
    } catch (error) {
      throw new Error("The authenticated lifecycle request did not confirm acceptance. It may already be stopping; inspect its original log/cleanup before explicitly retrying. No replacement service was started.", { cause: error });
    }
    let result: unknown;
    try { result = await closing.json(); }
    catch (error) { throw new Error("The lifecycle acknowledgement was invalid. Original shutdown is unconfirmed; inspect its log/cleanup. No replacement was started.", { cause: error }); }
    if (!closing.ok || !isRecord(result) || result.accepted !== true || result.pid !== value.pid) throw new Error("The authenticated service did not accept its exact lifecycle request. No process was signalled.");
  } else process.kill(value.pid, "SIGTERM");
  while (performance.now() < deadline) {
    if (!await unchanged() && await capturedServiceGone(stateDir, value, true)) return;
    if (typeof health.protocolVersion === "number" && health.protocolVersion >= 23) {
      let current: unknown;
      try {
        const status = await fetch(`${url.origin}/v1/health`, { headers: { Authorization: `Bearer ${value.token}` }, redirect: "error", signal: AbortSignal.timeout(2000) });
        if (!status.ok) throw new Error("The captured service rejected lifecycle inspection. Shutdown is unconfirmed; no different owner was adopted.");
        current = await status.json();
      } catch (error) {
        if (!(error instanceof TypeError && error.cause instanceof Error && "code" in error.cause && ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(String(error.cause.code))) &&
          !(error instanceof Error && error.name === "TimeoutError")) throw error;
      }
      if (current !== undefined && (!isRecord(current) || current.pid !== value.pid || current.protocolVersion !== value.protocolVersion)) throw new Error("The authenticated lifecycle endpoint changed identity or protocol. Original shutdown is unconfirmed; no different owner was adopted.");
      if (isRecord(current) && current.pid === value.pid && isRecord(current.lifecycle) && current.lifecycle.status === "unconfirmed") {
        throw new Error("Service shutdown is unconfirmed; its registry and writer lock remain. Restore the explicit terminal backend or inspect its processes, then retry stop/restart. No second writer was launched.");
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Service shutdown is unconfirmed. Do not launch a second writer.");
}
export function sdkServicePath(): string { return source ? worker("main") : join(dirname(fileURLToPath(import.meta.url)), "..", "service.mjs"); }
export const protocolVersion = PROTOCOL_VERSION;
export async function saveArtifactExport(path: string, document: ArtifactExport): Promise<{ path: string; digest: string }> {
  return writeArtifactExport(path, document);
}
export async function loadNotificationSoundFile(path: string): Promise<{ name: string; audio: string }> {
  const file = await openNoFollow(path);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size > MAX_NOTIFICATION_AUDIO_BYTES) throw new Error("Select a regular mono 16-kHz PCM16 WAV up to ten seconds. No compressed or oversized audio was decoded.");
    const bytes = Buffer.alloc(MAX_NOTIFICATION_AUDIO_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const value = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!value.bytesRead) break; offset += value.bytesRead;
    }
    const audio = bytes.subarray(0, offset);
    validateNotificationWav(audio);
    const name = basename(path).replace(/\.wav$/i, "");
    if (!name.trim() || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Use a sound filename up to 80 characters without control characters.");
    return { name, audio: audio.toString("base64") };
  } finally { await file.close(); }
}
export type { Connection };
