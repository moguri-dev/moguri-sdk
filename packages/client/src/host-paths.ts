import { isAbsolute, posix, relative as nativeRelative, win32 } from "node:path";
import { MoguriError } from "../../protocol/src/core.ts";

const windows = process.platform === "win32";
/** A native path with `/` separators. A backslash is an ordinary character in names on other platforms. */
export const slashed = (path: string): string => windows ? path.replaceAll("\\", "/") : path;
/** node:path's relative, always with `/`: project paths are shown, stored and compared in one form on every platform. */
export const relative: (from: string, to: string) => string = windows ? (from, to) => slashed(nativeRelative(from, to)) : nativeRelative;

/** The Windows spelling of a path as Git Bash writes it, `/c/Users/...`. Other paths, and paths on other platforms, stay as they are. */
export const fromShellPath = (path: string, platform: NodeJS.Platform = process.platform): string => platform === "win32" ? path.replace(/^\/([a-z])(?=\/|$)/i, (_, drive: string) => `${drive.toUpperCase()}:`) : path;

/** The program a command word names. Windows ignores letter case and finds `NODE.EXE` and `npm.cmd` as `node` and `npm`. */
export const programName = (word: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? win32.basename(word).toLowerCase().replace(/\.(?:exe|com|cmd|bat)$/, "") : posix.basename(word);

/** Path spelling used to compare two paths on a disk that ignores letter case, as macOS and Windows disks do by default. */
export const foldPath = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin" ? path.normalize("NFC").toLowerCase() : platform === "win32" ? path.toLowerCase() : path;

const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)/i;
/**
 * Whether Windows would give this one path part another meaning: a device (`NUL`, `COM1.txt`), an alternate data stream (`file:stream`),
 * or a name it silently changes by dropping a final dot or space.
 */
export const isReservedWindowsName = (part: string): boolean => /[<>:"|?*\u0000-\u001f]|[. ]$/.test(part) && part !== "." && part !== ".." || RESERVED.test(part);
/** Refuses relative project paths that Windows would read as something else. Does nothing on other platforms. */
export function assertHostPathName(path: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32" && path.split(/[\\/]/).some(isReservedWindowsName)) {
    throw new MoguriError("path_denied", "This name has a special meaning on Windows (a device, a data stream, or a final dot or space). Choose another file name.");
  }
}
/** Whether an absolute path is on a local disk letter. Network shares, `\\?\` and `\\.\` paths are not: they have no owner this service can check. */
export const isDiskPath = (path: string, platform: NodeJS.Platform = process.platform): boolean => platform !== "win32" ? isAbsolute(path) : /^[a-z]:[\\/]/i.test(path);
export function assertDiskPath(path: string, platform: NodeJS.Platform = process.platform): void {
  if (!isDiskPath(path, platform)) throw new MoguriError("path_unsupported", platform === "win32" ?
    "Choose a folder on a local disk, such as C:\\Projects\\app. Network shares and mapped network drives are not supported on Windows." : "Choose an absolute path.");
}
