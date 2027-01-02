import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { MoguriError, type ToolCall, type UserSettings } from "../../../packages/protocol/src/index.ts";
import { CONFIG_CANDIDATES } from "../../../packages/protocol/src/config-discovery.ts";
import { canonicalPathSync } from "../../../packages/client/src/private-files.ts";
import { relative } from "../../../packages/client/src/host-paths.ts";
import { isProtectedProjectPath } from "./files.ts";
import { protectedLinkTarget } from "./skill-tree.ts";

/** D157. A folder with the user's skills. `repository` is its Git repository; `worktree` marks the same folder in a linked worktree of it. */
export interface SkillFolder { root: string; repository: string | null; worktree: boolean }
const reads = new Set(["read_file", "list_files", "find_files", "search_files"]), writes = new Set(["write_file", "edit_file"]);
export const skillFolderTool = (name: string): boolean => reads.has(name) || writes.has(name);
export const skillFolderWrite = (name: string): boolean => writes.has(name);

const inside = (root: string, path: string) => { const scoped = relative(root, path); return scoped === "" || !isAbsolute(scoped) && scoped !== ".." && !scoped.startsWith("../"); };
const directory = (path: string): string | null => { try { const real = canonicalPathSync(path); return statSync(real).isDirectory() ? real : null; } catch { return null; } };
const names = (path: string) => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };

/** The catalog that holds a linked skill: its nearest parent folder named `skills`, or else the skill's own folder. */
function catalog(skill: string): string {
  for (let path = dirname(skill); dirname(path) !== path; path = dirname(path)) if (basename(path).toLowerCase() === "skills") return path;
  return skill;
}
function repositoryOf(path: string): { root: string; git: string } | null {
  for (let root = path; ; root = dirname(root)) {
    const git = join(root, ".git");
    if (existsSync(git)) {
      try {
        if (statSync(git).isDirectory()) return { root, git };
        // A linked worktree's .git file names <repository>/.git/worktrees/<name>.
        const target = resolve(root, readFileSync(git, "utf8").match(/^gitdir: (.+)$/m)?.[1] ?? "");
        return basename(dirname(target)) === "worktrees" ? { root, git: dirname(dirname(target)) } : { root, git: target };
      } catch { return null; }
    }
    if (dirname(root) === root) return null;
  }
}
/**
 * The skill folders the user set up on this computer: enabled local skill sources and the global folders agents read, such as
 * `~/.agents/skills` and `~/.claude/skills`, with the catalogs their linked skills live in and those catalogs' linked Git worktrees.
 */
export function skillFolders(settings: Pick<UserSettings, "skillSources">, home: string | null | undefined): SkillFolder[] {
  const configured = (settings.skillSources ?? []).flatMap((source) => source.enabled && source.kind === "local" ? [source.path] : []);
  const global = home === null ? [] : CONFIG_CANDIDATES.filter((entry) => entry.kind === "skills" && (entry.scopes as readonly string[]).includes("global")).map((entry) => join(home ?? homedir(), entry.path));
  const roots = new Set<string>();
  for (const path of [...configured, ...global]) {
    const root = directory(path);
    if (!root) continue;
    roots.add(root);
    for (const entry of names(root)) {
      const skill = entry.isSymbolicLink() ? directory(join(root, entry.name)) : null;
      if (skill && !protectedLinkTarget(skill) && existsSync(join(skill, "SKILL.md"))) roots.add(catalog(skill));
    }
  }
  const folders: SkillFolder[] = [];
  for (const root of roots) {
    const repository = repositoryOf(root);
    folders.push({ root, repository: repository?.root ?? null, worktree: false });
    if (!repository) continue;
    for (const entry of names(join(repository.git, "worktrees"))) {
      let worktree: string;
      try { worktree = dirname(readFileSync(join(repository.git, "worktrees", entry.name, "gitdir"), "utf8").trim()); } catch { continue; }
      const copy = isAbsolute(worktree) ? directory(join(worktree, relative(repository.root, root))) : null;
      if (copy && copy !== root) folders.push({ root: copy, repository: repository.root, worktree: true });
    }
  }
  return folders;
}
let recent: { key: string; at: number; folders: SkillFolder[] } | undefined;
/** `skillFolders`, looked up again after two seconds: hundreds of links take long enough to slow down a series of file calls. */
export function currentSkillFolders(settings: Pick<UserSettings, "skillSources">, home: string | null | undefined): SkillFolder[] {
  const key = JSON.stringify([settings.skillSources ?? [], home === undefined ? homedir() : home]), now = performance.now();
  if (recent?.key !== key || now - recent.at > 2000) recent = { key, at: now, folders: skillFolders(settings, home) };
  return recent.folders;
}
/** Where a path really is. A file that does not exist yet is placed by its folder. */
function located(path: string): string | null {
  try { return canonicalPathSync(path); } catch { /* not there yet */ }
  try { return join(canonicalPathSync(dirname(path)), basename(path)); } catch { return null; }
}
/** The skill folder an absolute path is in, after every link, or null. Credentials, keys and Git's own files in it are never included. */
export function skillFolderOf(folders: readonly SkillFolder[], path: string): SkillFolder | null {
  const real = located(path);
  return real && folders.find((folder) => inside(folder.root, real) && !isProtectedProjectPath(relative(folder.root, real))) || null;
}
/** The same call with its path relative to the skill folder, for file tools that only work inside one root. */
export function skillFolderCall(root: string, call: ToolCall): ToolCall {
  const real = located(String(call.arguments.path));
  if (!real || !inside(root, real)) throw new MoguriError("path_denied", "This file is no longer inside the skill folder. Nothing was read or changed.", 403);
  return { ...call, arguments: { ...call.arguments, path: relative(root, real) || "." } };
}
export function skillFolderGuidance(folders: readonly SkillFolder[], readOnly: boolean, worktrees: string): string {
  const main = folders.filter((folder) => !folder.worktree), repositories = [...new Set(main.flatMap((folder) => folder.repository ?? []))];
  if (!main.length) return "";
  const list = (paths: string[]) => paths.slice(0, 6).join(", ");
  const read = ` You may always read the user's skill folders with your file tools: ${list(main.map((folder) => folder.root))}.`;
  if (readOnly) return read;
  return `${read} Changing a skill there asks the user every time.${repositories.length ? ` ${list(repositories)} ${repositories.length > 1 ? "are Git repositories" : "is a Git repository"}: when a skill should be improved, offer the user a draft pull request with the change. Once they agree, make it on a new branch in a worktree at ${worktrees}, not in the checkout, and open the pull request as a draft.` : ""}`;
}
