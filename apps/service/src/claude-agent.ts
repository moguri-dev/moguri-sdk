import { spawn } from "node:child_process";
import { access, realpath, stat } from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir, userInfo } from "node:os";
import { claudeSignInRefused,
  CLAUDE_AGENT_PROVIDER_ID, claudeAgentModels, claudeAgentPinnedModel, claudeFixedVersion, claudeModelRefusal, defaultClaudeAgentSettings, parseClaudeModels, isRecord, MoguriError, MOGURI_HARNESS_VARIABLE, ULTRACODE_CLAUDE_CODE_VERSION,
  type AgentAuthMethod, type ClaudeAgentSettings, type ClaudeInstallation, type ClaudeReportedModel, type ClaudeSignIn, type ClaudeUpdateResult, type Controls, type ModelOffering, type ModelProvider, type ToolCall,
} from "../../../packages/protocol/src/index.ts";
import { canonicalPathSync, pathInRoot } from "../../../packages/client/src/private-files.ts";
import { OWNED_SPAWN, ownChild, signalTree } from "./process-tree.ts";
import { findWindowsProgram, hostProgram } from "./windows-programs.ts";
import { environmentValue, hostSessionEnvironment, hostSessionVariables } from "../../../packages/client/src/host-environment.ts";
import { relative } from "../../../packages/client/src/host-paths.ts";
import { claimClaudeInstall, claudeInstallBusy, claudeInstallMark, claudeInstallUpdating, claudeReleaseChannel, claudeUpdatePlan, holdClaudeInstall, latestClaudeVersion, olderVersion, refreshClaudeInstall, runClaudeUpdater, runningClaudeSessions, type ClaudeUpdatePlan } from "./claude-update.ts";

export interface ClaudeAgentOptions {
  /** Absolute executable used instead of discovery. Generated fixtures use this; product users set it in Settings. */
  executable?: string;
  /** Absolute paths searched after PATH. Defaults to the documented Claude Code install locations. */
  installLocations?: string[];
  workerPath?: string;
  environment?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  /** D128: the variable that points Claude Code at the active account's configuration directory; empty for the default account. */
  account?: () => Record<string, string>;
  /** D130: the account variables of every account, to look for running sessions before an update. */
  accounts?: () => Record<string, string>[];
  /** D130: how many turns run on Claude Code in this profile. */
  running?: () => number;
  /** D130: reads the newest released version. A generated `executable` asks nobody unless a test supplies this. */
  latestVersion?: (channel: "latest" | "stable", signal: AbortSignal) => Promise<string | null>;
  updateTimeoutMs?: number;
  /** How often Moguri looks for a Claude Code that changed outside it (30 s), and tries a waiting automatic update again (10 min). */
  watchMs?: number;
  updateRetryMs?: number;
  /** D153: how long a sign-in waits for the user in the browser (10 min). */
  signInTimeoutMs?: number;
}
export interface ClaudeAgentReadiness { executable: string; version: string; authMethod: AgentAuthMethod;
  /** The subscription Claude Code names in its status, for example "max"; null for an API key or cloud account. */
  plan: string | null }
export const MINIMUM_CLAUDE_CODE_VERSION = [2, 1, 0] as const;
const authMethods = new Set<AgentAuthMethod>(["none", "claude.ai", "oauth_token", "api_key", "api_key_helper", "third_party"]);
const passthrough = /^(?:ANTHROPIC_|CLAUDE_|AWS_|CLOUD_ML_|GOOGLE_|VERTEX_|AZURE_|BEDROCK_|DISABLE_|MAX_THINKING_TOKENS$|NODE_EXTRA_CA_CERTS$|SSL_CERT_FILE$|HTTPS?_PROXY$|NO_PROXY$|https?_proxy$|no_proxy$)/;
const basics = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"];

export function defaultInstallLocations(home = homedir()): string[] {
  return [join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
}
/** Only the user's own shell variables and the harness's documented auth/config variables reach it; Moguri's control-plane secrets never do. */
export function harnessEnvironment(base: NodeJS.ProcessEnv, executable: string, allowed: RegExp): Record<string, string> {
  const environment: Record<string, string> = hostSessionVariables(base);
  for (const [key, value] of Object.entries(base)) if (value !== undefined && (basics.includes(key) || allowed.test(key))) environment[key] = value;
  const directories = [resolve(executable, ".."), ...(process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]), join(base.HOME ?? homedir(), ".local", "bin"), ...(environmentValue(base, "PATH") ?? "/usr/bin:/bin").split(delimiter)];
  environment.PATH = [...new Set(directories.filter(Boolean))].join(delimiter);
  environment.HOME ??= homedir();
  // The desktop starts the service with only PATH and HOME. Harnesses that keep sign-in in the macOS
  // login keychain (Claude Code) look it up by account name, so a missing USER reads as signed out.
  const account = environment.USER ?? environment.LOGNAME ?? currentAccount();
  if (account) { environment.USER ??= account; environment.LOGNAME ??= account; }
  delete environment.MOGURI_TOKEN;
  return environment;
}
function currentAccount(): string | undefined {
  try { return userInfo().username || undefined; } catch { return undefined; }
}
/** The environment of a `claude` command Moguri runs on the user's behalf without owning a session: listing, stopping, a background prompt. */
export const claudeCliEnvironment = (base: NodeJS.ProcessEnv, executable: string) => harnessEnvironment(base, executable, passthrough);
/** D127: Moguri's own Claude Code runs carry a marker, so the user's hook for external sessions skips them. */
export const claudeAgentEnvironment = (base: NodeJS.ProcessEnv, executable: string): Record<string, string> => ({ ...claudeCliEnvironment(base, executable), [MOGURI_HARNESS_VARIABLE]: "1" });
export async function executableFile(path: string): Promise<string | null> {
  try {
    await access(path, constants.X_OK);
    const canonical = await realpath(path);
    return (await stat(canonical)).isFile() ? canonical : null;
  } catch { return null; }
}
export async function resolveClaudeExecutable(settings: ClaudeAgentSettings, options: ClaudeAgentOptions = {}, environment: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return resolveHarnessExecutable("claude", options.executable ?? settings.executablePath, options.installLocations ?? defaultInstallLocations(environment.HOME ?? homedir()), environment);
}
/** The same folders on Windows, plus where npm puts global commands. A path without a drive letter means the current drive, which nobody vouches for. */
function windowsInstallFolders(locations: string[], environment: NodeJS.ProcessEnv): string[] {
  const roaming = environmentValue(environment, "APPDATA");
  return [...new Set([...locations.map((path) => dirname(path)), ...(roaming ? [join(roaming, "npm")] : [])])].filter((path) => /^[a-z]:\\/i.test(path));
}
/** An explicit absolute path wins; otherwise PATH, then the harness's documented install locations. Never a shell lookup. */
export async function resolveHarnessExecutable(name: string, explicit: string | null | undefined, installLocations: string[], environment: NodeJS.ProcessEnv): Promise<string | null> {
  if (explicit) {
    if (!isAbsolute(explicit)) throw new MoguriError("agent_harness_path", "Set an absolute executable path. No relative or shell lookup was attempted.", 400);
    return executableFile(explicit);
  }
  if (process.platform === "win32") {
    const found = findWindowsProgram(name, environment) ?? findWindowsProgram(name, { PATH: windowsInstallFolders(installLocations, environment).join(delimiter), PATHEXT: ".EXE;.CMD" });
    return found && executableFile(found);
  }
  const candidates = [...(environment.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry)).map((entry) => join(entry, name)), ...installLocations];
  for (const candidate of candidates) {
    const found = await executableFile(candidate);
    if (found) return found;
  }
  return null;
}
/** With `ask`, the input is sent on stdin and the process is ended as soon as `answered` accepts its output. */
export async function runClaudeProbe(executable: string, args: string[], environment: Record<string, string>, signal: AbortSignal, timeoutMs = 10_000,
  options: { limit?: number; ask?: { input: string; answered: (stdout: string) => boolean } } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  signal.throwIfAborted();
  const program = hostProgram(executable, args);
  const child = ownChild(spawn(program.command, program.args, { cwd: environment.HOME, env: environment, ...OWNED_SPAWN, stdio: [options.ask ? "pipe" : "ignore", "pipe", "pipe"], windowsVerbatimArguments: program.windowsVerbatimArguments }));
  let stdout = "", stderr = "", stopped = false, answered = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const kill = (name: NodeJS.Signals) => {
    if (child.pid && signalTree(child.pid, name) === "unconfirmed") console.error("Claude Code probe cleanup unconfirmed.");
  };
  const stop = () => { if (stopped) return; stopped = true; kill("SIGTERM"); setTimeout(() => kill("SIGKILL"), 1500).unref(); };
  const timer = setTimeout(stop, timeoutMs);
  signal.addEventListener("abort", stop, { once: true });
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    if (answered) return;
    if (stdout.length < (options.limit ?? 64 * 1024)) stdout += chunk; else stop();
    if (!options.ask?.answered(stdout)) return;
    answered = true; clearTimeout(timer); child.stdin?.end();
    timers.push(setTimeout(() => kill("SIGTERM"), 2000), setTimeout(() => kill("SIGKILL"), 3500));
  });
  child.stdin?.on("error", () => {}).write(options.ask!.input);
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
  try {
    const code = await new Promise<number | null>((resolveCode, reject) => {
      child.once("error", (error) => reject(new MoguriError("claude_agent_unavailable", `Claude Code could not start: ${error.message}.`, 503)));
      child.once("close", resolveCode);
    });
    if (stopped) throw new MoguriError(signal.aborted ? "claude_agent_cancelled" : "claude_agent_timeout", "The Claude Code status probe was stopped before it answered. No session was started.", 409);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); timers.forEach(clearTimeout); signal.removeEventListener("abort", stop); }
}
const MODEL_LIST_REQUEST = "moguri_models";
const modelListAnswer = (stdout: string): Record<string, unknown> | null => {
  for (const line of stdout.split("\n").slice(0, -1)) {
    if (!line.includes(MODEL_LIST_REQUEST)) continue;
    try {
      const message: unknown = JSON.parse(line);
      if (isRecord(message) && message.type === "control_response" && isRecord(message.response) && message.response.request_id === MODEL_LIST_REQUEST) return message.response;
    } catch { /* Not a control frame. */ }
  }
  return null;
};
/**
 * D130. The models the installed Claude Code offers this account, from its `initialize` answer. No prompt is sent, so there is no model
 * call and no saved session. Safe mode and the other switches keep the user's hooks, plugins and MCP servers out; the user's own settings
 * are still read, because they can restrict or rename the models.
 */
export async function readClaudeModels(executable: string, environment: Record<string, string>, signal: AbortSignal, timeoutMs?: number): Promise<ClaudeReportedModel[]> {
  const args = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--no-session-persistence", "--setting-sources", "user",
    "--strict-mcp-config", "--tools", "", "--settings", JSON.stringify({ disableAllHooks: true })];
  const result = await runClaudeProbe(executable, args, { ...environment, CLAUDE_CODE_SAFE_MODE: "1", CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1", DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, signal, timeoutMs,
    { limit: 1024 * 1024, ask: { input: `${JSON.stringify({ type: "control_request", request_id: MODEL_LIST_REQUEST, request: { subtype: "initialize" } })}\n`, answered: (stdout) => modelListAnswer(stdout) !== null } });
  const answer = modelListAnswer(result.stdout), body = isRecord(answer?.response) ? answer.response : null, models = answer?.subtype === "success" ? parseClaudeModels(body?.models) : null;
  if (!models) throw new MoguriError("claude_agent_models", answer ? "Claude Code answered without a usable model list." :
    claudeSignInRefused(result.stderr) ? "Its sign-in was refused." : "Claude Code ended without answering.", 409);
  return models;
}
export function parseClaudeVersion(output: string): string | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(output);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}
export function supportedClaudeVersion(version: string, floor: readonly number[] = MINIMUM_CLAUDE_CODE_VERSION): boolean {
  const parts = version.split(".").map(Number);
  for (const [index, minimum] of floor.entries()) {
    if ((parts[index] ?? 0) > minimum) return true;
    if ((parts[index] ?? 0) < minimum) return false;
  }
  return true;
}
/**
 * D125. The start frame's Ultracode field for a chat's controls. An installed Claude Code that cannot turn Ultracode on from a setting
 * fails the start: the user asked for it, so it is never dropped silently.
 */
export function claudeStartUltracode(controls: Pick<Controls, "ultracode">, version: string): { ultracode?: true } {
  if (!controls.ultracode) return {};
  if (!supportedClaudeVersion(version, ULTRACODE_CLAUDE_CODE_VERSION)) {
    throw new MoguriError("claude_agent_ultracode", `Ultracode needs Claude Code ${ULTRACODE_CLAUDE_CODE_VERSION.join(".")} or later, and this is ${version}. Update Claude Code in Settings, Models, Providers, or turn Ultracode off with /ultracode off. Nothing was started.`, 409);
  }
  return { ultracode: true };
}
/** Reads only authMethod; account email, organization and tokens are never retained. */
export function parseAuthStatus(code: number | null, stdout: string): AgentAuthMethod {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return code === 0 ? "unknown" : "none"; }
  const method = isRecord(value) && typeof value.authMethod === "string" && authMethods.has(value.authMethod as AgentAuthMethod) ? value.authMethod as AgentAuthMethod : code === 0 ? "unknown" : "none";
  return code === 0 ? method : "none";
}
/** The plan name in `claude auth status`, kept only for the plan usage view (D104). */
export function parseAuthPlan(stdout: string): string | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return isRecord(value) && typeof value.subscriptionType === "string" && /^[\w -]{1,64}$/.test(value.subscriptionType) ? value.subscriptionType : null;
  } catch { return null; }
}

export class ClaudeAgentProvider {
  readonly id = CLAUDE_AGENT_PROVIDER_ID;
  onChange = () => {};
  readiness: ClaudeAgentReadiness | null = null;
  private status: ModelProvider["status"] = "disconnected";
  private diagnostic: string | null = null;
  private task?: Promise<void>;
  private abort = new AbortController();
  private signature: string;
  private closed = false;
  private reported: ClaudeReportedModel[] | null = null;
  private modelsDiagnostic: string | null = null;
  /** The install found last. It stays known during a check, and when Claude Code is signed out or too old to use. */
  private install: { executable: string; version: string; plan: ClaudeUpdatePlan } | null = null;
  private latest: string | null = null;
  private lastUpdate: ClaudeUpdateResult | null = null;
  /** The release an automatic update already failed to install; it is not tried again for the same one. */
  private failedAutomatic: string | null = null;
  private recheck?: ReturnType<typeof setInterval>;
  private watch?: ReturnType<typeof setInterval>;
  /** The program the last check read, so a change made outside Moguri is noticed. */
  private mark: string | null = null;
  private noticing = false;
  private signedOut = false;
  private signing: AbortController | null = null;
  private lastSignIn: ClaudeSignIn["last"] = null;
  private waiting: { reason: string; automatic: boolean; confirmNoSessions: boolean } | null = null;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly release: () => void;
  constructor(private readonly settings: () => ClaudeAgentSettings | undefined, private readonly options: ClaudeAgentOptions = {}) {
    this.signature = this.configurationSignature();
    this.release = holdClaudeInstall({ executable: () => this.install?.executable ?? null, running: () => this.options.running?.() ?? 0, refresh: () => this.refresh() });
  }
  get current(): ClaudeAgentSettings { return this.settings() ?? defaultClaudeAgentSettings(); }
  get enabled(): boolean { return this.current.enabled; }
  get discovering(): boolean { return Boolean(this.task); }
  private account(): Record<string, string> { return this.options.account?.() ?? {}; }
  private configurationSignature() { const { autoUpdate: _, ...settings } = this.current; return JSON.stringify([settings, this.account()]); }
  /** The installed executable and the environment it gets, for a status probe of an account other than the active one. */
  async installation(): Promise<{ executable: string; environment: Record<string, string>; timeoutMs?: number } | null> {
    const base = this.options.environment ?? process.env, executable = await resolveClaudeExecutable(this.current, this.options, base);
    return executable ? { executable, environment: claudeAgentEnvironment(base, executable), timeoutMs: this.options.probeTimeoutMs } : null;
  }
  provider(enabled: boolean): ModelProvider {
    return { id: CLAUDE_AGENT_PROVIDER_ID, name: "Claude Agent", source: "claude-agent", scope: "agent", endpointId: null, enabled: enabled && this.enabled,
      status: this.status, diagnostic: this.diagnostic, ...(this.installed ? { installation: this.installed } : {}) };
  }
  private get installed(): ClaudeInstallation | null {
    if (!this.enabled || !this.install) return null;
    const { version, executable, plan } = this.install, { method, command, run, channel } = plan;
    const reason = plan.reason ?? (this.updatesDisabled ? "Updates are turned off for this Claude Code (DISABLE_UPDATES)." : null);
    return { version, latest: this.latest, channel, outdated: this.latest !== null && olderVersion(version, this.latest), models: this.reported ? "reported" : "aliases", modelsDiagnostic: this.modelsDiagnostic,
      update: { method, command, available: Boolean(run) && reason === null, reason, running: claudeInstallUpdating(executable),
        ...(this.waiting ? { waiting: { reason: this.waiting.reason, automatic: this.waiting.automatic } } : {}), last: this.lastUpdate },
      signIn: { signedOut: this.signedOut, available: this.signInProblem === null, reason: this.signInProblem, running: this.signing !== null, last: this.lastSignIn } };
  }
  private get signInProblem(): string | null {
    const environment = this.options.environment ?? process.env;
    return process.env.MOGURI_CONTAINER === "1" ? "Moguri runs in a container here, which has no browser." :
      process.platform === "linux" && !["DISPLAY", "WAYLAND_DISPLAY", "BROWSER"].some((name) => environment[name]) ? "This computer has no desktop session to open a browser in." : null;
  }
  private get updatesDisabled(): boolean { return /^(?:1|true|yes|on)$/i.test((this.options.environment ?? process.env).DISABLE_UPDATES ?? ""); }
  offerings(enabled: boolean): ModelOffering[] {
    const available = enabled && this.enabled && this.status === "connected" && Boolean(this.readiness);
    return claudeAgentModels(this.reported).map(({ model, offered }) => ({ model, available: available && offered }));
  }
  /** D130. An alias is always accepted, because Claude Code resolves it. An exact version must be in the list Claude Code reported last. */
  requireModel(modelId: string | null): void {
    const pinned = claudeAgentPinnedModel(modelId);
    if (!pinned || this.reported?.some((model) => model.value === pinned || model.resolvedModel === pinned)) return;
    void this.noticeChange();
    throw new MoguriError("claude_agent_model", claudeModelRefusal(this.installed, pinned), 409);
  }
  synchronize(): void {
    this.scheduleRecheck(true);
    if (this.waiting?.automatic && this.current.autoUpdate !== true) { this.stopWaiting(); this.onChange(); }
    const signature = this.configurationSignature();
    if (signature === this.signature || this.closed) return;
    this.signature = signature;
    void this.refresh().catch(() => {});
  }
  async refresh(signal?: AbortSignal): Promise<void> {
    if (this.closed) return;
    this.abort.abort(); this.abort = new AbortController();
    const owned = this.abort.signal, combined = signal ? AbortSignal.any([signal, owned]) : owned;
    this.reported = null; this.modelsDiagnostic = null; this.scheduleRecheck(); this.scheduleWatch();
    if (!this.enabled) { this.stopWaiting(); this.mark = null; this.readiness = null; this.install = null; this.latest = null; this.status = "disconnected"; this.diagnostic = null; this.onChange(); return; }
    this.status = "connecting"; this.diagnostic = "Checking the installed Claude Code version and sign-in status. No session or model call is running."; this.readiness = null; this.onChange();
    const task = this.probe(combined).then((result) => {
      if (owned.aborted || this.closed) return;
      this.signedOut = result.signedOut === true; this.readiness = result.readiness; this.status = result.status; this.diagnostic = result.diagnostic;
      void this.checkRelease(owned);
    }, (error: unknown) => {
      if (owned.aborted || this.closed) return;
      this.signedOut = false; this.readiness = null; this.status = "error";
      this.diagnostic = error instanceof MoguriError ? error.message : "Claude Code status could not be read. Check the installation, then refresh. No session was started.";
      console.error("Claude Agent probe failed:", error instanceof MoguriError ? error.code : "claude_agent_probe");
    }).finally(() => { if (this.task === task) this.task = undefined; if (!this.closed) this.onChange(); });
    this.task = task;
    await task;
  }
  private async probe(signal: AbortSignal): Promise<{ readiness: ClaudeAgentReadiness | null; status: ModelProvider["status"]; diagnostic: string | null; signedOut?: true }> {
    const base = this.options.environment ?? process.env, executable = await resolveClaudeExecutable(this.current, this.options, base);
    this.mark = await claudeInstallMark(executable);
    if (!executable) return { readiness: null, status: "disconnected", diagnostic: this.current.executablePath ?
      "The configured Claude Code executable is missing or not executable. Fix the path in Settings, then refresh." :
      "Claude Code was not found on PATH or its documented install locations. Install it from https://code.claude.com/docs/en/setup or set its absolute path in Settings, then refresh." };
    const environment = { ...claudeAgentEnvironment(base, executable), ...this.account() }, timeout = this.options.probeTimeoutMs;
    const versionResult = await runClaudeProbe(executable, ["--version"], environment, signal, timeout);
    const version = versionResult.code === 0 ? parseClaudeVersion(versionResult.stdout) : null;
    if (!version) return { readiness: null, status: "error", diagnostic: "The executable did not report a Claude Code version. Point Settings at the official, unmodified Claude Code." };
    const plan = claudeUpdatePlan(executable, base, await claudeReleaseChannel(environment));
    signal.throwIfAborted();
    if (this.install?.plan.channel !== plan.channel) this.latest = null;
    this.install = { executable, version, plan };
    if (!supportedClaudeVersion(version)) return { readiness: null, status: "error", diagnostic: `Claude Code ${version} is older than the supported ${MINIMUM_CLAUDE_CODE_VERSION.join(".")}. Update it with its own installer, then refresh.` };
    const status = await runClaudeProbe(executable, ["auth", "status"], environment, signal, timeout);
    const authMethod = parseAuthStatus(status.code, status.stdout);
    if (authMethod === "none") return { readiness: null, status: "disconnected", signedOut: true,
      diagnostic: `Claude Code ${version} is installed but not signed in. Sign in from the Moguri desktop app, or run \`claude auth login\` in your own terminal, then refresh. Moguri never collects Claude credentials.` };
    const models = await readClaudeModels(executable, environment, signal, timeout).catch((error: unknown) => {
      signal.throwIfAborted();
      this.modelsDiagnostic = `The model list of Claude Code ${version} could not be read, so only the model families are offered. ${error instanceof MoguriError ? error.message : "Refresh to try again."}`;
      console.error("Claude Code model list failed:", error instanceof MoguriError ? error.code : "claude_agent_models");
      return null;
    });
    this.reported = models;
    return { readiness: { executable, version, authMethod, plan: parseAuthPlan(status.stdout) }, status: "connected", diagnostic: null };
  }
  private scheduleRecheck(now = false): void {
    const wanted = this.enabled && this.current.autoUpdate === true && !this.closed;
    if (wanted === Boolean(this.recheck)) return;
    clearInterval(this.recheck); this.recheck = undefined;
    if (!wanted) return;
    this.recheck = setInterval(() => this.checkAgain(), 6 * 60 * 60_000);
    this.recheck.unref();
    if (now) this.checkAgain();
  }
  private scheduleWatch(): void {
    if (this.enabled === Boolean(this.watch)) return;
    clearInterval(this.watch); this.watch = undefined;
    if (!this.enabled) return;
    this.watch = setInterval(() => void this.noticeChange(), this.options.watchMs ?? 30_000);
    this.watch.unref();
  }
  /** D139. Reads the version and models again when the program is another one than the last check read. Looks at files only. */
  private async noticeChange(): Promise<void> {
    if (this.noticing || this.closed || !this.enabled || this.task || this.install && claudeInstallUpdating(this.install.executable)) return;
    this.noticing = true;
    try {
      const mark = await claudeInstallMark(await resolveClaudeExecutable(this.current, this.options, this.options.environment ?? process.env));
      if (!mark || mark === this.mark || this.closed || this.task) return;
      const known = this.install?.executable;
      if (known) await refreshClaudeInstall(known); else await this.refresh();
    } catch (error) { console.error("Claude Code change check failed:", error instanceof Error ? error.message : "unknown error"); }
    finally { this.noticing = false; }
  }
  private stopWaiting(): void { clearTimeout(this.retry); this.retry = undefined; this.waiting = null; }
  /** Keeps an update until `ready`, then starts it. An automatic one that cannot start then is tried again at the next check. */
  private wait(reason: string, options: { automatic?: boolean; confirmNoSessions?: boolean }, everyMs: number, ready: () => boolean): void {
    if (this.closed) return;
    if (options.automatic && this.waiting?.reason !== reason) console.log(`Claude Code update waits: ${reason}`);
    clearTimeout(this.retry);
    this.waiting = { reason, automatic: options.automatic === true, confirmNoSessions: options.confirmNoSessions === true };
    const again = () => {
      if (!ready()) { this.retry = setTimeout(again, everyMs); this.retry.unref(); return; }
      void this.startUpdate(options).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "The update was not started.", { version } = this.install ?? {};
        console.error("Claude Code update after waiting:", error instanceof MoguriError ? error.code : message);
        if (version && !options.automatic) this.lastUpdate = { outcome: "failed", from: version, to: version, at: new Date().toISOString(), error: message, automatic: false };
        this.stopWaiting(); if (!this.closed) this.onChange();
      });
    };
    this.retry = setTimeout(again, everyMs); this.retry.unref();
    this.onChange();
  }
  private checkAgain(): void { if (this.install && !this.task) void this.checkRelease(this.abort.signal); }
  /** Compares the installed version with the newest release of its channel. Not awaited by a refresh, so being offline delays nothing. */
  private async checkRelease(signal: AbortSignal): Promise<void> {
    const read = this.options.latestVersion ?? (this.options.executable ? null : latestClaudeVersion), install = this.install;
    if (!read || !install || this.updatesDisabled || (this.options.environment ?? process.env).CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) return;
    try {
      const latest = await read(install.plan.channel, signal);
      if (signal.aborted || this.closed || this.install !== install) return;
      this.latest = latest; this.onChange();
      if (latest && olderVersion(install.version, latest) && this.current.autoUpdate === true && this.failedAutomatic !== latest && this.installed?.update.available &&
        !(this.options.environment ?? process.env).DISABLE_AUTOUPDATER) await this.startUpdate({ automatic: true });
    } catch (error) {
      if (!signal.aborted) console.error("Claude Code release check:", error instanceof MoguriError ? error.code : error instanceof Error ? error.message : "failed");
    }
  }
  /**
   * D130, D139. Starts the install's own updater and returns; `installation.update` then reports progress and the result. It waits for
   * Moguri's own Claude Agent chats. Sessions outside Moguri matter only when the install's files are replaced: the user is asked, and an
   * automatic update waits. The working version stays in use when the update fails.
   */
  async startUpdate(options: { automatic?: boolean; confirmNoSessions?: boolean } = {}): Promise<void> {
    if (!this.enabled) throw new MoguriError("claude_agent_disabled", "Claude Agent is off. Enable it in Settings first.", 409);
    await this.task;
    const automatic = options.automatic === true, installed = this.installed;
    if (!this.install?.plan.run || !installed?.update.available) throw new MoguriError("claude_update_unavailable", `${installed?.update.reason ?? "No installed Claude Code was found to update."}${installed?.update.command ? ` Run: ${installed.update.command}` : ""}`, 409);
    const { executable, version, plan } = this.install, run = plan.run!;
    if (claudeInstallUpdating(executable)) claimClaudeInstall(executable);
    const chats = () => claudeInstallBusy(executable), waitForChats = () => {
      const count = chats();
      if (count) this.wait(`${count} Claude Agent ${count === 1 ? "chat is" : "chats are"} running. The update starts when ${count === 1 ? "it has" : "they have"} finished.`, options, 500, () => chats() === 0);
      return count > 0;
    };
    if (waitForChats()) return;
    const release = claimClaudeInstall(executable);
    let started = false;
    try {
      this.onChange();
      const base = this.options.environment ?? process.env, environment = claudeAgentEnvironment(base, executable);
      if (plan.replaces && !options.confirmNoSessions) {
        const sessions = await this.openSessions(executable, environment);
        if (sessions !== 0) {
          const open = sessions === null ? "Claude Code could not list its open sessions." : `${sessions === 1 ? "1 Claude Code session is" : `${sessions} Claude Code sessions are`} open on this computer.`;
          if (automatic) { this.wait(`${open} This update replaces files they may still need, so Moguri tries again later.`, options, this.options.updateRetryMs ?? 10 * 60_000, () => true); return; }
          throw new MoguriError(sessions === null ? "claude_update_unlisted" : "claude_update_sessions",
            `${open} This update replaces the files Claude Code runs from, so an open session may stop working until you start it again. Nothing was changed.`, 409);
        }
      }
      if (waitForChats()) return;
      if (this.closed) throw new MoguriError("claude_update_closed", "Moguri is closing. Nothing was changed.", 409);
      const updater = Object.fromEntries(Object.entries(base).filter(([key, value]) => plan.method === "homebrew" && key.startsWith("HOMEBREW_") && value !== undefined)) as Record<string, string>;
      started = true; this.stopWaiting();
      void this.finishUpdate(run, { ...environment, ...updater }, { executable, version, automatic, target: this.latest }).finally(async () => {
        release();
        await refreshClaudeInstall(executable);
      });
      this.onChange();
    } finally { if (!started) { release(); if (!this.closed) this.onChange(); } }
  }
  /** Open Claude Code sessions of every account on this computer, or null when Claude Code cannot say. */
  private async openSessions(executable: string, environment: Record<string, string>): Promise<number | null> {
    const accounts = [{}, this.account(), ...this.options.accounts?.() ?? []].filter((entry, index, all) => all.findIndex((other) => JSON.stringify(other) === JSON.stringify(entry)) === index);
    let count = 0;
    for (const account of accounts) {
      const listed = await runClaudeProbe(executable, ["agents", "--json"], { ...environment, ...account }, new AbortController().signal, this.options.probeTimeoutMs, { limit: 8 * 1024 * 1024 }).catch(() => null);
      const sessions = listed?.code === 0 ? runningClaudeSessions(listed.stdout) : null;
      if (sessions === null) return null;
      count += sessions;
    }
    return count;
  }
  /**
   * D153. Runs Claude Code's own `auth login` for the selected account and returns. It opens the browser and keeps the credentials itself;
   * Moguri sees only whether it ended well, and never keeps its output, which names the sign-in page.
   */
  async startSignIn(): Promise<void> {
    if (!this.enabled) throw new MoguriError("claude_agent_disabled", "Claude Agent is off. Enable it in Settings first.", 409);
    if (this.signing) throw new MoguriError("claude_sign_in_running", "A Claude Code sign-in is already waiting for you in the browser.", 409);
    const signing = this.signing = new AbortController();
    try {
      await this.task;
      if (!this.install) throw new MoguriError("claude_sign_in_unavailable", "No installed Claude Code was found to sign in to.", 409);
      if (this.signInProblem) throw new MoguriError("claude_sign_in_unavailable", `${this.signInProblem} Run \`claude auth login\` in a terminal instead.`, 409);
      if (claudeInstallUpdating(this.install.executable)) throw new MoguriError("claude_update_running", "Claude Code is being updated. Sign in when the update has finished.", 409);
      if (this.closed || signing.signal.aborted) throw new MoguriError("claude_sign_in_cancelled", "The sign-in was cancelled.", 409);
    } catch (error) { this.signing = null; throw error; }
    const { executable } = this.install;
    void this.finishSignIn(executable, signing).catch((error: unknown) => console.error("Claude Code sign-in:", error instanceof Error ? error.message : "unknown error"))
      .finally(() => { this.signing = null; if (!this.closed) this.onChange(); });
    this.onChange();
  }
  cancelSignIn(): void { this.signing?.abort(); }
  private async finishSignIn(executable: string, signing: AbortController): Promise<void> {
    const base = this.options.environment ?? process.env, environment = { ...hostSessionEnvironment(base), ...claudeAgentEnvironment(base, executable), ...this.account() };
    let outcome: NonNullable<ClaudeSignIn["last"]>["outcome"] = "failed", error: string | null = null;
    try {
      // Its stdin stays open: it also waits there for a code, and a closed one could end the sign-in early.
      const { code } = await runClaudeProbe(executable, ["auth", "login"], environment, signing.signal, this.options.signInTimeoutMs ?? 10 * 60_000, { ask: { input: "", answered: () => false } });
      if (code === 0) outcome = "signed_in"; else error = `Claude Code ended the sign-in with ${code === null ? "a signal" : `code ${code}`}.`;
    } catch (failure) {
      if (signing.signal.aborted) outcome = "cancelled";
      else error = failure instanceof MoguriError && failure.code === "claude_agent_timeout" ? "Nobody finished the sign-in in the browser, so it was stopped." : failure instanceof Error ? failure.message : "Claude Code could not start the sign-in.";
    }
    if (this.closed) return;
    if (outcome === "signed_in") {
      await refreshClaudeInstall(executable);
      if (this.signedOut) { outcome = "failed"; error = "Claude Code finished the sign-in, but still says that nobody is signed in."; }
    }
    if (error) console.error("Claude Code sign-in failed:", error);
    this.lastSignIn = { outcome, at: new Date().toISOString(), error };
  }
  private async finishUpdate(run: { program: string; args: string[] }, environment: Record<string, string>, from: { executable: string; version: string; automatic: boolean; target: string | null }): Promise<void> {
    let error: string | null = null, to = from.version;
    try {
      const result = await runClaudeUpdater(run, environment, this.options.updateTimeoutMs);
      const said = result.output ? ` It said: ${result.output}` : "";
      const executable = await resolveClaudeExecutable(this.current, this.options, this.options.environment ?? process.env);
      const probe = executable ? await runClaudeProbe(executable, ["--version"], environment, new AbortController().signal, this.options.probeTimeoutMs).catch(() => null) : null;
      const installed = probe?.code === 0 ? parseClaudeVersion(probe.stdout) : null;
      if (installed) to = installed;
      if (result.timedOut) error = `The updater was stopped because it took too long.${said}`;
      else if (result.code !== 0) error = `The updater ended with ${result.code === null ? "a signal" : `code ${result.code}`}.${said}`;
      else if (!installed) error = `The updater finished, but Claude Code no longer reports its version.${said}`;
      else if (installed === from.version && claudeFixedVersion(this.current.executablePath)) error = `The updater finished, but the saved path always starts Claude Code ${installed}. Use ${claudeFixedVersion(this.current.executablePath)!.launcher} instead, which follows updates.${said}`;
      else if (installed === from.version && from.target && olderVersion(installed, from.target)) error = `The updater finished, but Claude Code is still ${installed}. The package manager may not have ${from.target} yet.${said}`;
    } catch (failure) { error = `The updater could not run: ${failure instanceof Error ? failure.message : "unknown error"}`; }
    if (error) { console.error("Claude Code update failed:", error); if (from.automatic) this.failedAutomatic = from.target; }
    this.lastUpdate = { outcome: error ? "failed" : to === from.version ? "current" : "updated", from: from.version, to, at: new Date().toISOString(), error: error?.slice(0, 2000) ?? null, automatic: from.automatic };
  }
  /** The exact readiness captured for a launch; refresh must have completed against current settings. */
  /** `account` is the account variable of the turn being started, when it is not the selected account's. */
  ready(account: Record<string, string> = this.account()): ClaudeAgentReadiness & { environment: Record<string, string>; settings: ClaudeAgentSettings } {
    if (!this.enabled) throw new MoguriError("claude_agent_disabled", "Claude Agent is off. Enable it in Settings; no other model was substituted.", 409);
    if (!this.readiness || this.status !== "connected" || this.signature !== this.configurationSignature()) {
      throw new MoguriError("claude_agent_unavailable", this.diagnostic ?? "Press Refresh next to the installed version in Settings, Models, Providers, before starting a turn. No other model was substituted.", 409);
    }
    if (claudeInstallUpdating(this.readiness.executable)) throw new MoguriError("claude_update_running", "Claude Code is being updated. Try again when the update has finished. Nothing was started.", 409);
    return { ...this.readiness, environment: { ...claudeAgentEnvironment(this.options.environment ?? process.env, this.readiness.executable), ...account }, settings: this.current };
  }
  ownOutputDirectories(nativeSessionId: string, root: string, account: Record<string, string> = this.account()): string[] {
    return claudeOwnOutputDirectories(nativeSessionId, root, { ...(this.options.environment ?? process.env), ...account });
  }
  /** A running updater is left to finish by itself: stopping it could leave Claude Code half replaced. */
  async close(): Promise<void> { this.closed = true; this.abort.abort(); this.cancelSignIn(); clearInterval(this.recheck); clearInterval(this.watch); this.stopWaiting(); this.release(); await this.task?.catch(() => {}); }
}

const readOnlyTools = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "TodoRead", "ToolSearch", "TaskOutput", "BashOutput", "ListMcpResourcesTool", "ReadMcpResourceTool"]);
const editTools = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
export const claudeReadOnlyTool = (name: string) => readOnlyTools.has(name);
const pathArgument = (input: Record<string, unknown>) => typeof input.file_path === "string" ? input.file_path :
  typeof input.notebook_path === "string" ? input.notebook_path : typeof input.path === "string" ? input.path : undefined;
/** Maps a Claude Code tool to the closest Moguri policy subject so existing hard denials, path scope and explicit delegations apply. */
export function claudePolicyCall(call: ToolCall, root: string): ToolCall {
  const input = call.arguments, path = pathArgument(input), scoped = path === undefined ? undefined : pathInRoot(root, path) || ".";
  if (call.name === "Bash" && typeof input.command === "string") return { id: call.id, name: "run_command", arguments: { command: input.command } };
  if (editTools.has(call.name) && scoped !== undefined) return { id: call.id, name: "write_file", arguments: { path: scoped } };
  if (["Read", "NotebookRead"].includes(call.name) && scoped !== undefined) return { id: call.id, name: "read_file", arguments: { path: scoped } };
  if (["Glob", "Grep", "LS"].includes(call.name)) return { id: call.id, name: "find_files", arguments: scoped === undefined ? {} : { path: scoped } };
  // ToolSearch only loads the descriptions of tools Claude Code already has; each later call is still checked.
  if (["TodoWrite", "TodoRead", "ToolSearch"].includes(call.name)) return { id: call.id, name: "task_progress", arguments: {} };
  if (call.name === "WebFetch" && typeof input.url === "string") return { id: call.id, name: "web_fetch", arguments: { url: input.url } };
  if (call.name === "WebSearch") return { id: call.id, name: "web_search", arguments: {} };
  return { id: call.id, name: `claude:${call.name}`, arguments: input };
}
export const claudeEditTool = (name: string) => editTools.has(name);

const nativeSessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canonical = (path: string) => { try { return canonicalPathSync(path); } catch { return path; } };
/** The spelling on disk, which a program started in this folder reports as its working directory. */
const exactCase = (path: string) => { try { return realpathSync.native(path); } catch { return path; } };
/** Claude Code names a project folder after its working directory with every non-alphanumeric character replaced. */
const projectSlug = (root: string) => root.replace(/[^a-zA-Z0-9]/g, "-");
export const claudeProjectSlugs = (root: string): string[] => [...new Set([root, canonical(root), exactCase(root)].map(projectSlug))];
/** The exact folders where Claude Code writes this native session's own background task output and spilled tool results. */
export function claudeOwnOutputDirectories(nativeSessionId: string, root: string, environment: NodeJS.ProcessEnv, uid = process.getuid?.()): string[] {
  if (!nativeSessionPattern.test(nativeSessionId)) return [];
  const slugs = claudeProjectSlugs(root);
  const config = environment.CLAUDE_CONFIG_DIR || join(environment.HOME || homedir(), ".claude");
  const temps = uid === undefined ? [] : [...new Set([environment.CLAUDE_CODE_TMPDIR, "/tmp"].filter((entry): entry is string => Boolean(entry)))];
  return [...new Set(slugs.flatMap((slug) => [join(config, "projects", slug, nativeSessionId, "tool-results"),
    ...temps.map((temp) => join(temp, `claude-${uid}`, slug, nativeSessionId, "tasks"))]).flatMap((dir) => [resolve(dir), canonical(dir)]))];
}
const inside = (dir: string, target: string) => { const path = relative(dir, target); return path === "" || (!path.startsWith("..") && !isAbsolute(path)); };
/** A read-only Read/Glob/Grep/LS whose absolute path (lexically and after symlinks) stays in one of the given folders. */
export function claudeOwnOutputRead(call: ToolCall, directories: readonly string[]): boolean {
  if (!directories.length || !["Read", "Glob", "Grep", "LS"].includes(call.name)) return false;
  const path = pathArgument(call.arguments);
  if (path === undefined || !isAbsolute(path)) return false;
  for (const key of ["pattern", "glob"] as const) {
    const value = call.arguments[key];
    if ((call.name === "Glob" || key === "glob") && typeof value === "string" && (isAbsolute(value) || value.split(/[\\/]/).includes(".."))) return false;
  }
  const target = resolve(path), real = canonical(target);
  return directories.some((dir) => inside(dir, target)) && directories.some((dir) => inside(dir, real));
}
