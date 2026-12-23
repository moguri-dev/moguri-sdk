import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { userInfo } from "node:os";

const windows = process.platform === "win32", EVERYONE = "*S-1-1-0";
const icacls = (...args: string[]) => { execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), args, { stdio: "pipe", windowsHide: true }); };
/** Lets every account on this computer read a private file or folder. */
export function letOthersIn(path: string, mode: 0o644 | 0o755): void { if (windows) icacls(path, "/grant", `${EVERYONE}:R`); else chmodSync(path, mode); }
/** Undoes letOthersIn. */
export function keepOthersOut(path: string, mode: 0o600 | 0o700): void { if (windows) icacls(path, "/remove", EVERYONE); else chmodSync(path, mode); }
/** Stops this user from creating, replacing or removing anything in a folder, until allowWriting. */
export function denyWriting(folder: string): void { if (windows) icacls(folder, "/deny", `${userInfo().username}:(WD,AD,DC)`); else chmodSync(folder, 0o500); }
export function allowWriting(folder: string): void { if (windows) icacls(folder, "/remove:d", userInfo().username); else chmodSync(folder, 0o700); }

/** Removes a generated folder. Windows keeps a file or folder busy for a moment after the process that used it ends. */
export const removeGenerated = (path: string): Promise<void> => rm(path, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
