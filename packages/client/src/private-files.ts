import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, type BigIntStats, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { relative, slashed } from "./host-paths.ts";
import { excludesOthers, trustedOwner, WRITE_RIGHTS } from "./windows-acl.ts";
import { copyExplicitAccess, createPrivateDirectory, currentUserSid, readFileSecurity } from "./windows-native.ts";

const windows = process.platform === "win32";
type Metadata = Pick<Stats, "uid" | "mode" | "ino"> | Pick<BigIntStats, "uid" | "mode" | "ino">;

/** The Windows security of the object `metadata` describes, or null when the path no longer names that object. */
function securityOf(path: string, metadata: Metadata) {
  const security = readFileSecurity(path);
  const same = typeof metadata.ino === "bigint" ? security.index === metadata.ino : Number(security.index) === metadata.ino;
  return same && trustedOwner(security.owner, currentUserSid()) ? security : null;
}
/** Whether this user owns the file or folder. On Windows an elevated process creates objects owned by Administrators, which counts. */
export function isUserOwned(path: string, metadata: Metadata): boolean {
  if (windows) return securityOf(path, metadata) !== null;
  const uid = process.getuid?.();
  return uid !== undefined && Number(metadata.uid) === uid;
}
/**
 * Whether this user owns the file or folder and every other ordinary account is kept out: mode 0700 or 0600 on POSIX, the owner and
 * access list on Windows. With `write`, others may read but not change it (no 0022 bits on POSIX).
 */
export function isUserPrivate(path: string, metadata: Metadata, others: "none" | "read" = "none"): boolean {
  if (windows) {
    const security = securityOf(path, metadata);
    return security !== null && excludesOthers(security.entries, currentUserSid(), others === "read" ? WRITE_RIGHTS : undefined);
  }
  return isUserOwned(path, metadata) && !(Number(metadata.mode) & (others === "read" ? 0o022 : 0o077));
}

function makeWindowsDirectory(path: string, recursive: boolean): void {
  try { createPrivateDirectory(path); }
  catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined, parent = dirname(path);
    if (recursive && code === "EEXIST" && lstatSync(path).isDirectory()) return;
    if (!recursive || code !== "ENOENT" || parent === path) throw error;
    makeWindowsDirectory(parent, true); makeWindowsDirectory(path, true);
  }
}
/** Creates a folder no other ordinary account can open. A folder that already exists is left as it is: check it with isUserPrivate. */
export function makePrivateDirectorySync(path: string, options: { recursive?: boolean } = {}): void {
  if (windows) makeWindowsDirectory(resolve(path), options.recursive === true);
  else mkdirSync(path, { recursive: options.recursive, mode: 0o700 });
}
export async function makePrivateDirectory(path: string, options: { recursive?: boolean } = {}): Promise<void> {
  if (windows) makePrivateDirectorySync(path, options);
  else await mkdir(path, { recursive: options.recursive, mode: 0o700 });
}
/** mkdtemp whose folder is private even when the temporary directory lets other accounts in, as C:\Windows\Temp does. */
export const makePrivateTemporary = async (prefix: string): Promise<string> => windows ? makePrivateTemporarySync(prefix) : await mkdtemp(prefix);
export function makePrivateTemporarySync(prefix: string): string {
  if (!windows) return mkdtempSync(prefix);
  for (;;) {
    const path = prefix + randomBytes(3).toString("hex");
    try { makePrivateDirectorySync(path); return path; }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
  }
}

const linked = (path: string) => Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${path}'`), { code: "ELOOP", syscall: "open", path });
/** The path stopped naming the object that was opened from it: its owner removed or replaced it meanwhile. */
const moved = (path: string, cause?: unknown) => Object.assign(new Error(`ESTALE: the file was replaced while it was opened, open '${path}'`, { cause }), { code: "ESTALE", syscall: "open", path });
const sameObject = (left: BigIntStats, right: BigIntStats) => left.ino === right.ino && left.dev === right.dev;
/** Windows has no O_NOFOLLOW, so the path must name the opened object itself, before and after it is opened. */
const nofollow = constants.O_NOFOLLOW ?? 0;
export async function openNoFollow(path: string, flags: number = constants.O_RDONLY, mode?: number): Promise<FileHandle> {
  if (!windows) return await open(path, flags | nofollow, mode);
  const creates = Boolean(flags & constants.O_CREAT);
  const before = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => { if (creates && error.code === "ENOENT") return null; throw error; });
  if (before?.isSymbolicLink()) throw linked(path);
  const file = await open(path, flags, mode);
  try {
    const opened = await file.stat({ bigint: true });
    const after = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => { throw error.code === "ENOENT" ? moved(path, error) : error; });
    if (after.isSymbolicLink()) throw linked(path);
    if (!sameObject(opened, after) || before && !sameObject(before, opened)) throw moved(path);
    return file;
  } catch (error) { await file.close(); throw error; }
}
export function openNoFollowSync(path: string, flags: number = constants.O_RDONLY): number {
  if (!windows) return openSync(path, flags | nofollow);
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink()) throw linked(path);
  const file = openSync(path, flags);
  try {
    if (!sameObject(before, fstatSync(file, { bigint: true })) || lstatSync(path).isSymbolicLink()) throw linked(path);
    return file;
  } catch (error) { closeSync(file); throw error; }
}

/** Makes a rename or removal in this folder durable. NTFS journals folder entries itself and refuses to flush a folder handle. */
export async function syncDirectory(path: string): Promise<void> {
  if (windows) return;
  const directory = await open(path, "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Before `replacement` takes the place of `original`, gives it the access list set on that file. Modes do this on POSIX. */
export const keepAccess = (original: string, replacement: string): void => { if (windows) copyExplicitAccess(original, replacement); };

/** Windows refuses access for a moment to a file that is being deleted or that a virus scanner or an indexer has open. Tries again for at most about 2 seconds. */
export async function retryRefused<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await action(); }
    catch (error) {
      if (!windows || attempt >= 12 || !(error instanceof Error && "code" in error && ["EPERM", "EACCES", "EBUSY"].includes(String(error.code)))) throw error;
      await sleep(Math.min(10 * 2 ** attempt, 250));
    }
  }
}

export const replaceFile = (source: string, target: string): Promise<void> => retryRefused(() => rename(source, target));

/** Removes a folder. On Windows a file that a scanner or a program that is just exiting still holds is tried again for at most about 2 seconds. */
const REMOVE_TREE = { recursive: true, force: true, maxRetries: windows ? 12 : 0, retryDelay: 25 } as const;
export const removeTree = (path: string): Promise<void> => rm(path, REMOVE_TREE);
export const removeTreeSync = (path: string): void => rmSync(path, REMOVE_TREE);

/** The one spelling of an existing path. On Windows only the native form resolves letter case and 8.3 short names. */
export const canonicalPathSync = (path: string): string => windows ? realpathSync.native(path) : realpathSync(path);

/**
 * `path` relative to `root`. A file system that ignores letter case can report the same folder in another spelling than the stored one
 * (a program's own working directory, for example), so a prefix that differs only in case counts when it is the very same directory.
 */
export function pathInRoot(root: string, path: string): string {
  const target = resolve(root, path), direct = relative(root, target), prefix = target.slice(0, root.length);
  if (!escapesRoot(direct) || prefix === root || prefix.toLowerCase() !== root.toLowerCase() || target.length > root.length && target[root.length] !== sep) return direct;
  const [stored, spelled] = [root, prefix].map((folder) => statSync(folder, { bigint: true, throwIfNoEntry: false }));
  return stored && spelled && stored.dev === spelled.dev && stored.ino === spelled.ino ? slashed(target.slice(root.length + 1)) : direct;
}
export const escapesRoot = (path: string): boolean => path === ".." || path.startsWith("../") || isAbsolute(path);
