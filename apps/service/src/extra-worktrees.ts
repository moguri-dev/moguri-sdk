import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { parse } from "shell-quote";
import { makePrivateDirectorySync } from "../../../packages/client/src/private-files.ts";
import { fromShellPath, programName, relative, slashed } from "../../../packages/client/src/host-paths.ts";

const run = promisify(execFile);
const UNRESOLVED = "\u0000";
const valueOptions = new Set(["-b", "-B", "--reason"]);

/** Where agents may create Git worktrees of their own: `$HOME/.moguri/worktrees` unless the user chose another folder. */
export interface WorktreePreferences { mode?: "home" | "repository" | "direct"; worktreesFolder?: string }
export function extraWorktreeRoot(env: NodeJS.ProcessEnv = process.env, preferences?: WorktreePreferences): string {
  const chosen = preferences?.worktreesFolder ?? env.MOGURI_WORKTREES_DIR;
  return chosen && isAbsolute(chosen) ? resolve(chosen) : join(env.HOME || homedir(), ".moguri", "worktrees");
}
/** The installed service's default worktrees folder; null when an explicitly isolated state folder keeps worktrees inside itself. */
export function installedWorktreesHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MOGURI_WORKTREES_DIR && isAbsolute(env.MOGURI_WORKTREES_DIR)) return resolve(env.MOGURI_WORKTREES_DIR);
  return env.MOGURI_STATE_DIR && env.MOGURI_STATE_DIR_EXPLICIT !== "0" ? undefined : extraWorktreeRoot(env);
}
export const extraWorktreePattern = (root = extraWorktreeRoot()) => join(root, "<repository>", "wt-<topic>");

/** Every path a `git worktree add` in this shell expression would create; null marks a path that is not one literal value. */
export function worktreeAddTargets(command: string, env: NodeJS.ProcessEnv = process.env, depth = 0): (string | null)[] {
  if (!/worktree/.test(command) || depth > 3) return [];
  const home = env.HOME || homedir();
  let tokens: ReturnType<typeof parse>;
  try { tokens = parse(command.replace(/\n/g, " ; "), (key) => key === "HOME" ? home : UNRESOLVED); }
  catch { return [null]; }
  const groups: (typeof tokens)[] = [[]], targets: (string | null)[] = [];
  for (const token of tokens) {
    if (typeof token === "object" && "op" in token && token.op !== "glob") groups.push([]);
    else groups.at(-1)!.push(token);
  }
  for (const group of groups) {
    for (const token of group) if (typeof token === "string" && /\s/.test(token) && /worktree\s+add/.test(token)) targets.push(...worktreeAddTargets(token, env, depth + 1));
    const git = group.findIndex((token) => typeof token === "string" && programName(token) === "git");
    if (git < 0) continue;
    const add = group.findIndex((token, index) => index > git + 1 && token === "add" && group[index - 1] === "worktree");
    if (add < 0) continue;
    let target: string | null | undefined;
    for (let index = add + 1; index < group.length && target === undefined; index++) {
      const token = group[index]!;
      if (typeof token !== "string") target = null;
      else if (valueOptions.has(token)) index++;
      else if (!token.startsWith("-") || token === "-") target = token.includes(UNRESOLVED) ? null : token === "~" ? home : token.startsWith("~/") ? join(home, token.slice(2)) : token;
    }
    targets.push(target ?? null);
  }
  return targets;
}

/** Why this command may not run: it creates a worktree anywhere but `<root>/<repository>/wt-<topic>`. Null when it creates none or only allowed ones. */
export function extraWorktreeDenial(command: string, env: NodeJS.ProcessEnv = process.env, preferences?: WorktreePreferences): string | null {
  const root = extraWorktreeRoot(env, preferences), inRepository = preferences?.mode === "repository";
  for (const target of worktreeAddTargets(command, env)) {
    const absolute = target && isAbsolute(target) ? resolve(fromShellPath(target)) : null, parts = absolute ? relative(root, absolute).split("/") : [];
    if (parts.length === 2 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[0]!) && /^wt-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parts[1]!)) continue;
    if (inRepository && absolute && /\/\.moguri\/worktrees\/wt-[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slashed(absolute))) continue;
    const allowed = inRepository ? `<repository>/.moguri/worktrees/wt-<topic> or ${extraWorktreePattern(root)}` : extraWorktreePattern(root);
    return `Moguri only lets a session create its own Git worktree at the literal absolute path ${allowed}. ${target ? `"${target.slice(0, 200)}" is elsewhere` : "This command's worktree path is not one literal value"}. Run git worktree add again with that path; remove the worktree with git worktree remove when its work is pushed.`;
  }
  return null;
}

/** Remembers which session created which extra worktree, so archiving or deleting that session removes only its own clean ones. */
export class ExtraWorktrees {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env, private readonly log: (message: string) => void = (message) => console.error(message)) {}
  private ledger(sessionId: string): string { return join(extraWorktreeRoot(this.env), ".sessions", `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`); }
  private read(sessionId: string): string[] {
    try { const value: unknown = JSON.parse(readFileSync(this.ledger(sessionId), "utf8")); return Array.isArray(value) ? value.filter((path): path is string => typeof path === "string") : []; }
    catch { return []; }
  }
  /** Records the allowed worktree paths a session's command is about to create. */
  note(sessionId: string, command: string, preferences?: WorktreePreferences): void {
    if (extraWorktreeDenial(command, this.env, preferences)) return;
    const targets = worktreeAddTargets(command, this.env).filter((path): path is string => path !== null).map((path) => resolve(fromShellPath(path)));
    if (!targets.length) return;
    try {
      const file = this.ledger(sessionId);
      makePrivateDirectorySync(join(file, ".."), { recursive: true });
      writeFileSync(file, JSON.stringify([...new Set([...this.read(sessionId), ...targets])]), { mode: 0o600 });
    } catch (error) { this.log(`Moguri could not record an extra worktree for cleanup: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** Removes the worktree when it has no uncommitted or untracked work; false leaves it in place. */
  private async remove(path: string): Promise<boolean> {
    try {
      const common = (await run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 30_000, windowsHide: true })).stdout.trim();
      if ((await run("git", ["-C", path, "status", "--porcelain"], { timeout: 60_000, windowsHide: true })).stdout.trim()) return false;
      await run("git", ["--git-dir", common, "worktree", "remove", path], { timeout: 60_000, windowsHide: true });
      await run("git", ["--git-dir", common, "worktree", "prune"], { timeout: 60_000, windowsHide: true }).catch(() => undefined);
      return true;
    } catch (error) { this.log(`Moguri kept extra worktree ${path}: ${error instanceof Error ? error.message : String(error)}`); return false; }
  }
  private write(file: string, kept: string[]): void {
    try {
      if (kept.length) writeFileSync(file, JSON.stringify(kept), { mode: 0o600 });
      else rmSync(file, { force: true });
    } catch (error) { this.log(`Moguri could not update the extra worktree record: ${error instanceof Error ? error.message : String(error)}`); }
  }
  /** Removes the session's worktrees that have no uncommitted or untracked work; anything else stays and is reported. */
  async cleanup(sessionId: string): Promise<{ removed: string[]; kept: string[] }> {
    const removed: string[] = [], kept: string[] = [];
    for (const path of this.read(sessionId)) if (existsSync(path)) (await this.remove(path) ? removed : kept).push(path);
    this.write(this.ledger(sessionId), kept);
    if (kept.length) this.log(`Moguri kept ${kept.length} extra worktree(s) with uncommitted work: ${kept.join(", ")}`);
    return { removed, kept };
  }
  /** Removes recorded worktrees, of any session, that are clean and that nothing touched for `days` days. 0 turns it off. */
  async sweep(days: number, now = Date.now()): Promise<string[]> {
    const removed: string[] = [], folder = join(extraWorktreeRoot(this.env), ".sessions");
    if (days <= 0 || !existsSync(folder)) return removed;
    for (const name of readdirSync(folder).filter((name) => name.endsWith(".json"))) {
      const file = join(folder, name), kept: string[] = [];
      let paths: string[] = [];
      try { const value: unknown = JSON.parse(readFileSync(file, "utf8")); if (Array.isArray(value)) paths = value.filter((path): path is string => typeof path === "string"); } catch { continue; }
      for (const path of paths) {
        if (!existsSync(path)) continue;
        let touched = now;
        try {
          const gitDir = (await run("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-dir"], { timeout: 30_000, windowsHide: true })).stdout.trim();
          touched = Math.max(statSync(path).mtimeMs, ...["HEAD", "index", "logs/HEAD"].map((entry) => { try { return statSync(join(gitDir, entry)).mtimeMs; } catch { return 0; } }));
        } catch { /* not a worktree any more: leave it to the user */ }
        if (now - touched >= days * 86_400_000 && await this.remove(path)) removed.push(path); else kept.push(path);
      }
      this.write(file, kept);
    }
    if (removed.length) this.log(`Moguri removed ${removed.length} untouched clean worktree(s): ${removed.join(", ")}`);
    return removed;
  }
}
