import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord, listedSessionState, MoguriError, parseClaudeAgents, type ClaudeUpdateMethod } from "../../../packages/protocol/src/index.ts";
import { OWNED_SPAWN, signalTree } from "./process-tree.ts";
import { findWindowsProgram, hostProgram } from "./windows-programs.ts";

/**
 * How one installed Claude Code is updated (D130). `run` is null when Moguri does not run the command itself. `replaces` is false only for
 * the native installer, which adds each version beside the others, so a session that is open keeps the one it started with (D139).
 */
export interface ClaudeUpdatePlan { replaces: boolean; method: ClaudeUpdateMethod; command: string | null; run: { program: string; args: string[] } | null; reason: string | null; channel: "latest" | "stable" }
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const RELEASES = "https://downloads.claude.ai/claude-code-releases";

/** The install type, read from the resolved executable's own location: each documented installer has a fixed one. */
export function claudeUpdatePlan(executable: string, environment: NodeJS.ProcessEnv, configuredChannel: "latest" | "stable" = "latest", exists: (path: string) => boolean = existsSync): ClaudeUpdatePlan {
  const path = executable.replaceAll("\\", "/"), own: ClaudeUpdatePlan = { method: "claude-update", command: "claude update", run: { program: executable, args: ["update"] }, reason: null, channel: configuredChannel, replaces: false };
  if (/\/share\/claude\/versions\/(?:[^/]+|bundles\/.+)$/.test(path) || /^[a-z]:\/.*\/\.local\/bin\/claude\.exe$/i.test(path)) return own;
  const cask = /^(.*)\/Caskroom\/(claude-code(?:@latest)?)\//.exec(path);
  if (cask) {
    const brew = `${cask[1]}/bin/brew`, args = ["upgrade", "--cask", cask[2]!], channel = cask[2] === "claude-code" ? "stable" : "latest", command = `brew ${args.join(" ")}`;
    return exists(brew) ? { method: "homebrew", command, run: { program: brew, args }, reason: null, channel, replaces: true } :
      { method: "homebrew", command, run: null, reason: "Homebrew installed this Claude Code, but its brew command was not found.", channel, replaces: true };
  }
  if (/\/WinGet\/(?:Packages|Links)\//i.test(path)) {
    const winget = findWindowsProgram("winget", environment), args = ["upgrade", "Anthropic.ClaudeCode"], command = `winget ${args.join(" ")}`;
    return { method: "winget", command, run: winget ? { program: winget, args } : null, reason: winget ? null : "WinGet installed this Claude Code, but its command was not found.", channel: "latest", replaces: true };
  }
  if (/\/node_modules\/@anthropic-ai\/claude-code\//.test(path) && !/\/(?:\.?pnpm|\.bun|\.yarn)\//.test(path)) return { ...own, replaces: true };
  if (/^\/usr\/(?:bin|lib|libexec|share)\//.test(path)) {
    const manager = ([["/sbin/apk", "apk update && apk upgrade claude-code"], ["/usr/bin/dnf", "sudo dnf upgrade claude-code"], ["/usr/bin/apt", "sudo apt update && sudo apt upgrade claude-code"]] as const).find(([program]) => exists(program));
    return { method: "manual", command: manager?.[1] ?? null, run: null, reason: "Your system's package manager installed this Claude Code, and updating it needs administrator rights.", channel: configuredChannel, replaces: true };
  }
  return { method: "unknown", command: null, run: null, reason: "Moguri does not know how this Claude Code was installed. Update it with its own installer.", channel: configuredChannel, replaces: true };
}
/** The release channel in the user's own Claude Code settings, which are only read. */
export async function claudeReleaseChannel(environment: NodeJS.ProcessEnv): Promise<"latest" | "stable"> {
  try {
    const settings: unknown = JSON.parse(await readFile(join(environment.CLAUDE_CONFIG_DIR || join(environment.HOME || homedir(), ".claude"), "settings.json"), "utf8"));
    return isRecord(settings) && settings.autoUpdatesChannel === "stable" ? "stable" : "latest";
  } catch { return "latest"; }
}
/** The newest released version of a channel. The request carries nothing about the user, and any failure means "not known". */
export async function latestClaudeVersion(channel: "latest" | "stable", signal: AbortSignal): Promise<string | null> {
  const response = await fetch(`${RELEASES}/${channel}`, { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
  const text = response.ok ? (await response.text()).trim() : "";
  return /^\d+\.\d+\.\d+$/.test(text) ? text : null;
}
export const olderVersion = (version: string, than: string): boolean => {
  const a = version.split(".").map(Number), b = than.split(".").map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return (a[index] ?? 0) < (b[index] ?? 0);
  return false;
};
/** Running Claude Code sessions in `claude agents --json`, Moguri's own included. Finished background sessions do not count. */
export function runningClaudeSessions(output: string): number | null {
  const listed = parseClaudeAgents(output);
  if ("error" in listed || listed.skipped) return null;
  return listed.sessions.filter((session) => !["done", "failed", "stopped"].includes(listedSessionState(session))).length;
}

/** Everything one installed Claude Code serves in this process: profiles share the install, so they also share its update. */
interface Holder { executable(): string | null; running(): number; refresh(): Promise<void> }
const holders = new Set<Holder>(), updating = new Set<string>();
const install = (executable: string) => executable.replace(/([\\/]share[\\/]claude[\\/]versions[\\/]).+$/, "$1").replace(/([\\/]Caskroom[\\/]claude-code(?:@latest)?[\\/])[^\\/]+[\\/].*$/, "$1");
export function holdClaudeInstall(holder: Holder): () => void { holders.add(holder); return () => { holders.delete(holder); }; }
/** How many of Moguri's own Claude Agent chats run on this install, in every open profile. */
export const claudeInstallBusy = (executable: string): number => [...holders].reduce((count, holder) => {
  const used = holder.executable();
  return count + (used !== null && install(used) === install(executable) ? holder.running() : 0);
}, 0);
/** After an update every profile on this install reads its version and models again, and lists the sessions outside Moguri again. */
export async function refreshClaudeInstall(executable: string): Promise<void> {
  await Promise.allSettled([...holders].filter((holder) => { const used = holder.executable(); return used !== null && install(used) === install(executable); }).map((holder) => holder.refresh()));
}
/** Changes whenever the program at a resolved path is another one, also when a package manager replaced it in place. */
export async function claudeInstallMark(executable: string | null): Promise<string | null> {
  if (!executable) return null;
  try { const { ino, size, mtimeMs } = await stat(executable); return `${executable}:${ino}:${size}:${mtimeMs}`; } catch { return null; }
}
export const claudeInstallUpdating = (executable: string): boolean => updating.has(install(executable));
/** Claims the install for one update; no turn starts on it until the returned function runs. */
export function claimClaudeInstall(executable: string): () => void {
  const key = install(executable);
  if (updating.has(key)) throw new MoguriError("claude_update_running", "Claude Code is already being updated.", 409);
  updating.add(key);
  return () => { updating.delete(key); };
}
/**
 * Runs the updater to its end. Its output goes to a private temporary file, so an updater still working when Moguri quits keeps going
 * instead of being cut off in the middle of replacing the program.
 */
export async function runClaudeUpdater(run: { program: string; args: string[] }, environment: Record<string, string>, timeoutMs = UPDATE_TIMEOUT_MS): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  const directory = await mkdtemp(join(tmpdir(), "moguri-claude-update-")), path = join(directory, "output.log"), log = await open(path, "w", 0o600);
  let timedOut = false, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const program = hostProgram(run.program, run.args);
    const child = spawn(program.command, program.args, { cwd: environment.HOME, env: environment, ...OWNED_SPAWN, stdio: ["ignore", log.fd, log.fd], windowsVerbatimArguments: program.windowsVerbatimArguments });
    const stop = (name: NodeJS.Signals) => { if (child.pid && signalTree(child.pid, name) === "unconfirmed") console.error("Claude Code updater cleanup unconfirmed."); };
    timer = setTimeout(() => { timedOut = true; stop("SIGTERM"); timer = setTimeout(() => stop("SIGKILL"), 5000); }, timeoutMs);
    const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    const output = (await readFile(path, "utf8")).slice(-64 * 1024).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[^\S\n]+/g, " ").trim().slice(-1500);
    return { code, output, timedOut };
  } finally { clearTimeout(timer); await log.close(); await rm(directory, { recursive: true, force: true }); }
}
