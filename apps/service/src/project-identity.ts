import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { projectIdentifier, type Project } from "../../../packages/protocol/src/index.ts";
import { canonicalPathSync } from "../../../packages/client/src/private-files.ts";

function canonical(path: string): string | null {
  try { return canonicalPathSync(path); } catch { return null; }
}
function git(path: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: 2000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch { return null; }
}
/** The repository a directory belongs to: its shared Git directory (worktrees included) and its origin URL, when Git can tell. */
export function repositoryIdentity(path: string): { commonDir: string | null; origin: string | null } {
  const commonDir = git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const origin = git(path, ["config", "--get", "remote.origin.url"]);
  return { commonDir: commonDir ? canonical(commonDir) ?? commonDir : null, origin: origin ? origin.replace(/\.git$/, "").replace(/\/+$/, "").toLowerCase() : null };
}
/**
 * An already registered project for this directory: the same canonical path, a worktree of the same repository, or another checkout
 * of the same origin. Moguri reuses it instead of registering a numbered copy such as `moguri-tui-2`.
 */
export function existingProjectFor(projects: readonly Project[], path: string): Project | undefined {
  const target = canonical(path) ?? path;
  const samePath = projects.find((project) => project.path === path || canonical(project.path) === target);
  if (samePath) return samePath;
  // Only same-named projects can become a numbered copy, so only those are compared by repository (bounded Git calls).
  const base = projectIdentifier(basename(target));
  const candidates = projects.filter((project) => !project.workspaceFolderId &&
    (project.name.toLowerCase() === base.toLowerCase() || basename(project.path).toLowerCase() === basename(target).toLowerCase()));
  if (!candidates.length) return undefined;
  const identity = repositoryIdentity(target);
  if (!identity.commonDir && !identity.origin) return undefined;
  return candidates.find((project) => {
    const other = repositoryIdentity(project.path);
    return Boolean(identity.commonDir && other.commonDir === identity.commonDir || identity.origin && other.origin === identity.origin);
  });
}
