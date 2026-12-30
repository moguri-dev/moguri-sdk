import { randomBytes } from "node:crypto";
import { lstat, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { EXTERNAL_HOOK_EVENTS, EXTERNAL_HOOK_PATH, EXTERNAL_LIMITS, MOGURI_HARNESS_VARIABLE, MoguriError, insideHostPath, isRecord,
  type ExternalHookEvent, type ExternalHooksPreview } from "../../../packages/protocol/src/index.ts";
import { replaceFile } from "../../../packages/client/src/private-files.ts";
import { digest } from "./store.ts";

/**
 * D127. The one place Moguri edits a user file outside its own state: Claude Code's user settings. Every change is planned as exact
 * bytes first, shown as a diff, bound to a digest, and written only when the file still is what was shown.
 */
const SETTINGS_BYTES = 2 * 1024 * 1024;
const TOKEN_FILE = "external-hook-token", WAKE_FILE = "external-wake-header", BACKUP_FILE = "external-hook-backup.json";
const refuse = (message: string): never => { throw new MoguriError("external_hooks", message, 409); };
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

export interface ClaudeSettingsLocation { home: string; configDir: string; settingsPath: string; managedDir: string | null }
/** Where Claude Code keeps its user settings (`CLAUDE_CONFIG_DIR`, else `~/.claude`) and its file-based managed policy. */
export function claudeSettingsLocation(environment: NodeJS.ProcessEnv, overrides: { home?: string; configDir?: string; managedSettingsDir?: string | null } = {}): ClaudeSettingsLocation {
  const home = overrides.home ?? environment.HOME ?? environment.USERPROFILE ?? homedir();
  const configDir = overrides.configDir ?? (environment.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const managedDir = overrides.managedSettingsDir !== undefined ? overrides.managedSettingsDir :
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : process.platform === "win32" ? "C:\\Program Files\\ClaudeCode" : "/etc/claude-code";
  return { home, configDir, settingsPath: join(configDir, "settings.json"), managedDir };
}

/** The listener's own token. It lives in a private file in Moguri's state folder and in the user's Claude Code settings, never in an event. */
export async function readHookToken(stateDir: string): Promise<string | null> {
  try {
    const text = (await readFile(join(stateDir, TOKEN_FILE), "utf8")).trim();
    return /^[a-f0-9]{64}$/.test(text) ? text : null;
  } catch (error) { if (missing(error)) return null; throw error; }
}
export async function ensureHookToken(stateDir: string): Promise<string> {
  const existing = await readHookToken(stateDir);
  if (existing) return existing;
  const token = randomBytes(32).toString("hex"), path = join(stateDir, TOKEN_FILE);
  await rm(path, { force: true });
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(token); await file.sync(); } finally { await file.close(); }
  return token;
}
/** Removes the token and the waiting hook's header file. A waiting hook that finds the file gone ends by itself. */
export async function removeHookToken(stateDir: string): Promise<void> {
  await rm(join(stateDir, WAKE_FILE), { force: true });
  await rm(join(stateDir, TOKEN_FILE), { force: true });
}
/** The header file of the waiting hook, so the token never shows in a process list. Null on Windows, where that hook is not installed. */
export const wakeHeaderPath = (stateDir: string, platform: NodeJS.Platform = process.platform): string | null => platform === "win32" ? null : join(stateDir, WAKE_FILE);
export async function writeWakeHeader(path: string, token: string): Promise<void> {
  await rm(path, { force: true });
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(`Authorization: Bearer ${token}\n`); await file.sync(); } finally { await file.close(); }
}

export const hookUrl = (port: number, event: ExternalHookEvent): string => `http://127.0.0.1:${port}${EXTERNAL_HOOK_PATH}${event}`;
/**
 * One `http` hook handler. Claude Code fills the harness header from the environment of the session that fires the hook, so a
 * Moguri-owned run identifies itself and the listener answers it with no decision.
 */
export function hookHandler(event: ExternalHookEvent, port: number, token: string): Record<string, unknown> {
  const timeout = event === "PermissionRequest" ? EXTERNAL_LIMITS.permissionHookTimeoutSeconds : event === "SessionEnd" ? EXTERNAL_LIMITS.sessionEndHookTimeoutSeconds : EXTERNAL_LIMITS.hookTimeoutSeconds;
  return { type: "http", url: hookUrl(port, event), timeout,
    headers: { Authorization: `Bearer ${token}`, "X-Managed-By-Moguri": `$${MOGURI_HARNESS_VARIABLE}` }, allowedEnvVars: [MOGURI_HARNESS_VARIABLE] };
}
/** The listener route a waiting hook asks. It is not a Claude Code event. */
export const WAKE_ROUTE = "Wake";
const WAKE_EVENTS: readonly ExternalHookEvent[] = ["SessionStart", "Stop"], WAKE_TIMEOUT_SECONDS = 24 * 60 * 60;
/**
 * The hook that lets Moguri wake an idle session. Claude Code runs it in the background after a stop and starts a new turn when it
 * exits with code 2, with what it wrote to stderr. It asks Moguri again and again for a message, and ends by itself when the session's
 * process or the header file is gone.
 */
export function wakeHandler(port: number, headerPath: string): Record<string, unknown> {
  const url = `http://127.0.0.1:${port}${EXTERNAL_HOOK_PATH}${WAKE_ROUTE}`, header = `'${headerPath.replaceAll("'", "'\\''")}'`;
  const command = [`[ -z "$${MOGURI_HARNESS_VARIABLE}" ] && command -v curl >/dev/null || exit 0`, "input=$(cat)",
    `while [ -r ${header} ] && kill -0 $PPID 2>/dev/null; do reply=$(printf %s "$input" | curl -s --noproxy '*' -m 330 -H @${header} -H 'Content-Type: application/json' --data-binary @- -w ' %{http_code}' ${url})`,
    `case "\${reply##* }" in 200) printf '%s\\n' "\${reply% *}" >&2; exit 2;; 202) ;; 000) sleep 15;; *) exit 0;; esac`, "done"].join("; ");
  return { type: "command", command, asyncRewake: true, timeout: WAKE_TIMEOUT_SECONDS };
}
/** Everything Moguri writes for one event. */
const eventHandlers = (event: ExternalHookEvent, port: number, token: string, wakeHeader: string | null): Record<string, unknown>[] =>
  [hookHandler(event, port, token), ...(wakeHeader && WAKE_EVENTS.includes(event) ? [wakeHandler(port, wakeHeader)] : [])];
/** Digest of everything Moguri writes for this port and token. */
export const hookBlockDigest = (port: number, token: string, wakeHeader: string | null): string =>
  digest(JSON.stringify(EXTERNAL_HOOK_EVENTS.map((event) => [event, ...eventHandlers(event, port, token, wakeHeader)])));
const moguriUrl = new RegExp(`^http://127\\.0\\.0\\.1:\\d{1,5}${EXTERNAL_HOOK_PATH.replaceAll("/", "\\/")}[A-Za-z]{1,40}$`);
const moguriWake = new RegExp(` http://127\\.0\\.0\\.1:\\d{1,5}${EXTERNAL_HOOK_PATH.replaceAll("/", "\\/")}${WAKE_ROUTE}\\)`);
const isMoguriHandler = (value: unknown): value is Record<string, unknown> => isRecord(value) &&
  (value.type === "http" ? typeof value.url === "string" && moguriUrl.test(value.url) : value.type === "command" && typeof value.command === "string" && moguriWake.test(value.command));

interface Layout { indent: string; eol: string; trailing: string; bom: string }
function layoutOf(text: string | null): Layout {
  if (text === null) return { indent: "  ", eol: "\n", trailing: "\n", bom: "" };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { indent: /^[{[]\r?\n([ \t]+)\S/.exec(text.replace(/^\uFEFF/, ""))?.[1] ?? "  ", eol, trailing: /(\r?\n)*$/.exec(text)?.[0] ?? "", bom: text.startsWith("\uFEFF") ? "\uFEFF" : "" };
}
const serialize = (value: unknown, layout: Layout): string => `${layout.bom}${JSON.stringify(value, null, layout.indent).replaceAll("\n", layout.eol)}${layout.trailing}`;
function parseSettings(text: string | null, path: string): Record<string, unknown> {
  if (text === null) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return refuse(`${path} is not valid JSON, so Moguri did not touch it. Fix the file, then review the change again.`); }
  if (!isRecord(parsed)) return refuse(`${path} does not hold a JSON object, so Moguri did not touch it.`);
  return parsed;
}
type Groups = Record<string, unknown>[];
function hookGroups(root: Record<string, unknown>, path: string): Record<string, Groups> {
  const hooks = root.hooks ?? {};
  if (!isRecord(hooks)) return refuse(`The "hooks" value in ${path} is not an object, so Moguri did not touch it.`);
  const groups: Record<string, Groups> = {};
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value) || !value.every((group) => isRecord(group) && (group.hooks === undefined || Array.isArray(group.hooks)))) {
      return refuse(`The "${event}" hooks in ${path} are not in the shape Claude Code documents, so Moguri did not touch the file.`);
    }
    groups[event] = value as Groups;
  }
  return groups;
}
const handlersOf = (group: Record<string, unknown>): unknown[] => Array.isArray(group.hooks) ? group.hooks : [];
/** Drops handlers from each group; a group left with nothing but an empty `hooks` list (and a matcher) goes too. */
function withoutHandlers(groups: Groups, drop: (handler: unknown) => boolean): Groups {
  return groups.flatMap((group) => {
    const handlers = handlersOf(group), kept = handlers.filter((handler) => !drop(handler));
    if (kept.length === handlers.length) return [group];
    return kept.length || Object.keys(group).some((key) => key !== "hooks" && key !== "matcher") ? [{ ...group, hooks: kept }] : [];
  });
}

export interface HookPlan {
  action: "install" | "remove";
  /** The file as read, or null when it does not exist. */
  before: string | null;
  /** The exact bytes to write, or null to delete a file Moguri created and nobody changed since. */
  after: string | null;
  digest: string; diff: string; warnings: string[];
  /** Entries at Moguri's listener address that differ from what Moguri wrote. A removal leaves the file alone while any exist. */
  edited: string[];
}
export interface HookBackup { existed: boolean; text: string; fileDigest: string }
const planDigest = (action: string, path: string, before: string | null, after: string | null): string =>
  digest([action, path, before === null ? "absent" : digest(before), after === null ? "absent" : digest(after)].join("\0"));

/** The settings file with Moguri's handlers added. Handlers left by an earlier install (another port or token) are replaced. */
export function planHookInstall(path: string, before: string | null, port: number, token: string, wakeHeader: string | null): HookPlan {
  const root = parseSettings(before, path), layout = layoutOf(before), warnings: string[] = [];
  if (root.disableAllHooks === true) refuse(`Hooks are turned off in ${path} ("disableAllHooks"), so Claude Code would never call Moguri. Turn hooks on there first.`);
  if (Array.isArray(root.allowedHttpHookUrls) && !root.allowedHttpHookUrls.some((pattern) => typeof pattern === "string" && urlAllowed(pattern, hookUrl(port, "Stop")))) {
    refuse(`${path} limits HTTP hooks ("allowedHttpHookUrls") and does not list http://127.0.0.1:${port}/*. Add it there yourself, then review the change again.`);
  }
  const groups = hookGroups(root, path);
  if (before !== null && serialize(root, layout) !== before) warnings.push("This file is not laid out the way standard JSON tools write it, so its spacing changes. Every key and value is kept.");
  for (const event of EXTERNAL_HOOK_EVENTS) groups[event] = [...withoutHandlers(groups[event] ?? [], isMoguriHandler), { hooks: eventHandlers(event, port, token, wakeHeader) }];
  const after = serialize({ ...root, hooks: groups }, layout);
  return { action: "install", before, after, digest: planDigest("install", path, before, after), diff: unifiedDiff(path, before, after), warnings, edited: [] };
}
/**
 * The settings file without what Moguri wrote. A file nobody changed since the install goes back to its exact earlier bytes; otherwise
 * only handlers identical to Moguri's are taken out.
 */
export function planHookRemoval(path: string, before: string | null, port: number, token: string | null, wakeHeader: string | null, backup: HookBackup | null): HookPlan {
  const done = (after: string | null, edited: string[] = [], warnings: string[] = []): HookPlan =>
    ({ action: "remove", before, after, digest: planDigest("remove", path, before, after), diff: unifiedDiff(path, before, after), warnings, edited });
  if (before === null) return done(null);
  if (backup && digest(before) === backup.fileDigest) return done(backup.existed ? backup.text : null);
  const root = parseSettings(before, path), layout = layoutOf(before), groups = hookGroups(root, path), edited: string[] = [];
  for (const [event, value] of Object.entries(groups)) {
    const own = (EXTERNAL_HOOK_EVENTS as readonly string[]).includes(event) && token ? eventHandlers(event as ExternalHookEvent, port, token, wakeHeader) : [];
    const isOwn = (handler: unknown) => own.some((entry) => isDeepStrictEqual(handler, entry));
    for (const handler of value.flatMap(handlersOf)) if (isMoguriHandler(handler) && !isOwn(handler)) edited.push(`${event}: ${String(handler.url ?? "the waiting hook")}`);
    const kept = withoutHandlers(value, isOwn);
    if (kept.length) groups[event] = kept; else delete groups[event];
  }
  if (edited.length) return done(before, edited, ["These entries point at Moguri's listener but are not what Moguri wrote. Remove them yourself if you no longer want them."]);
  const { hooks: _hooks, ...rest } = root, next = Object.keys(groups).length ? { ...root, hooks: groups } : rest;
  const after = isDeepStrictEqual(next, root) ? before : serialize(next, layout);
  return done(after, [], after !== before && serialize(root, layout) !== before ? ["This file is not laid out the way standard JSON tools write it, so its spacing changes. Every key and value is kept."] : []);
}
function urlAllowed(pattern: string, url: string): boolean {
  const expression = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${expression}$`).test(url);
}

/** A unified diff with one hunk: the lines between the common start and end of both texts, with three lines of context. */
export function unifiedDiff(path: string, before: string | null, after: string | null): string {
  if (before === after) return "";
  const lines = (text: string | null) => text === null || text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const a = lines(before), b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const from = Math.max(0, start - 3), aTo = Math.min(a.length, a.length - end + 3), bTo = Math.min(b.length, b.length - end + 3);
  const range = (first: number, count: number) => `${count ? first + 1 : first},${count}`;
  return [`--- ${before === null ? "/dev/null" : path}`, `+++ ${after === null ? "/dev/null" : path}`,
    `@@ -${range(from, aTo - from)} +${range(from, bTo - from)} @@`,
    ...a.slice(from, start).map((line) => ` ${line}`), ...a.slice(start, a.length - end).map((line) => `-${line}`),
    ...b.slice(start, b.length - end).map((line) => `+${line}`), ...a.slice(a.length - end, aTo).map((line) => ` ${line}`), ""].join("\n");
}

export interface SettingsFile { text: string | null; target: string; mode: number; warnings: string[] }
/** Reads the user's settings without following a link out of the home folder. A missing file is not an error; a missing folder is. */
export async function readClaudeSettings(location: ClaudeSettingsLocation): Promise<SettingsFile> {
  let home: string, folder: string;
  try { home = await realpath(location.home); } catch { return refuse(`Your home folder ${location.home} can't be read, so Moguri did not look for Claude Code settings.`); }
  try { folder = await realpath(location.configDir); if (!(await stat(folder)).isDirectory()) throw new Error("not a directory"); }
  catch { return refuse(`Claude Code has no settings folder at ${location.configDir}. Start Claude Code once, then review the change again.`); }
  const path = join(folder, basename(location.settingsPath));
  let entry;
  try { entry = await lstat(path); } catch (error) { if (missing(error)) return { text: null, target: path, mode: 0o600, warnings: [] }; throw error; }
  let target = path;
  if (entry.isSymbolicLink()) {
    try { target = await realpath(path); } catch { return refuse(`${path} is a link to a file that does not exist, so Moguri did not touch it.`); }
    if (!insideHostPath(target, home)) return refuse(`${path} is a link to ${target}, outside your home folder, so Moguri did not touch it.`);
    entry = await stat(target);
  }
  if (!entry.isFile()) return refuse(`${path} is not a regular file, so Moguri did not touch it.`);
  if (entry.size > SETTINGS_BYTES) return refuse(`${path} is larger than 2 MiB, so Moguri did not touch it.`);
  const mode = Number(entry.mode) & 0o777;
  return { text: await readFile(target, "utf8"), target, mode, warnings: process.platform !== "win32" && mode & 0o044 ?
    ["Other accounts on this computer can read this file, and so the listener token in it. They could post made-up activity to Moguri. They could never approve anything."] : [] };
}
/** Writes through a temporary file in the same folder and one rename, keeping the file's mode. Null deletes the file. */
export async function writeClaudeSettings(file: SettingsFile, text: string | null): Promise<void> {
  if (text === null) { await rm(file.target, { force: true }); return; }
  const temporary = join(dirname(file.target), `.${basename(file.target)}.moguri-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  try {
    const handle = await open(temporary, "wx", file.mode);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    await replaceFile(temporary, file.target);
  } catch (error) { await rm(temporary, { force: true }); throw error; }
}

/** Why an organization's file-based policy would keep Claude Code from calling Moguri, or null. MDM and server-managed policy can't be read from here. */
export async function managedHookRefusal(managedDir: string | null, url: string): Promise<string | null> {
  if (!managedDir) return null;
  const files = [join(managedDir, "managed-settings.json")];
  try { files.push(...(await readdir(join(managedDir, "managed-settings.d"))).filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort().map((name) => join(managedDir, "managed-settings.d", name))); }
  catch (error) { if (!missing(error)) return "Your organization's Claude Code policy folder can't be read, so Moguri can't tell whether hooks are allowed. Nothing was changed."; }
  const allowed: string[] = [];
  let limited = false;
  for (const path of files) {
    let policy: unknown;
    try { policy = JSON.parse(await readFile(path, "utf8")); } catch (error) {
      if (missing(error)) continue;
      return `Your organization's Claude Code policy at ${path} can't be read, so Moguri can't tell whether hooks are allowed. Nothing was changed.`;
    }
    if (!isRecord(policy)) continue;
    if (policy.allowManagedHooksOnly === true) return `Your organization's Claude Code policy (${path}) allows only its own hooks, so Claude Code would never call Moguri. Nothing was changed.`;
    if (policy.disableAllHooks === true) return `Your organization's Claude Code policy (${path}) turns hooks off, so Claude Code would never call Moguri. Nothing was changed.`;
    if (Array.isArray(policy.allowedHttpHookUrls)) { limited = true; allowed.push(...policy.allowedHttpHookUrls.filter((value): value is string => typeof value === "string")); }
  }
  return limited && !allowed.some((pattern) => urlAllowed(pattern, url)) ?
    "Your organization's Claude Code policy limits HTTP hooks and does not list Moguri's local address, so Claude Code would never call Moguri. Nothing was changed." : null;
}

export async function readHookBackup(stateDir: string): Promise<HookBackup | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(stateDir, BACKUP_FILE), "utf8"));
    return isRecord(value) && typeof value.existed === "boolean" && typeof value.text === "string" && typeof value.fileDigest === "string" ?
      { existed: value.existed, text: value.text, fileDigest: value.fileDigest } : null;
  } catch (error) { if (missing(error) || error instanceof SyntaxError) return null; throw error; }
}
/** Keeps the file's bytes from before the install in Moguri's private state, so an untouched file can be put back exactly. */
export async function writeHookBackup(stateDir: string, backup: HookBackup): Promise<void> {
  const path = join(stateDir, BACKUP_FILE);
  await rm(path, { force: true });
  const file = await open(path, "wx", 0o600);
  try { await file.writeFile(JSON.stringify(backup)); await file.sync(); } finally { await file.close(); }
}
export const removeHookBackup = (stateDir: string): Promise<void> => rm(join(stateDir, BACKUP_FILE), { force: true });

export const hookPreview = (plan: HookPlan, settingsPath: string, port: number, warnings: string[]): ExternalHooksPreview =>
  ({ action: plan.action, settingsPath, port, digest: plan.digest, diff: plan.diff, changes: plan.before !== plan.after, events: [...EXTERNAL_HOOK_EVENTS], warnings: [...warnings, ...plan.warnings, ...plan.edited] });
