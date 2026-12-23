import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, relative } from "node:path";
import { MoguriError } from "../../../packages/protocol/src/core.ts";
import { environmentValue, hostVariables } from "../../../packages/client/src/host-environment.ts";
import { registryString } from "../../../packages/client/src/windows-native.ts";

const windows = process.platform === "win32";
const isFile = (path: string) => { try { return statSync(path).isFile(); } catch { return false; } };

/**
 * Finds a program on PATH as Windows does, but never in the current folder, which may be a checkout that planted its own `git.exe`.
 * Relative PATH entries are skipped for the same reason. Null when it is missing.
 */
export function findWindowsProgram(name: string, env: NodeJS.ProcessEnv = process.env, exists = isFile): string | null {
  const types = (environmentValue(env, "PATHEXT", "win32") || ".COM;.EXE;.BAT;.CMD").split(";").map((type) => type.trim().toLowerCase()).filter((type) => type.startsWith("."));
  const names = types.includes(extname(name).toLowerCase()) ? [name] : types.map((type) => name + type);
  for (const entry of (environmentValue(env, "PATH", "win32") ?? "").split(delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!isAbsolute(directory)) continue;
    for (const candidate of names) { const path = join(directory, candidate); if (exists(path)) return path; }
  }
  return null;
}

/** Characters that cmd.exe interprets even inside quotes, or that end its command line. */
const UNSAFE_BATCH_ARGUMENT = /["%!^&|<>()\r\n\0]/;
/**
 * The exact program and arguments to start for a tool named in code. On Windows an `.exe` starts directly. A `.cmd` or `.bat` file runs
 * through cmd.exe, whose parsing cannot be escaped reliably, so arguments it could interpret are refused instead of quoted.
 */
export function hostProgram(name: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; windowsVerbatimArguments?: true } {
  if (!windows) return { command: name, args: [...args] };
  const command = isAbsolute(name) ? name : findWindowsProgram(name, env) ?? findWindowsProgram(name) ?? name;
  if (!/\.(?:cmd|bat)$/i.test(command)) return { command, args: [...args] };
  const unsafe = [command, ...args].find((value) => UNSAFE_BATCH_ARGUMENT.test(value));
  if (unsafe !== undefined) throw new MoguriError("batch_argument", `${name} is a Windows batch file, and one of its arguments contains characters cmd.exe would interpret. Nothing was started.`, 409);
  const quoted = [command, ...args].map((value) => `"${value.replace(/(\\+)$/, "$1$1")}"`).join(" ");
  return { command: join(environmentValue(process.env, "SystemRoot") ?? "C:\\Windows", "System32", "cmd.exe"), args: ["/d", "/s", "/v:off", "/c", `"${quoted}"`], windowsVerbatimArguments: true };
}

let python: string | undefined;
/** A Python 3 from PATH. The Microsoft Store alias, which only opens the Store until Python is installed, is skipped by its size of zero. */
export function requireWindowsPython(env: NodeJS.ProcessEnv = process.env): string {
  if (python && isFile(python)) return python;
  const installed = (path: string) => { try { const state = statSync(path); return state.isFile() && state.size > 0; } catch { return false; } };
  for (const name of ["python3.exe", "python.exe"]) {
    const path = findWindowsProgram(name, env, installed);
    if (!path) continue;
    try { execFileSync(path, ["-I", "-c", "import sys; sys.exit(sys.version_info[0] != 3)"], { timeout: 10_000, windowsHide: true, cwd: dirname(path), stdio: "ignore" }); return python = path; }
    catch (error) { console.error(`${path} is not a working Python 3:`, error instanceof Error ? error.message : error); }
  }
  throw new MoguriError("python_missing", "This script needs Python 3, which was not found on PATH. Install it from https://www.python.org, then try again. Nothing was started.", 409);
}

export interface GitBash { root: string; bash: string; path: string }
export const GIT_BASH_MISSING = "Local sessions on Windows run their commands in Bash from Git for Windows, which was not found. Install it from https://gitforwindows.org or with `winget install Git.Git`, then try again. PowerShell, cmd.exe and WSL are not used instead.";
const inside = (parent: string | undefined, path: string) => { if (!parent) return false; const scoped = relative(parent, path); return scoped === "" || !isAbsolute(scoped) && !scoped.startsWith(".."); };

/** Accepts only a complete Git for Windows folder. WSL's bash.exe lives in System32 and WindowsApps, which are refused by name too. */
function gitBashAt(root: string): GitBash | null {
  const local = environmentValue(process.env, "LOCALAPPDATA");
  if (!isAbsolute(root) || inside(environmentValue(process.env, "SystemRoot"), root) || local && inside(join(local, "Microsoft", "WindowsApps"), root)) return null;
  const bash = join(root, "usr", "bin", "bash.exe");
  if (!isFile(bash) || !isFile(join(root, "usr", "bin", "msys-2.0.dll"))) return null;
  const native = ["mingw64", "clangarm64", "ucrt64"].map((name) => join(root, name, "bin")).filter((path) => isFile(join(path, "git.exe")));
  return { root, bash, path: [...native, join(root, "usr", "bin")].join(delimiter) };
}
function* gitRoots(): Generator<string> {
  const key = "SOFTWARE\\GitForWindows";
  for (const hive of ["machine", "user"] as const) { const path = registryString(hive, key, "InstallPath"); if (path) yield path; }
  for (const base of [environmentValue(process.env, "ProgramFiles"), environmentValue(process.env, "ProgramW6432")]) if (base) yield join(base, "Git");
  const local = environmentValue(process.env, "LOCALAPPDATA");
  if (local) yield join(local, "Programs", "Git");
  const git = findWindowsProgram("git.exe");
  if (!git) return;
  // A portable or package-manager Git: ask it where its own files are, <root>/mingw64/libexec/git-core.
  try { yield join(execFileSync(git, ["--exec-path"], { encoding: "utf8", timeout: 5000, windowsHide: true, cwd: dirname(git) }).trim(), "..", "..", ".."); }
  catch (error) { console.error("Git on PATH did not report its folder:", error instanceof Error ? error.message : error); }
}
let found: GitBash | undefined, missingAt = 0;
export function findGitBash(): GitBash | null {
  if (!windows) return null;
  if (found && isFile(found.bash)) return found;
  found = undefined;
  // Every snapshot asks, so a missing Bash is looked for again only after a few seconds.
  if (Date.now() - missingAt < 5000) return null;
  for (const root of gitRoots()) { const bash = gitBashAt(root); if (bash) return found = bash; }
  missingAt = Date.now(); return null;
}
export function requireGitBash(): GitBash {
  const bash = findGitBash();
  if (!bash) throw new MoguriError("git_bash_missing", GIT_BASH_MISSING, 409);
  return bash;
}
/** The environment Git Bash itself gives its programs: its own tools first, then the user's PATH. */
export const gitBashEnvironment = (bash: GitBash, env: NodeJS.ProcessEnv = process.env): Record<string, string> => ({ ...hostVariables(env),
  PATH: [bash.path, environmentValue(env, "PATH")].filter(Boolean).join(delimiter), MSYSTEM: "MINGW64", CHERE_INVOKING: "1" });
/**
 * Bash reads the script from standard input and then runs it with no input. Passed as an argument, MSYS2 would expand wildcards and quotes
 * in it once more, and Windows limits a command line to 32,767 characters.
 */
const FROM_INPUT = 'IFS= read -r -d "" BASH_ARGV0; IFS= read -r -d "" count; while [ "$count" -gt 0 ]; do IFS= read -r -d "" value; set -- "$@" "$value"; count=$((count - 1)); done; IFS= read -r -d "" script; unset count value; exec </dev/null; eval "$script"';
/** How to run exactly this Bash source, with its name and arguments, from a process that writes `input` to standard input. */
export function bashFromInput(bash: GitBash, source: string, options: { name?: string; args?: readonly string[]; login?: boolean } = {}): { command: string; args: string[]; input: string } {
  const values = [options.name ?? "bash", String(options.args?.length ?? 0), ...options.args ?? []];
  if ([source, ...values].some((value) => value.includes("\0"))) throw new MoguriError("shell_source", "A Bash command cannot contain a NUL character. Nothing was started.", 409);
  return { command: bash.bash, args: [...(options.login ? ["--login"] : ["--noprofile", "--norc"]), "-c", FROM_INPUT], input: [...values, source, ""].join("\0") };
}
