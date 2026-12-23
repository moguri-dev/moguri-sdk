import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, cp, lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import semver from "semver";
import { Type, type Static } from "typebox";
import {
  GLOBAL_PROFILE_ID, HOMEBREW_UPGRADE_COMMAND, LEGACY_UPDATE_TOKEN_SLOT, LinuxUpdateManifestSchema, MOGURI_RELEASE_REPOSITORIES, MoguriError, parse, releaseNotesUrl, UpdateManifestSchema, type ApplicationUpdate, type LinuxUpdateManifest, type ManualUpdate, type CommandResult, type UpdateCommand, type UpdateRelease, type UpdateStatus,
  type UpdateInstallRequest, type UpdateInstallReview, type UpdateInstallerIntent, type UpdateInstallJournal,
} from "../../../packages/protocol/src/index.ts";
import { McpKeychain, type SecretVault } from "./gateway.ts";
import { boundedBody, stallLimitedFetch } from "./network.ts";
import { EventStore } from "./store.ts";
import { PatchUnsuitable, stageUpdateArchive } from "./update-archive.ts";
import { stageUpdatePatch, type RangeRead } from "./update-patch.ts";
import type { UpdateProgress } from "../../../packages/protocol/src/application-updates.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";
import { bundleTreeSha512, fileDigest, fileSha512, verifyBundleIdentity, verifyStandaloneInstallerRuntime } from "./bundle-tree.ts";
import { appImageBlocked, homebrewOwnsAppImage, inspectLinuxPackage, linuxHomebrewPrefixes, shellArgument, type LinuxApplication, type PackageReaders } from "./linux-application.ts";
import { sigstoreRoot, verifyPackageAttestation, type SigstoreRoot } from "./update-attestation.ts";
import { readInstallJournal, writeInstallJournal } from "./update-installation.ts";
import { processMayExist } from "../../../packages/client/src/state-location.ts";
import { updatesHostUnsupported } from "./host-platform.ts";

declare const __MOGURI_BUILD_VERSION__: string | undefined;
export const runtimeBuildVersion = () => typeof __MOGURI_BUILD_VERSION__ === "string" ? __MOGURI_BUILD_VERSION__ : "development";
const api = "https://api.github.com";
const repository = `${api}/repos/${MOGURI_RELEASE_REPOSITORIES[0]}`;
/** How long the release host may send nothing before a request is given up. Nothing limits an update's total duration. */
const STALL_MS = 30_000;
/** Consecutive failed attempts, none of which received anything, before a byte range is given up. */
const RANGE_ATTEMPTS = 5;
const integer = Type.Integer({ minimum: 1 }), text = Type.String({ minLength: 1, maxLength: 200 });
// GitHub lists an asset that is still uploading with size 0. It never matches a manifest, and must not fail the whole listing.
const Asset = Type.Object({ id: integer, name: text, size: Type.Integer({ minimum: 0, maximum: 1024 * 1024 * 1024 }) });
const Release = Type.Object({ id: integer, tag_name: text, draft: Type.Boolean(), prerelease: Type.Boolean(), published_at: Type.Union([Type.String(), Type.Null()]), assets: Type.Array(Asset, { maxItems: 1000 }) });
// Releases are public and always read anonymously (protocol 130); no credential is ever sent to GitHub.
const apiHeaders = (accept = "application/vnd.github+json") => ({ Accept: accept, "User-Agent": "Moguri-updater", "X-GitHub-Api-Version": "2022-11-28" });
async function releaseFailure(response: Response): Promise<MoguriError> {
  const limited = [403, 429].includes(response.status) && response.headers.get("x-ratelimit-remaining") === "0";
  await response.body?.cancel();
  if (limited) return new MoguriError("update_rate_limited", "GitHub's anonymous rate limit was reached. Try again later. Nothing was downloaded.", 429);
  if ([401, 403, 404].includes(response.status)) return new MoguriError("update_public_unavailable",
    "Public Moguri releases aren't reachable right now. Try again later. Nothing was downloaded.", 404);
  return new MoguriError("update_http", `GitHub returned HTTP ${response.status} for Moguri releases. Try again later.`, 502);
}
async function releaseJson(fetcher: typeof fetch, url: string, signal: AbortSignal): Promise<unknown> {
  return releaseBody(await fetcher(url, { headers: apiHeaders(), signal, redirect: "error" }), signal);
}
async function releaseBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) throw await releaseFailure(response);
  try { return JSON.parse((await boundedBody(response, 2 * 1024 * 1024, signal)).toString("utf8")); }
  catch (error) { if (error instanceof SyntaxError) throw new MoguriError("update_format", "GitHub returned invalid release JSON. Nothing was downloaded.", 502); throw error; }
}
/**
 * Resolves the release repository to its immutable `/repositories/<id>` API alias. After a transfer or rename GitHub answers the
 * original path with one 301 to that alias, so only a single same-origin hop to it is followed and only allowlisted names are accepted.
 */
export async function resolveReleaseRepository(fetcher: typeof fetch, signal: AbortSignal): Promise<{ id: number; fullName: string; base: string }> {
  let response = await fetcher(repository, { headers: apiHeaders(), signal, redirect: "manual" }), url = repository;
  if ([301, 302, 307, 308].includes(response.status)) {
    const location = response.headers.get("Location"); await response.body?.cancel();
    const next = location ? new URL(location, repository) : null;
    if (!next || next.origin !== api || next.username || next.password || next.search || next.hash || !/^\/repositories\/[1-9][0-9]{0,15}$/.test(next.pathname)) {
      throw new MoguriError("update_repository", "GitHub redirected the Moguri release repository somewhere other than its own repository ID. Nothing was downloaded.");
    }
    url = next.href;
    response = await fetcher(url, { headers: apiHeaders(), signal, redirect: "error" });
  }
  const repo = parse(Type.Object({ id: integer, full_name: text, private: Type.Boolean() }), await releaseBody(response, signal));
  const base = `${api}/repositories/${repo.id}`;
  if (!MOGURI_RELEASE_REPOSITORIES.some((name) => name === repo.full_name.toLowerCase()) || url !== repository && url !== base) {
    throw new MoguriError("update_repository", `The response does not identify a known Moguri release repository (${MOGURI_RELEASE_REPOSITORIES.join(" or ")}). Nothing was downloaded.`);
  }
  return { id: repo.id, fullName: repo.full_name, base };
}
export interface UpdateOptions {
  version: string; arch?: "arm64" | "x64"; fetch?: typeof fetch; vault?: SecretVault;
  /** False always downloads the whole archive instead of patching the installed app. */
  patch?: boolean;
  /** Milliseconds a request may go without receiving anything. Defaults to 30 seconds. */
  stallMs?: number;
  installationRoot?: string; quarantine?: (path: string, id: string) => Promise<void>;
  installerSource?: string; installerRuntime?: string;
  /** Homebrew prefixes whose Caskroom may own the packaged app. Defaults to HOMEBREW_PREFIX and the platform's standard prefixes. */
  homebrewPrefixes?: string[];
  /** The packaged Linux app this service runs from. Selects the Linux packages and how they are installed. */
  linux?: LinuxApplication;
  packageReaders?: PackageReaders;
  /** Sigstore's trusted keys. Defaults to its public instance, verified through TUF. */
  trustRoot?: () => Promise<SigstoreRoot>;
}
/** Homebrew records each installed cask under <prefix>/Caskroom/<token>; replacing such an app in place would desynchronize brew. */
export async function homebrewCaskroom(prefixes: readonly string[]): Promise<string | null> {
  for (const prefix of prefixes) {
    if (!isAbsolute(prefix)) continue;
    const path = join(prefix, "Caskroom", "moguri");
    try { if ((await lstat(path)).isDirectory()) return path; }
    catch (error) { if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))) throw error; }
  }
  return null;
}
const homebrewDiagnostic = `Homebrew manages this Moguri installation. Run \`${HOMEBREW_UPGRADE_COMMAND}\` to update; Moguri won't replace a Homebrew-managed app itself.`;
const SETTLED: readonly ApplicationUpdate["status"][] = ["completed", "failed", "cancelled"];
const pendingInstallation = (record: ApplicationUpdate) => Boolean(record.installation) && !SETTLED.includes(record.status);
/** Removes one private directory the updater created. A missing one is fine; anything substituted for it is left alone. */
async function removeOwnedDirectory(path: string): Promise<void> {
  if (await absent(path)) return;
  const found = await lstat(path);
  if (!found.isDirectory() || found.isSymbolicLink() || found.uid !== process.getuid?.()) throw new Error(`${path} is no longer the updater's own directory, so it was kept.`);
  await rm(path, { recursive: true, force: true, maxRetries: 2 });
}
const linuxStem = (tag: string, arch: string) => `Moguri-${semver.valid(tag)}-linux-${arch}`;
const reviewed = (body: Omit<UpdateInstallReview, "digest">): UpdateInstallReview => ({ ...body, digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") });
const absent = async (path: string) => {
  try { await lstat(path); return false; }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return true; throw error; }
};
/**
 * Decides a retained installation's outcome from actual evidence after a restart, so a settled install no longer blocks every later check.
 * A live helper or an unverifiable destination stays unconfirmed; the running reviewed bundle proves completion or that nothing was replaced.
 */
export async function reconcileInstallation(value: ApplicationUpdate, running: { root?: string; version: string }): Promise<Pick<ApplicationUpdate, "status" | "diagnostic" | "rolledBack">> {
  const installation = value.installation!, review = installation.review, target = value.release?.manifest.version;
  let journal: UpdateInstallJournal | null = null;
  try {
    const read = await readInstallJournal(installation.journal);
    if (read.id === value.id && installation.intentDigest && read.intentDigest === installation.intentDigest) journal = read;
  } catch { journal = null; }
  const unconfirmed = journal?.state === "installed"
    ? { status: "installed" as const, diagnostic: `Moguri ${target ?? "update"} was installed in ${review.destination}, but Moguri couldn't confirm it's running from there. Quit Moguri and open it from ${review.destination}.` }
    : { status: "partial" as const, diagnostic: journal?.diagnostic ?? (journal ? "Original installation is unconfirmed. Inspect its exact private journal/backup; no action was replayed." :
      "The original installation receipt is missing or unverifiable. Preserved intent/backup cannot authorize another install or automatic retry.") };
  const settled = journal && ["installed", "partial", "cancelled", "started", "rolled_back"].includes(journal.state);
  if (!settled && installation.helperPid && processMayExist(installation.helperPid)) return unconfirmed;
  if (running.root !== review.destination || !target || !semver.valid(running.version) || !semver.valid(target)) return unconfirmed;
  const hash = () => (review.package === "appimage" ? fileSha512 : bundleTreeSha512)(review.destination).catch(() => null);
  if (semver.gte(running.version, target)) {
    if (await hash() === review.bundleSha512) return { status: "completed", diagnostic: "The update finished installing." };
    return { status: "completed", diagnostic: `Moguri ${running.version} replaced this update to ${target}.` };
  }
  const current = await hash();
  if (journal?.state === "rolled_back" && current === review.oldBundleSha512) return { status: "failed", diagnostic: `${journal.diagnostic} Check for updates yourself to try it again.`, rolledBack: true };
  if (await absent(review.backup) || current === review.oldBundleSha512) {
    return { status: "failed", diagnostic: `The original installation never replaced the app: Moguri ${running.version} still runs from the reviewed location (installer journal: ${journal?.state ?? "missing"}). Nothing was replayed; check for updates again.` };
  }
  return unconfirmed;
}
export class ApplicationUpdates {
  private readonly records = new Map<string, ApplicationUpdate>();
  private active?: { id: string; abort: AbortController; done: Promise<void> };
  private readonly vault: SecretVault;
  private readonly root: string;
  private closed = false;
  private cleaning?: Promise<void>;
  private manager: UpdateStatus["manager"] = null;
  /** Why this user cannot replace the running AppImage; null when Moguri can. */
  private blocked: string | null = null;
  private readonly keyId: string;
  private readonly stallMs: number;
  private readonly fetch: typeof fetch;
  private installer?: { child: ChildProcess; id: string; digest: string; journal: string; armed: boolean };
  private preparing?: { abort: AbortController; done: Promise<{ id: string; journal: string; intentDigest: string }> };
  constructor(private readonly store: EventStore, resourceBase: string, readonly options: UpdateOptions | undefined,
    private readonly automatic: () => boolean, private readonly changed: () => void) {
    const keyId = store.db.prepare("SELECT value FROM retention_metadata WHERE id='key_id'").get()?.value;
    this.keyId = String(keyId);
    this.stallMs = options?.stallMs ?? STALL_MS;
    this.fetch = stallLimitedFetch(options?.fetch ?? fetch, this.stallMs, () => new MoguriError("update_stalled",
      `The update stopped because GitHub stopped sending data for ${Math.ceil(this.stallMs / 1000)} seconds. Check your connection, then check for updates again.`, 504));
    this.vault = options?.vault ?? new McpKeychain(`dev.moguri.application.updates.${String(keyId)}`);
    this.root = join(resourceBase, "updates");
    for (const event of store.events()) if (event.event_type === "application.update_recorded") this.records.set(event.payload.update.id, event.payload.update);
    for (const value of this.records.values()) if (["checking", "downloading", "cancelling"].includes(value.status)) this.record({ ...value, status: "partial",
      diagnostic: "The original update was interrupted. Exact staged/backup bytes are retained; no download, install or restart was replayed." });
  }
  status(): UpdateStatus {
    const linux = this.options?.linux, enabled = Boolean(this.options && semver.valid(this.options.version) && (linux || process.platform === "darwin"));
    const kind = linux?.kind ?? (this.options?.installationRoot ? "macos" as const : undefined), manual = enabled ? this.manualUpdate() : undefined;
    return { enabled, currentVersion: this.options?.version ?? runtimeBuildVersion(),
      installable: Boolean(enabled && this.installedAt() && !this.manager && !this.blocked), manager: this.manager,
      ...(kind ? { package: kind } : {}), ...(manual ? { manual } : {}),
      operation: structuredClone([...this.records.values()].at(-1) ?? null),
      ...(this.progress ? { progress: { ...this.progress } } : {}),
      diagnostic: !enabled ? updatesHostUnsupported() ?? `Updates are available only in the packaged ${process.platform === "darwin" ? "macOS" : "Linux"} app. This development build can't check for or install them.`
        : this.manager ? homebrewDiagnostic : null };
  }
  /** What an update replaces: Moguri.app, or the AppImage file. Undefined when Moguri never replaces this installation. */
  private installedAt(): string | undefined {
    const linux = this.options?.linux;
    return linux ? linux.kind === "appimage" ? linux.appImage : undefined : this.options?.installationRoot;
  }
  /** The newest version a check found that only the user can install here, with the exact command to do it. */
  private manualUpdate(): ManualUpdate | undefined {
    const linux = this.options?.linux, current = this.options!.version;
    const offered = [...this.records.values()].flatMap((record) => {
      const staged = record.status === "ready" ? record.stagedBundle : null, version = staged ? record.release?.manifest.version : record.status === "completed" ? record.available : undefined;
      return version && semver.gt(version, current) ? [{ version, staged }] : [];
    }).sort((a, b) => semver.compare(a.version, b.version)).at(-1);
    if (!offered) return undefined;
    const base = { version: offered.version, releaseNotesUrl: releaseNotesUrl(offered.version) };
    if (this.manager === "homebrew") return { ...base, method: "homebrew", command: HOMEBREW_UPGRADE_COMMAND, reason: "Homebrew installed Moguri, so Homebrew updates it. A new version can reach Homebrew a little later than GitHub." };
    if (!linux || linux.kind === "appimage" && !this.blocked) return undefined;
    if (linux.kind === "directory") return { ...base, method: "download", command: null, reason: "Moguri runs from a folder that no package installed, so it can't tell how to update it. Download the new version from the release page." };
    if (!offered.staged) return undefined;
    const from = shellArgument(offered.staged), to = linux.appImage ? shellArgument(linux.appImage) : null;
    const unquotable = " Its path has characters that can't be pasted safely, so there is no command to copy.";
    if (linux.kind === "deb") return { ...base, method: "apt", command: from && `sudo apt install ${from}`,
      reason: `Moguri was installed as a .deb package, and only an administrator can update it. The new package is downloaded and verified.${from ? "" : unquotable}` };
    return { ...base, method: "replace", command: from && to && `sudo install -m 0755 ${from} ${to}`, reason: `${this.blocked} The new version is downloaded and verified.${from && to ? "" : unquotable}` };
  }
  read(id: string): ApplicationUpdate {
    const value = this.records.get(id); if (!value) throw new MoguriError("update_missing", "This exact retained update does not exist. No newer operation was substituted.", 404);
    return structuredClone(value);
  }
  history(): ApplicationUpdate[] { return structuredClone([...this.records.values()].slice(-100).reverse()); }
  hasPendingInstallation(): boolean { return [...this.records.values()].some(pendingInstallation); }
  /**
   * Rechecks whether Homebrew owns the packaged app, and whether this user may replace it. A source runtime is never package-managed, and
   * a .deb never comes from Homebrew.
   */
  private async detectManager(): Promise<UpdateStatus["manager"]> {
    const at = this.installedAt(), linux = this.options?.linux;
    const caskroom = at ? await homebrewCaskroom(this.options?.homebrewPrefixes ?? (linux ? linuxHomebrewPrefixes() : [process.env.HOMEBREW_PREFIX ?? "", "/opt/homebrew", "/usr/local"])) : null;
    const manager = caskroom && (!linux || await homebrewOwnsAppImage(await realpath(caskroom), at!)) ? "homebrew" : null;
    const blocked = linux && at && !manager ? await appImageBlocked(at) : null;
    if (manager !== this.manager || blocked !== this.blocked) { this.manager = manager; this.blocked = blocked; this.changed(); }
    return manager;
  }
  async initialize(): Promise<void> {
    await this.removeLegacyToken();
    try { await this.detectManager(); }
    catch (error) { console.error("Moguri update: Homebrew ownership could not be checked; it will be rechecked before any install.", error instanceof Error ? error.message : error); }
    for (const value of this.records.values()) {
      if (!value.installation || !pendingInstallation(value)) continue;
      try {
        const outcome = await reconcileInstallation(value, { root: this.installedAt(), version: this.options?.version ?? runtimeBuildVersion() });
        if (outcome.status === "completed" && value.installation.review.package === "appimage") await this.confirmStarted(value);
        this.record({ ...value, ...outcome });
      }
      catch (error) {
        console.error("Moguri update: retained installation evidence could not be read:", error instanceof Error ? error.message : error);
        this.record({ ...value, status: "partial", diagnostic: "The original installation receipt is missing or unverifiable. Preserved intent/backup cannot authorize another install or automatic retry." });
      }
    }
    if (this.status().enabled) {
      for (const value of this.records.values()) if (value.status === "ready" && value.release && semver.lte(value.release.manifest.version, this.options!.version)) {
        this.record({ ...value, status: "completed", diagnostic: `Moguri ${this.options!.version} is already running, so this download of ${value.release.manifest.version} isn't needed.` });
      }
      this.cleaning = this.removeLeftovers();
    }
  }
  /** Tells the AppImage installer, which watches its journal, that the new version runs. Without it a later crash would look like a failed update. */
  private async confirmStarted(value: ApplicationUpdate): Promise<void> {
    const { journal, intentDigest } = value.installation!;
    if (!intentDigest) return;
    try { await writeInstallJournal(journal, { schemaVersion: 1, id: value.id, intentDigest, state: "started", diagnostic: null }); }
    catch (error) { console.error("Moguri update: the installer could not be told that the new version started:", error instanceof Error ? error.message : error); }
  }
  /**
   * Deletes what settled updates left behind: downloads, installer copies and previous apps, about 1.5 GB each. Runs only after
   * reconciliation, so the previous app is kept until the new version is confirmed running. Pending and ready updates are kept.
   */
  private async removeLeftovers(): Promise<void> {
    // A later check can reuse the verified package an earlier one downloaded, so a folder stays while any ready update points into it.
    const used = new Set([...this.records.values()].flatMap((record) => record.status === "ready" && record.stagedBundle ? [basename(dirname(record.stagedBundle))] : []));
    for (const { id, status, installation } of [...this.records.values()]) {
      if (this.closed) return;
      if (!SETTLED.includes(status)) continue;
      const paths = [...(used.has(id) ? [] : [join(this.root, id)]), join(this.root, `installer-${id}`)];
      if (installation) paths.push(join(dirname(installation.review.destination), `.Moguri-update-${id}`));
      for (const path of paths) {
        try { await removeOwnedDirectory(path); }
        catch (error) { console.error("Moguri update: an old update's files could not be removed; retrying on next start.", error instanceof Error ? error.message : error); }
      }
    }
  }
  private progress: UpdateProgress | null = null;
  private progressAt = 0;
  /** Publishes live progress at most five times a second, and always on a phase change or at the end. */
  private report(next: Omit<UpdateProgress, "percent"> | null): void {
    const previous = this.progress;
    this.progress = next ? { ...next, percent: next.totalBytes > 0 ? Math.min(100, Math.floor(next.receivedBytes / next.totalBytes * 100)) : 0 } : null;
    const now = Date.now();
    if (next && previous && previous.phase === next.phase && previous.percent === this.progress!.percent && now - this.progressAt < 200) return;
    if (next && previous && previous.phase === next.phase && now - this.progressAt < 200 && this.progress!.percent < 100) return;
    this.progressAt = now; this.changed();
  }
  private record(update: ApplicationUpdate): void {
    this.store.commit([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update } }]);
    this.records.set(update.id, update); this.changed();
  }
  /** Earlier versions could save a separate GitHub token for updates. It is no longer used, so any saved copy is deleted from the keychain. */
  private async removeLegacyToken(): Promise<void> {
    if (!this.status().enabled && !this.options?.vault) return;
    try {
      if (await this.vault.read(LEGACY_UPDATE_TOKEN_SLOT, AbortSignal.timeout(15_000)) === null) return;
      await this.vault.remove(LEGACY_UPDATE_TOKEN_SLOT, AbortSignal.timeout(15_000));
      console.error("Moguri update: deleted the update token saved by an earlier version. Updates read public releases without a token.");
    } catch (error) {
      console.error("Moguri update: the update token saved by an earlier version could not be deleted from the keychain; it is never used. Retrying on next start.", error instanceof Error ? error.message : error);
    }
  }
  execute(command: UpdateCommand, finish: WorkspaceFinish): CommandResult {
    if (this.closed) throw new MoguriError("shutting_down", "Update ownership is closing. No new network or installation was started.", 503);
    if (command.type === "application.update.cancel") {
      const owned = this.active;
      if (!owned || owned.id !== command.id) throw new MoguriError("update_not_owned", "That exact update has no live owned operation. Inspect its retained outcome; no stop or retry was fabricated.", 409);
      const current = this.read(owned.id);
      const result = finish([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update: { ...current, status: "cancelling" } } }], { id: owned.id });
      this.records.set(owned.id, { ...current, status: "cancelling" }); owned.abort.abort(); return result;
    }
    if (!this.status().enabled) throw new MoguriError("update_unqualified", this.status().diagnostic!, 409);
    if (!finish.intent) throw new MoguriError("update_intent", "An original root-owned user update command is required.", 409);
    if ([...this.records.values()].some((record) => record.commandId === finish.intent!.id)) throw new MoguriError("update_no_replay", "This original update command already has retained work. Inspect it; no network or executable was replayed.", 409);
    if (this.active) throw new MoguriError("update_busy", "One original update check/download is already owned. No duplicate was started.", 409);
    if (this.hasPendingInstallation()) throw new MoguriError("update_install_pending", `Moguri couldn't confirm that the last update finished installing, so it won't download another yet. Quit Moguri and open it ${this.options?.linux ? "again" : "from Applications"}, then check again.`, 409);
    const pending = [...this.records.values()].some((record) => ["partial", "installing", "installed"].includes(record.status) ||
      // Moguri cannot install these itself, so waiting for the user must not hide a newer version.
      record.status === "ready" && record.release && !this.manualUpdate() && semver.gt(record.release.manifest.version, this.options!.version));
    if (command.automatic && (!this.automatic() || pending)) throw new MoguriError("update_automatic_blocked", "Automatic checks are disabled or an exact staged/partial update needs review. Nothing was retried.", 409);
    const value: ApplicationUpdate = { id: randomUUID(), commandId: finish.intent.id, status: "checking", currentVersion: this.options!.version,
      release: null, stagedBundle: null, installation: null, diagnostic: null };
    const result = finish([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update: value } }], { id: value.id });
    this.records.set(value.id, value);
    const abort = new AbortController(), done = Promise.resolve().then(() => this.check(value, abort.signal, command.automatic)).catch((error: unknown) => {
      const current = this.read(value.id), cancelled = abort.signal.aborted;
      const diagnostic = error instanceof Error ? error.message : "Update verification failed. No executable was installed.";
      console.error("Moguri update:", cancelled ? "cancelled; original partial bytes retained" : diagnostic);
      this.record({ ...current, status: cancelled ? "cancelled" : "failed", diagnostic: cancelled ? "The update was cancelled and nothing was installed. Its partial files are removed the next time Moguri starts." : diagnostic });
    }).finally(() => { if (this.active?.id === value.id) this.active = undefined; this.report(null); });
    this.active = { id: value.id, abort, done }; return result;
  }
  /**
   * Follows the asset's redirects. With `locate`, stops at the first qualified download-host URL and returns it unfetched, so the
   * caller can read byte ranges of it; an API that answers with the bytes directly returns that response instead.
   */
  private async asset(base: string, id: number, signal: AbortSignal, locate: true): Promise<Response | string>;
  private async asset(base: string, id: number, signal: AbortSignal, locate?: false): Promise<Response>;
  private async asset(base: string, id: number, signal: AbortSignal, locate = false): Promise<Response | string> {
    let url = `${base}/releases/assets/${id}`;
    for (let redirects = 0; redirects < 4; redirects++) {
      const onApi = new URL(url).origin === api;
      if (locate && !onApi) return url;
      const response = await this.fetch(url, { redirect: "manual", signal,
        headers: onApi ? apiHeaders("application/octet-stream") : { Accept: "application/octet-stream", "User-Agent": "Moguri-updater" } });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("Location"); await response.body?.cancel();
        if (!location) throw new MoguriError("update_redirect", "The release asset redirect is missing its bounded destination.");
        const next = new URL(location, url);
        if (next.protocol !== "https:" || next.username || next.password || next.port || !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(next.hostname)) throw new MoguriError("update_redirect", "The asset redirect is not a qualified HTTPS GitHub release host. Nothing was downloaded.");
        url = next.href; continue;
      }
      if (!response.ok && onApi) throw await releaseFailure(response);
      if (!response.ok) { await response.body?.cancel(); throw new MoguriError("update_http", `GitHub's release download host returned HTTP ${response.status}. Nothing was staged.`, 502); }
      return response;
    }
    throw new MoguriError("update_redirect", "The release asset exceeded its redirect bound. Nothing was downloaded.");
  }
  /**
   * Streams byte ranges of an archive asset. A dropped, stalled or refused request continues from the last received byte with a fresh
   * link, because GitHub's signed links expire while a long update is still running.
   */
  private ranges(base: string, id: number, link: string): RangeRead {
    let location: string | undefined = link;
    return async function* (this: ApplicationUpdates, start: number, end: number, signal: AbortSignal) {
      for (let at = start, failures = 0; at < end;) {
        try {
          if (!location) {
            const next = await this.asset(base, id, signal, true);
            if (typeof next !== "string") { await next.body?.cancel(); throw new PatchUnsuitable("The release host no longer offers byte ranges."); }
            location = next;
          }
          const response: Response = await this.fetch(location, { redirect: "error", signal, headers: { Accept: "application/octet-stream", "User-Agent": "Moguri-updater", Range: `bytes=${at}-${end - 1}` } });
          if (response.status !== 206 || !response.body) {
            await response.body?.cancel();
            const message = `The release host answered a byte range with HTTP ${response.status}.`;
            throw response.ok ? new PatchUnsuitable(message) : new MoguriError("update_http", message, 502);
          }
          for await (const chunk of response.body) {
            if (at + chunk.byteLength > end) throw new PatchUnsuitable("The release host returned a different byte range.");
            at += chunk.byteLength; failures = 0; yield Buffer.from(chunk);
          }
          if (at < end) throw new MoguriError("update_body", "The release host ended a byte range early.", 502);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof PatchUnsuitable || ++failures >= RANGE_ATTEMPTS) throw error;
          console.error(`Moguri update: retrying a byte range: ${error instanceof Error ? error.message : String(error)}`);
          await delay(Math.min(1000 * failures, this.stallMs), undefined, { signal });
          location = undefined;
        }
      }
    }.bind(this);
  }
  private async check(value: ApplicationUpdate, signal: AbortSignal, automatic: boolean): Promise<void> {
    const fetcher = this.fetch;
    this.report({ phase: "checking", version: null, receivedBytes: 0, totalBytes: 0, reusedBytes: 0 });
    const repo = await resolveReleaseRepository(fetcher, signal);
    const releases = parse(Type.Array(Release, { maxItems: 10 }), await releaseJson(fetcher, `${repo.base}/releases?per_page=10`, signal));
    const eligible = releases.filter((release) => !release.draft && /^[v]?[0-9A-Za-z.+-]{1,100}$/.test(release.tag_name) && semver.valid(release.tag_name) &&
      semver.gt(release.tag_name, value.currentVersion) && (Boolean(semver.prerelease(value.currentVersion)) || !release.prerelease))
      .sort((a, b) => semver.rcompare(a.tag_name, b.tag_name));
    const highest = [...this.records.values()].filter((record) => record.release && ["ready", "installing", "installed", "completed"].includes(record.status))
      .map((record) => record.release!.manifest.version).sort(semver.rcompare)[0];
    const linux = this.options!.linux, arch = this.options!.arch ?? process.arch;
    if (arch !== "arm64" && arch !== "x64") throw new MoguriError("update_architecture", "This actual process architecture has no qualified update.");
    // Linux packages are attached after a release is published, so the newest release that already has this architecture's counts.
    const release = linux ? eligible.find((entry) => entry.assets.some((asset) => asset.name === `${linuxStem(entry.tag_name, arch)}.manifest.json`)) : eligible[0];
    if (!release && eligible[0]) {
      this.record({ ...value, status: "completed", diagnostic: `Moguri ${semver.valid(eligible[0].tag_name)} is released, but its Linux packages for ${arch} aren't available yet. Nothing was downloaded; Moguri will look again.` }); return;
    }
    if (highest && semver.gt(highest, value.currentVersion) && (!release || semver.lt(release.tag_name, highest))) throw new MoguriError("update_rollback", "The feed omitted a newer already observed release. No older bundle or account fallback was accepted.");
    if (release && await this.detectManager()) { this.record({ ...value, status: "completed", available: semver.valid(release.tag_name)!, diagnostic: `Moguri ${semver.valid(release.tag_name)} is available. ${homebrewDiagnostic} Nothing was downloaded.` }); return; }
    if (!release) { this.record({ ...value, status: "completed", diagnostic: `No newer eligible release was observed. No application was downloaded or replaced.` }); return; }
    if (!release.published_at || !Number.isFinite(Date.parse(release.published_at)) || Date.parse(release.published_at) > Date.now() + 5 * 60_000) throw new MoguriError("update_release", "The actual release publication time is missing or invalid.");
    const version = semver.valid(release.tag_name)!;
    if (linux) { await this.checkLinux({ value, linux, arch, version, repo, release, automatic, signal }); return; }
    const { id: manifestAssetId, json } = await this.jsonAsset(repo.base, release, `Moguri-${version}-macos-${arch}.manifest.json`, signal);
    const manifest = parse(UpdateManifestSchema, json);
    const archives = release.assets.filter((asset) => asset.name === manifest.archive.name);
    if (manifest.version !== version || manifest.arch !== arch || manifest.archive.name !== `Moguri-${version}-macos-${arch}.zip` || archives.length !== 1 || archives[0]!.size !== manifest.archive.bytes) throw new MoguriError("update_asset_identity", "The manifest/release/architecture/archive identities do not agree. Nothing was staged.");
    const selected: UpdateRelease = { repositoryId: repo.id, releaseId: release.id, manifestAssetId, archiveAssetId: archives[0]!.id, manifest };
    this.record({ ...value, status: "downloading", release: selected });
    const directory = await this.stagingDirectory(value.id);
    const archive = join(directory, manifest.archive.name), installed = this.options?.patch !== false ? this.options?.installationRoot : undefined;
    const base = { version: manifest.version, reusedBytes: 0 };
    // What a patch must fetch is known only after its index is read and compared, so it starts without a total.
    this.report(installed ? { phase: "patching", ...base, receivedBytes: 0, totalBytes: 0 } : { phase: "downloading", ...base, receivedBytes: 0, totalBytes: manifest.archive.bytes });
    let source: Response | string = installed ? await this.asset(repo.base, selected.archiveAssetId, signal, true) : await this.asset(repo.base, selected.archiveAssetId, signal);
    let bundle: string | undefined;
    if (typeof source === "string" && installed) {
      try {
        bundle = await stageUpdatePatch(this.ranges(repo.base, selected.archiveAssetId, source), installed, join(directory, "unpacked"), manifest, signal, (done) =>
          this.report({ phase: "patching", version: manifest.version, receivedBytes: done.fetchedBytes, totalBytes: done.totalFetchBytes, reusedBytes: done.reusedBytes }));
      } catch (error) {
        signal.throwIfAborted();
        // A larger download over a connection that went quiet would not finish either.
        if (error instanceof MoguriError && error.code === "update_stalled") throw error;
        // A patch that cannot be trusted or is not worth it never fails the update: the whole archive is downloaded and verified instead.
        console.error(`Moguri is downloading the full update instead of patching: ${error instanceof Error ? error.message : String(error)}`);
        await rm(join(directory, "unpacked"), { recursive: true, force: true });
        this.report({ phase: "downloading", ...base, receivedBytes: 0, totalBytes: manifest.archive.bytes });
      }
    }
    if (!bundle) {
    if (typeof source === "string") source = await this.asset(repo.base, selected.archiveAssetId, signal);
    await this.save(source, archive, manifest.archive.bytes, version, signal);
    this.report({ phase: "verifying", ...base, receivedBytes: manifest.archive.bytes, totalBytes: manifest.archive.bytes });
    bundle = await stageUpdateArchive(archive, join(directory, "unpacked"), manifest, signal);
    }
    await (this.options!.quarantine ?? quarantineUpdate)(bundle, value.id);
    signal.throwIfAborted(); this.record({ ...value, status: "ready", release: selected, stagedBundle: bundle, diagnostic: `Exact release and bundle bytes verified. Unsigned/ad-hoc integrity is not Apple signing or notarization. Installation and restart require separate actual-user review.` });
  }
  private async privateRoot(): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await lstat(this.root);
    if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.() || root.mode & 0o077) throw new MoguriError("update_directory", "The private update resource root changed. No downloaded code was written.");
    return realpath(this.root);
  }
  private async stagingDirectory(id: string): Promise<string> {
    const directory = join(await this.privateRoot(), id); await mkdir(directory, { mode: 0o700 }); return directory;
  }
  /** Reads one small JSON asset, which a release must carry exactly once under this name. */
  private async jsonAsset(base: string, release: Static<typeof Release>, name: string, signal: AbortSignal): Promise<{ id: number; json: unknown }> {
    const matches = release.assets.filter((asset) => asset.name === name);
    if (matches.length !== 1 || matches[0]!.size > 1024 * 1024) throw new MoguriError("update_manifest", `This release has no single bounded ${name}. Nothing was downloaded.`);
    const { id, size } = matches[0]!, bytes = await boundedBody(await this.asset(base, id, signal), size, signal);
    if (bytes.length !== size) throw new MoguriError("update_manifest", `${name} does not match its exact asset size.`);
    try { return { id, json: JSON.parse(bytes.toString("utf8")) }; }
    catch { throw new MoguriError("update_manifest", `${name} is not valid JSON.`); }
  }
  /** Streams one asset into a new private file, up to exactly the byte count its manifest names. */
  private async save(response: Response, path: string, expected: number, version: string, signal: AbortSignal): Promise<void> {
    try {
      const file = await open(path, "wx", 0o600);
      try {
        if (!response.body) throw new MoguriError("update_body", "The actual update asset has no body.");
        const reader = response.body.getReader(); let bytes = 0;
        try {
          while (true) {
            signal.throwIfAborted(); const next = await reader.read(); if (next.done) break; bytes += next.value.byteLength;
            if (bytes > expected) throw new MoguriError("update_asset_limit", "The archive exceeded its exact manifest size. No excess bytes were accepted.");
            await file.writeFile(next.value);
            this.report({ phase: "downloading", version, reusedBytes: 0, receivedBytes: bytes, totalBytes: expected });
          }
          if (bytes !== expected) throw new MoguriError("update_asset_size", "The archive ended before its exact reviewed byte count.");
          await file.sync();
        } finally { await reader.cancel(); reader.releaseLock(); }
      } finally { await file.close(); }
    } finally { await response.body?.cancel(); }
  }
  /**
   * Downloads and verifies the package this installation can use: its exact size and SHA-512 from the manifest, the release workflow's
   * signed attestation, and what the package says it contains. Nothing from it runs before the first two pass.
   */
  private async checkLinux({ value, linux, arch, version, repo, release, automatic, signal }: { value: ApplicationUpdate; linux: LinuxApplication; arch: "arm64" | "x64"; version: string;
    repo: { id: number; base: string }; release: Static<typeof Release>; automatic: boolean; signal: AbortSignal }): Promise<void> {
    const records = [...this.records.values()];
    if (automatic && records.some((record) => record.rolledBack && record.release?.manifest.version === version)) {
      this.record({ ...value, status: "completed", diagnostic: `Moguri ${version} didn't start last time, so automatic checks skip it. Check for updates yourself to try it again.` }); return;
    }
    if (linux.kind === "directory") {
      this.record({ ...value, status: "completed", available: version, diagnostic: `Moguri ${version} is available. This copy of Moguri wasn't installed from a package, so nothing was downloaded.` }); return;
    }
    const kind = linux.kind, stem = linuxStem(version, arch);
    const { id: manifestAssetId, json } = await this.jsonAsset(repo.base, release, `${stem}.manifest.json`, signal);
    const manifest = parse(LinuxUpdateManifestSchema, json), file = manifest.packages[kind];
    const assets = release.assets.filter((asset) => asset.name === file.name);
    if (manifest.version !== version || manifest.arch !== arch || file.name !== `${stem}.${kind === "deb" ? "deb" : "AppImage"}` || assets.length !== 1 || assets[0]!.size !== file.bytes) {
      throw new MoguriError("update_asset_identity", "The manifest, release, architecture and package don't agree. Nothing was downloaded.");
    }
    const ready = `${kind === "deb" ? "The .deb package" : "The AppImage"} is downloaded. Its bytes match the release manifest, and Moguri's release workflow signed it.`;
    const previous = records.filter((record) => record.status === "ready" && record.stagedBundle && record.release);
    for (const record of previous) {
      if (record.release!.manifest.version !== version || basename(record.stagedBundle!) !== file.name || await fileSha512(record.stagedBundle!).catch(() => null) !== file.sha512) continue;
      // The same path keeps a command the user already copied valid.
      this.supersede(previous); this.record({ ...value, status: "ready", release: record.release, stagedBundle: record.stagedBundle, diagnostic: ready }); return;
    }
    const attestation = await this.jsonAsset(repo.base, release, `${stem}.sigstore.json`, signal);
    const root = await this.privateRoot(), trustRoot = await (this.options!.trustRoot ?? (() => sigstoreRoot(join(root, "sigstore"), this.stallMs)))(); signal.throwIfAborted();
    const selected: UpdateRelease = { repositoryId: repo.id, releaseId: release.id, manifestAssetId, archiveAssetId: assets[0]!.id, attestationAssetId: attestation.id, manifest };
    this.record({ ...value, status: "downloading", release: selected });
    const directory = await this.stagingDirectory(value.id), path = join(directory, file.name);
    this.report({ phase: "downloading", version, receivedBytes: 0, totalBytes: file.bytes, reusedBytes: 0 });
    await this.save(await this.asset(repo.base, selected.archiveAssetId, signal), path, file.bytes, version, signal);
    this.report({ phase: "verifying", version, receivedBytes: file.bytes, totalBytes: file.bytes, reusedBytes: 0 });
    try {
      if (await fileSha512(path) !== file.sha512) throw new MoguriError("update_digest", `${file.name} doesn't match the release's SHA-512. Nothing was installed.`, 409);
      verifyPackageAttestation(attestation.json, { name: file.name, sha256: await fileDigest(path, "sha256"), version }, trustRoot);
      if (kind === "appimage") await chmod(path, 0o700);
      await inspectLinuxPackage({ kind, path, version, arch, workDirectory: directory, readers: this.options!.packageReaders });
    } catch (error) { await rm(path, { force: true }); throw error; }
    signal.throwIfAborted();
    this.supersede(previous); this.record({ ...value, status: "ready", release: selected, stagedBundle: path, diagnostic: ready });
  }
  private supersede(records: ApplicationUpdate[]): void {
    for (const record of records) this.record({ ...record, status: "completed", diagnostic: `A later check replaced this download of Moguri ${record.release!.manifest.version}.` });
  }
  async installPreview(id: string): Promise<UpdateInstallReview> {
    const value = this.read(id), linux = this.options?.linux, destination = this.installedAt();
    if (await this.detectManager()) throw new MoguriError("update_homebrew_managed", homebrewDiagnostic, 409);
    if (this.blocked || linux && !destination) throw new MoguriError("update_install_manual", `${this.status().manual?.reason ?? this.blocked ?? "Moguri can't replace this installation itself."} Nothing was replaced.`, 409);
    if (!destination || !linux && process.platform !== "darwin") throw new MoguriError("update_install_unqualified", "An unpackaged/source runtime cannot replace the checkout. Installation needs the actual owned packaged application.", 409);
    if (value.status !== "ready" || !value.release || !value.stagedBundle || this.installer) throw new MoguriError("update_install_state", "Review one actual verified ready bundle; original partial/consumed installations cannot replay.", 409);
    if (!semver.gt(value.release.manifest.version, this.options!.version)) throw new MoguriError("update_downgrade", `Moguri ${this.options!.version} is running, so ${value.release.manifest.version} is not an update. Nothing was replaced.`, 409);
    const manifest = value.release.manifest;
    if ("packages" in manifest) return this.appImagePreview(id, destination, value.stagedBundle, manifest);
    const metadata = await lstat(destination);
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || metadata.uid !== process.getuid?.() || await realpath(destination) !== destination || basename(destination) !== "Moguri.app") throw new MoguriError("update_install_root", "The actual packaged destination changed ownership or canonical identity. No other application was selected.", 409);
    await access(dirname(destination), constants.W_OK);
    await verifyBundleIdentity(destination, this.options!.version, manifest.arch);
    await verifyStandaloneInstallerRuntime(this.options?.installerRuntime ?? process.execPath);
    await verifyBundleIdentity(value.stagedBundle, manifest.version, manifest.arch);
    const actual = await bundleTreeSha512(value.stagedBundle);
    if (actual !== manifest.bundleSha512) throw new MoguriError("update_bundle_changed", "Actual staged application bytes changed. Review cannot authorize them.", 409);
    const directory = join(dirname(destination), `.Moguri-update-${id}`);
    return reviewed({ id, version: manifest.version, destination, stagedBundle: value.stagedBundle,
      candidateSibling: join(directory, "Moguri.app"), backup: join(directory, "previous.app"), oldBundleSha512: await bundleTreeSha512(destination), bundleSha512: actual });
  }
  private async appImagePreview(id: string, destination: string, staged: string, manifest: LinuxUpdateManifest): Promise<UpdateInstallReview> {
    const { version, arch } = manifest, readers = this.options!.packageReaders;
    if (await realpath(destination) !== destination) throw new MoguriError("update_install_root", "The running AppImage moved or was replaced by a link. Quit Moguri and open it again.", 409);
    try { await inspectLinuxPackage({ kind: "appimage", path: destination, version: this.options!.version, arch, workDirectory: this.root, readers }); }
    catch (error) {
      console.error("Moguri update: the running AppImage's file could not be confirmed:", error instanceof Error ? error.message : error);
      throw new MoguriError("update_install_root", `${destination} is no longer the Moguri ${this.options!.version} that is running, so it was not replaced. Quit Moguri and open it again.`, 409);
    }
    const bundleSha512 = await fileSha512(staged);
    if (bundleSha512 !== manifest.packages.appimage.sha512) throw new MoguriError("update_bundle_changed", "The downloaded AppImage changed after it was verified. Check for updates again. Nothing was replaced.", 409);
    const directory = join(dirname(destination), `.Moguri-update-${id}`);
    return reviewed({ id, version, destination, stagedBundle: staged, candidateSibling: join(directory, "Moguri.AppImage"), backup: join(directory, "previous.AppImage"),
      oldBundleSha512: await fileSha512(destination), bundleSha512, package: "appimage" });
  }
  prepareInstallation(request: UpdateInstallRequest, requestedProfileId: string, requested?: AbortSignal): Promise<{ id: string; journal: string; intentDigest: string }> {
    if (this.preparing) return Promise.reject(new MoguriError("update_install_pending", "The original installer preparation is already owned. No duplicate was started.", 409));
    const abort = new AbortController(), signal = requested ? AbortSignal.any([abort.signal, requested]) : abort.signal;
    const done = this.performPreparation(request, requestedProfileId, signal).finally(() => { this.preparing = undefined; });
    this.preparing = { abort, done }; return done;
  }
  private async performPreparation(request: UpdateInstallRequest, requestedProfileId: string, signal: AbortSignal): Promise<{ id: string; journal: string; intentDigest: string }> {
    if (this.closed || this.active || this.hasPendingInstallation()) throw new MoguriError("update_install_pending", "Finish original owned work or inspect its unconfirmed installation before a new install.", 409);
    const review = await this.installPreview(request.id);
    signal.throwIfAborted();
    if (review.package === "appimage" && process.env.MOGURI_TEST_WINDOW !== "hidden" && !(request.session?.HOME && request.session.PATH && (request.session.DISPLAY || request.session.WAYLAND_DISPLAY))) {
      throw new MoguriError("update_install_session", "Install this update from the Moguri window. Nothing else can say which display the new version opens on.", 409);
    }
    if (review.digest !== request.expectedDigest) throw new MoguriError("update_install_review_changed", "The actual old/staged bundle bytes or destination changed. Review again before installation.", 409);
    if (this.installer || this.hasPendingInstallation()) throw new MoguriError("update_install_pending", "Another original installation was admitted during review. No duplicate helper was started.", 409);
    const value = this.read(request.id), helperDirectory = join(await realpath(this.root), `installer-${value.id}`), journal = join(helperDirectory, "journal.json");
    this.record({ ...value, status: "installing", installation: { review, helperDirectory, journal, requestedProfileId }, diagnostic: "Actual user confirmed the exact old/new bundle bytes and restart. Preparing the original trusted installer; effects are not yet complete." });
    try {
      await mkdir(helperDirectory, { mode: 0o700 });
      await mkdir(dirname(review.candidateSibling), { mode: 0o700 });
      const appImage = review.package === "appimage", digest = appImage ? fileSha512 : bundleTreeSha512;
      if (appImage) {
        await copyFile(review.stagedBundle, review.candidateSibling, constants.COPYFILE_EXCL);
        await chmod(review.candidateSibling, (await lstat(review.destination)).mode & 0o755 | 0o700);
        const file = await open(review.candidateSibling, "r"); try { await file.sync(); } finally { await file.close(); }
      } else await cp(review.stagedBundle, review.candidateSibling, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
      signal.throwIfAborted();
      if (await digest(review.candidateSibling) !== review.bundleSha512) throw new Error("The actual same-filesystem candidate copy changed. No application was replaced.");
      if (!appImage) await (this.options?.quarantine ?? quarantineUpdate)(review.candidateSibling, value.id);
      const runtime = join(helperDirectory, "node"), helper = join(helperDirectory, "installer.mjs");
      const sourceRuntime = this.options?.installerRuntime ?? process.execPath, sourceHelper = this.options?.installerSource ?? fileURLToPath(new URL("./update-installer.mjs", import.meta.url));
      const runtimeDigest = await fileSha512(sourceRuntime), helperDigest = await fileSha512(sourceHelper);
      await copyFile(sourceRuntime, runtime, constants.COPYFILE_EXCL); await chmod(runtime, 0o700);
      await copyFile(sourceHelper, helper, constants.COPYFILE_EXCL); await chmod(helper, 0o600);
      if (await fileSha512(runtime) !== runtimeDigest || await fileSha512(helper) !== helperDigest) throw new Error("The copied current trusted installer/runtime did not verify.");
      const intent: UpdateInstallerIntent = { schemaVersion: 1, id: value.id, keyId: this.keyId, version: review.version, arch: value.release!.manifest.arch,
        destination: review.destination, candidate: review.candidateSibling, backup: review.backup, journal, oldBundleSha512: review.oldBundleSha512, bundleSha512: review.bundleSha512,
        servicePid: process.pid, desktopPid: request.desktopPid, runtime: { path: runtime, sha512: runtimeDigest }, helper: { path: helper, sha512: helperDigest },
        ...(appImage ? { package: "appimage" as const, session: request.session, store: { path: await realpath(this.store.path), schema: Number(this.store.db.prepare("PRAGMA user_version").get()?.user_version) } } : {}) };
      const text = JSON.stringify(intent), intentDigest = createHash("sha256").update(text).digest("hex"), intentPath = join(helperDirectory, "intent.json"), file = await open(intentPath, "wx", 0o600);
      try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
      await writeInstallJournal(journal, { schemaVersion: 1, id: value.id, intentDigest, state: "prepared", diagnostic: null });
      signal.throwIfAborted();
      if (await digest(review.destination) !== review.oldBundleSha512) throw new Error("The actual current app changed during trusted helper preparation. No copied runtime or replacement was executed.");
      const child = spawn(runtime, [helper, intentPath, intentDigest], { cwd: helperDirectory, stdio: ["ignore", "ignore", "pipe", "ipc"], env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME,
        ...(process.env.MOGURI_TEST_WINDOW === "hidden" ? { MOGURI_TEST_WINDOW: "hidden" } : {}),
      } });
      let stderr = "";
      child.stderr!.on("data", (value: Buffer) => { stderr = (stderr + value.toString("utf8").replace(/[\u0000-\u0008\u000b-\u001f]/g, "")).slice(-4096); });
      this.installer = { child, id: value.id, digest: intentDigest, journal, armed: false };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("The exact trusted installer did not acknowledge its prepared intent.")), 10_000);
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
        child.once("exit", (code, signal) => { clearTimeout(timer); reject(new Error(`The original installer exited before preparation acknowledgement (${signal ?? code}). ${stderr.trim()} No replacement was admitted.`)); });
        child.on("message", (message: unknown) => {
          if (message && typeof message === "object" && "type" in message && message.type === "ready" && "id" in message && message.id === value.id && "intentDigest" in message && message.intentDigest === intentDigest) { clearTimeout(timer); resolve(); }
        });
      });
      signal.throwIfAborted();
      this.record({ ...this.read(value.id), installation: { ...this.read(value.id).installation!, helperPid: child.pid, intentDigest } });
      return { id: value.id, journal, intentDigest };
    } catch (error) {
      if (this.installer?.child.connected) this.installer.child.disconnect(); this.installer?.child.unref();
      const diagnostic = error instanceof Error ? error.message : "Original installer preparation is unconfirmed. Stage/sibling/backup intent was retained; no replay is permitted.";
      // The helper replaces the app only after armInstallation, which never runs once preparation fails, so the current app is untouched.
      this.record({ ...this.read(value.id), status: "failed", diagnostic: `${diagnostic} The current app was not replaced; check for updates again.` });
      throw new MoguriError("update_install_partial", `Original installer preparation failed: ${diagnostic} The current app was not replaced and nothing was retried.`, 409);
    }
  }
  /**
   * The install reply never reached the desktop, so nothing will confirm or arm this install. The unarmed helper is disconnected (it then
   * records a partial journal and exits without touching the app) and the install is recorded as failed so later checks are not blocked.
   */
  async abandonInstallation(id: string): Promise<void> {
    const owned = this.installer;
    if (owned?.id === id && !owned.armed) {
      this.installer = undefined;
      if (owned.child.connected) owned.child.disconnect();
      if (owned.child.exitCode === null && owned.child.signalCode === null) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000); owned.child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      owned.child.stderr?.destroy(); owned.child.unref();
    } else if (owned?.id === id) return;
    const current = this.records.get(id);
    if (!current || !pendingInstallation(current)) return;
    console.error("Moguri update: the install reply was lost before the app confirmed it; the unarmed installer was cancelled.");
    this.record({ ...current, status: "failed", diagnostic: "The install reply was lost before Moguri confirmed it, so the installer was cancelled and the current app was not replaced. Check for updates again." });
  }
  async armInstallation(): Promise<void> {
    const owned = this.installer;
    if (!owned || !owned.child.connected || owned.child.exitCode !== null || owned.armed) throw new Error("The exact original prepared installer is not connected. No substitute was armed.");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The original installer did not durably acknowledge its arm request.")), 10_000);
      owned.child.once("error", (error) => { clearTimeout(timer); reject(error); });
      owned.child.on("message", (message: unknown) => {
        if (message && typeof message === "object" && "type" in message && message.type === "armed" && "id" in message && message.id === owned.id && "intentDigest" in message && message.intentDigest === owned.digest) { clearTimeout(timer); resolve(); }
      });
      owned.child.send({ action: "arm", id: owned.id, intentDigest: owned.digest }, (error) => { if (error) { clearTimeout(timer); reject(error); } });
    });
    owned.armed = true; owned.child.stderr?.destroy(); owned.child.disconnect(); owned.child.unref();
  }
  async close(preserveInstaller = false): Promise<void> {
    this.closed = true; this.active?.abort.abort(); this.preparing?.abort.abort();
    const preparing = this.preparing?.done;
    await this.active?.done;
    await this.cleaning;
    if (preparing) await preparing.catch((error: unknown) => console.error("Original installer preparation ended during shutdown:", error instanceof Error ? error.message : "partial retained preparation"));
    if (this.installer && !preserveInstaller) {
      const child = this.installer.child;
      if (child.connected) child.disconnect();
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("The known original unarmed installer did not confirm exit. Its lease/intent remains retained; no unknown PID was signalled.")), 10_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
        child.once("error", (error) => { clearTimeout(timer); reject(error); });
      });
      child.stderr?.destroy(); child.unref();
    }
  }
}
/**
 * Keeps the update quarantined (0x0081) so Gatekeeper still checks it, and adds the flag Finder sets when an app is moved into place
 * (0x0100). Without it macOS runs the app from an App Translocation mount, which outlives the app and blocks opening the next update.
 */
export async function quarantineUpdate(path: string, id: string): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Native update quarantine is qualified only on macOS.");
  await promisify(execFile)("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0181;${Math.floor(Date.now() / 1000).toString(16)};Moguri;${id}`, path], { timeout: 5000, maxBuffer: 4096 });
}
