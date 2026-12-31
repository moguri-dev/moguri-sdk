import { MoguriError, REVIEW_LIMITS, type ReviewDiffEntry, type SessionWorkspaceResponse } from "../../../packages/protocol/src/index.ts";
import { realpath } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { isProtectedProjectPath, readRegularFile, scopedPath } from "./files.ts";
import { assertFolderName, validateProjectPath } from "./project-policy.ts";
import { runProgram } from "./program.ts";
import { isolatedGitConfig, NO_HOOKS } from "./git-isolation.ts";

const git = (root: string, args: string[], signal: AbortSignal, filters: string[] = []) => runProgram("git", [
  "--no-pager", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", NO_HOOKS, "-c", "submodule.recurse=false",
  ...filters, "--literal-pathspecs", ...args,
], {
  cwd: root, signal, label: "Read workspace Git state", timeoutMs: 30_000, maxBytes: 512 * 1024,
  env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: isolatedGitConfig(), GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
});

export async function gitReadFilters(root: string, signal: AbortSignal): Promise<string[]> {
  const config = await git(root, ["config", "--null", "--list"], signal), drivers = new Set<string>();
  for (const entry of config.split("\0")) {
    const key = entry.split("\n", 1)[0]!;
    if (!key.startsWith("filter.")) continue;
    const match = key.match(/^filter\.([A-Za-z0-9_.-]+)\.(?:smudge|clean|process|required)$/);
    if (!match) throw new MoguriError("workspace_filter", "This repository has a filter name Moguri cannot safely suppress. No hook/filter was executed.");
    drivers.add(match[1]!);
  }
  return [...drivers].flatMap((driver) => ["-c", `filter.${driver}.smudge=`, "-c", `filter.${driver}.clean=`, "-c", `filter.${driver}.process=`, "-c", `filter.${driver}.required=false`]);
}
export async function readGit(root: string, args: string[], signal: AbortSignal): Promise<string> {
  return git(root, args, signal, await gitReadFilters(root, signal));
}

export async function readGitBinding(root: string, signal: AbortSignal): Promise<{ gitCommonDir: string; head: string; branch: string }> {
  const filters = await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters);
  const top = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel"])).replace(/\n$/, "");
  if (await realpath(top) !== root) throw new MoguriError("workspace_git_root", "Git's working tree does not match this exact canonical candidate root.", 409);
  const gitCommonDir = await realpath((await read(["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\n$/, ""));
  const head = (await read(["rev-parse", "--verify", "HEAD"])).trim(), branch = (await read(["branch", "--show-current"])).trim() || "(detached)";
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new MoguriError("workspace_git_base", "Git returned no exact committed candidate base.", 409);
  return { gitCommonDir, head, branch };
}
export async function optionalGitBinding(root: string, signal: AbortSignal) {
  try { return await readGitBinding(root, signal); }
  catch (error) {
    if (error instanceof MoguriError && (error.code === "workspace_git_root" || error.code === "program_failed" && /not a git repository/i.test(error.message))) return null;
    throw error;
  }
}
export async function candidateGitState(root: string, signal: AbortSignal): Promise<string> {
  const filters = await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters);
  const [status, worktree, index] = await Promise.all([
    read(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
    read(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--"]),
    read(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--"]),
  ]);
  return JSON.stringify({ status, worktree, index });
}

const safeRemote = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/**
 * The remote this folder's Git configuration designates, independent of the checked-out branch: the `gh repo set-default`
 * choice (`remote.<name>.gh-resolved=base`), else `origin`, else the only remote. Null when none or ambiguous.
 */
async function selectUpstream(read: (args: string[]) => Promise<string>): Promise<string | null> {
  const remotes = (await read(["remote"])).split("\n").filter(Boolean);
  const defaults = new Set((await read(["config", "--null", "--list"])).split("\0").flatMap((entry) => {
    const separator = entry.indexOf("\n"), match = entry.slice(0, separator).match(/^remote\.(.+)\.gh-resolved$/);
    return separator > 0 && match && entry.slice(separator + 1) === "base" ? [match[1]!] : [];
  }));
  const selected = defaults.size === 1 ? [...defaults][0]! : remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0]! : null;
  return selected && remotes.includes(selected) && safeRemote.test(selected) ? selected : null;
}
export async function gitUpstreamRemote(root: string, signal: AbortSignal, checkoutFilters?: string[]): Promise<string | null> {
  const filters = checkoutFilters ?? await gitReadFilters(root, signal);
  return selectUpstream((args) => git(root, args, signal, filters));
}

async function githubRepository(read: (args: string[]) => Promise<string>): Promise<string | null> {
  const upstream = await selectUpstream(read);
  const origin = upstream ? (await read(["remote", "-v"])).split("\n").find((line) => line.startsWith(`${upstream}\t`))?.split(/\s+/)[1] : undefined;
  const match = origin?.match(/^(?:git@github\.com:|https:\/\/github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/);
  return match ? `https://github.com/${match[1]}` : null;
}
/** The checkout's GitHub repository (owner/name), current branch and HEAD, without status or diff; null when detached or not on GitHub. */
export async function readBranchHead(root: string, signal: AbortSignal): Promise<{ repository: string; branch: string; head: string } | null> {
  const filters = await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters);
  const top = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel"])).replace(/\n$/, "");
  if (await realpath(top) !== await realpath(root)) throw new MoguriError("workspace_git_root", "Git's working tree does not match the approved workspace. No branch was read from another root.", 409);
  const branch = (await read(["branch", "--show-current"])).trim(), head = (await read(["rev-parse", "HEAD"])).trim(), repository = await githubRepository(read);
  return branch && /^[a-f0-9]{40}$/.test(head) && repository ? { repository: repository.slice("https://github.com/".length), branch, head } : null;
}
/** Whether Git state of this path may be shown: not a protected path and not inside a denied folder. */
function readablePath(name: string, policy: { deniedFolders: string[] }): boolean {
  try {
    validateProjectPath(name);
    if (isProtectedProjectPath(name)) return false;
    assertFolderName(name, false, { denied: policy.deniedFolders, readOnly: [] });
    return true;
  } catch (error) {
    if (!(error instanceof MoguriError && ["path_denied", "folder_denied"].includes(error.code))) throw error;
    return false;
  }
}
export async function readWorkspaceGit(root: string, policy: { deniedFolders: string[] }, includeDiff: boolean, signal: AbortSignal, checkoutFilters?: string[]): Promise<Extract<SessionWorkspaceResponse, { type: "project.git" }>> {
  const filters = checkoutFilters ?? await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters);
  const top = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel"])).replace(/\n$/, "");
  if (await realpath(top) !== await realpath(root)) throw new MoguriError("workspace_git_root", "Git's working tree does not match the approved workspace. No status or diff was read from another root.", 409);
  const branch = (await read(["branch", "--show-current"])).trim() || "(detached)";
  const raw = await read(["status", "--porcelain=v1", "-z", "--untracked-files=normal"]), entries = raw.split("\0").filter(Boolean);
  const allowed: { name: string; code: string }[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!, code = entry.slice(0, 2), name = entry.slice(3);
    if (code.includes("R") || code.includes("C")) index++;
    if (readablePath(name, policy)) allowed.push({ name, code });
  }
  // How many commits are only here; null without a branch to push to. Left out of a read with changes, which clients repeat.
  const [repository, unpushed] = await Promise.all([githubRepository(read), includeDiff ? undefined : read(["rev-list", "--count", "@{upstream}..HEAD"]).then((count) => Number(count.trim()), () => { signal.throwIfAborted(); return null; })]);
  const tracked = allowed.filter((entry) => entry.code !== "??").map((entry) => entry.name);
  const diff = includeDiff && tracked.length ? await read(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "HEAD", "--", ...tracked]) : "";
  return { type: "project.git", branch, repository, status: allowed.map((entry) => `${entry.code} ${entry.name}`).join("\n"), diff, ...(unpushed === undefined ? {} : { unpushed }) };
}

export interface ReviewDiffRead { base: string; baseRef: string; files: (Omit<ReviewDiffEntry, "included"> & { diff: string })[] }
const overLimit = (error: unknown) => error instanceof MoguriError && error.code === "program_partial" && error.message.includes("Output limit exceeded");
async function mergeBase(read: (args: string[]) => Promise<string>, baseRefs: readonly string[], signal: AbortSignal): Promise<{ base: string; baseRef: string }> {
  let base = "", baseRef = "";
  for (const candidate of baseRefs) {
    try { base = (await read(["merge-base", "HEAD", (await read(["rev-parse", "--verify", "--end-of-options", `${candidate}^{commit}`])).trim()])).trim(); baseRef = candidate; break; }
    catch (error) { if (signal.aborted || !(error instanceof MoguriError)) throw error; }
  }
  if (!baseRef) throw new MoguriError("review_base", `This checkout has no merge base with ${baseRefs.join(" or ")}. Set the project's main branch; no other base was guessed.`, 409);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new MoguriError("review_base", "Git returned no exact merge base. No diff was read.", 409);
  return { base, baseRef };
}
/** Paths this checkout changed since its merge base: committed, uncommitted and new files. */
export async function changedPaths(root: string, baseRefs: readonly string[], signal: AbortSignal, checkoutFilters?: string[]): Promise<string[]> {
  const filters = checkoutFilters ?? await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters), { base } = await mergeBase(read, baseRefs, signal);
  const lists = await Promise.all([read(["diff", "--name-only", "-z", "--no-renames", base, "--"]), read(["ls-files", "--others", "--exclude-standard", "-z"])]);
  return [...new Set(lists.flatMap((list) => list.split("\0").filter(Boolean)))];
}
/**
 * The checkout's change against the merge base of HEAD and the first of `baseRefs` that names a commit: committed, staged and unstaged edits of tracked files, and
 * untracked text files as additions. One diff per file, so a caller can bound the whole and let the user pick files.
 */
export async function readReviewDiff(root: string, policy: { deniedFolders: string[] }, baseRefs: readonly string[], signal: AbortSignal, checkoutFilters?: string[]): Promise<ReviewDiffRead> {
  const filters = checkoutFilters ?? await gitReadFilters(root, signal), read = (args: string[]) => git(root, args, signal, filters);
  const top = (await read(["rev-parse", "--path-format=absolute", "--show-toplevel"])).replace(/\n$/, "");
  if (await realpath(top) !== await realpath(root)) throw new MoguriError("workspace_git_root", "Git's working tree does not match the approved workspace. No diff was read from another root.", 409);
  const { base, baseRef } = await mergeBase(read, baseRefs, signal);
  const names = (await read(["diff", "--name-status", "-z", "--no-renames", base, "--"])).split("\0").filter(Boolean);
  const tracked: { path: string; status: ReviewDiffEntry["status"] }[] = [];
  for (let index = 0; index + 1 < names.length; index += 2) {
    const code = names[index]!, path = names[index + 1]!;
    if (readablePath(path, policy)) tracked.push({ path, status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified" });
  }
  const untracked = (await read(["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter((path) => path && readablePath(path, policy));
  if (tracked.length + untracked.length > REVIEW_LIMITS.files) throw new MoguriError("review_diff_files", `This change touches more than ${REVIEW_LIMITS.files} files. Commit or split it first; no part of it was shown as the whole.`, 409);
  const files: ReviewDiffRead["files"] = [];
  for (const { path, status } of tracked) {
    signal.throwIfAborted();
    let diff = "", bytes = REVIEW_LIMITS.diffBytes + 1;
    try { diff = await read(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", base, "--", path]); bytes = Buffer.byteLength(diff); }
    catch (error) { if (!overLimit(error)) throw error; }
    files.push({ path, status, bytes, binary: /^Binary files .* differ$/m.test(diff), untracked: false, diff });
  }
  for (const path of untracked) {
    signal.throwIfAborted();
    let content: Buffer | null = null;
    try { content = await readRegularFile(await scopedPath(root, path), REVIEW_LIMITS.diffBytes); }
    catch (error) { if (!(error instanceof MoguriError)) throw error; }
    const header = `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`;
    if (!content) { files.push({ path, status: "added", bytes: REVIEW_LIMITS.diffBytes + 1, binary: false, untracked: true, diff: "" }); continue; }
    if (content.includes(0) || !isUtf8(content)) {
      const diff = `diff --git a/${path} b/${path}\nnew file mode 100644\nBinary files /dev/null and b/${path} differ\n`;
      files.push({ path, status: "added", bytes: Buffer.byteLength(diff), binary: true, untracked: true, diff }); continue;
    }
    const text = content.toString("utf8"), lines = text.length ? text.replace(/\n$/, "").split("\n") : [];
    const diff = lines.length ? `${header}@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n${text.endsWith("\n") ? "" : "\\ No newline at end of file\n"}` : header;
    files.push({ path, status: "added", bytes: Buffer.byteLength(diff), binary: false, untracked: true, diff });
  }
  return { base, baseRef, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}
/** One file's text at a commit, or null when it is not there, is binary or is larger than `maxBytes`. */
export async function readGitFile(root: string, commit: string, path: string, signal: AbortSignal, checkoutFilters?: string[]): Promise<string | null> {
  const filters = checkoutFilters ?? await gitReadFilters(root, signal);
  try {
    const text = await git(root, ["show", "--no-color", "--no-ext-diff", "--no-textconv", `${commit}:${path}`], signal, filters);
    return text.includes("\0") ? null : text;
  } catch (error) {
    if (signal.aborted || !(error instanceof MoguriError)) throw error;
    return null;
  }
}
