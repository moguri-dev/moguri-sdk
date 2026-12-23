import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { makePrivateTemporarySync } from "../../../packages/client/src/private-files.ts";
import { findWindowsProgram } from "./windows-programs.ts";

const windows = process.platform === "win32";
/**
 * A hooks folder that cannot exist, so no hook runs. On Windows `/dev/null` means `\dev\null` on the current drive, which another account
 * could create, so the path goes through a regular file instead.
 */
export const NO_HOOKS = `core.hooksPath=${windows ? join(process.execPath, "none") : "/dev/null"}`;
/** Answers every credential prompt with a failure, including the window Git Credential Manager would open. */
export const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/usr/bin/false", ...(windows ? { GCM_INTERACTIVE: "never" } : {}) };

const KEPT = /^(?:core\.(?:autocrlf|eol|symlinks)|http\.(?:sslbackend|sslcainfo))$/;
/** A path Git printed, in the platform's own spelling. Git for Windows writes `C:/Users/...`. */
export const gitPath = (path: string): string => windows ? normalize(path) : path;

let config: { path: string; text: string; readAt: number } | undefined;
/**
 * The only global configuration isolated Git commands get: none on POSIX. On Windows how files were checked out is itself configuration
 * (Git for Windows sets core.autocrlf), and without it an untouched CRLF file looks edited. So a private file keeps the user's line-ending
 * and symlink settings, the certificate store the installer chose, and long paths, and nothing that could run a program.
 */
export function isolatedGitConfig(): string {
  if (!windows) return "/dev/null";
  if (config && Date.now() - config.readAt < 5 * 60_000) return config.path;
  const lines = ["[core]\n\tlongpaths = true"], git = findWindowsProgram("git.exe");
  if (git) {
    let output = "";
    try { output = execFileSync(git, ["config", "--null", "--show-scope", "--get-regexp", "^(core\\.(autocrlf|eol|symlinks)|http\\.(sslbackend|sslcainfo))$"], { cwd: dirname(git), encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); }
    // Status 1 means none of them is set.
    catch (error) { if (!(error instanceof Error && "status" in error && error.status === 1)) throw error; }
    const fields = output.split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [name = "", value = ""] = fields[index + 1]!.split(/\n([^]*)/), [section, key] = name.split(".");
      // Certificate settings count only from the installer's own file, never from a user or repository file.
      if (KEPT.test(name) && (section === "core" || fields[index] === "system")) lines.push(`[${section}]\n\t${key} = ${JSON.stringify(value)}`);
    }
  }
  if (!config) {
    const directory = makePrivateTemporarySync(join(tmpdir(), "moguri-git-"));
    process.once("exit", () => { rmSync(directory, { recursive: true, force: true }); });
    config = { path: join(directory, "config"), text: "", readAt: 0 };
  }
  const text = `${lines.join("\n")}\n`;
  if (config.text !== text) { writeFileSync(config.path, text, { mode: 0o600 }); config.text = text; }
  config.readAt = Date.now();
  return config.path;
}
