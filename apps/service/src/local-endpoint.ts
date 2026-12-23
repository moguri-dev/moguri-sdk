import { randomBytes } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import type { Server } from "node:net";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isUserPrivate } from "../../../packages/client/src/private-files.ts";
import { excludesOthers, trustedOwner } from "../../../packages/client/src/windows-acl.ts";
import { currentUserSid, protectPipe, readPipeSecurity } from "../../../packages/client/src/windows-native.ts";

const windows = process.platform === "win32";
/** A Unix socket inside a private folder, or on Windows a named pipe with an unguessable name that belongs to that folder. */
export const localEndpoint = (directory: string, name: string): string =>
  windows ? `\\\\.\\pipe\\moguri-${basename(directory)}-${randomBytes(16).toString("hex")}` : join(directory, name);
export const isLocalEndpoint = (endpoint: string, directory: string, name: string): boolean => {
  const prefix = `\\\\.\\pipe\\moguri-${basename(directory)}-`;
  return windows ? endpoint.startsWith(prefix) && /^[a-f0-9]{32}$/.test(endpoint.slice(prefix.length)) : endpoint === join(directory, name) && Buffer.byteLength(endpoint) < 104;
};
/**
 * Listens for this user only. libuv creates the first instance of a pipe exclusively, so a name another program already took fails here.
 * The default access list of a new pipe lets other accounts read but not write, and is replaced before any connection is handled.
 */
export async function listenPrivately(server: Server, endpoint: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      try { if (windows) protectPipe(endpoint); resolve(); } catch (error) { server.close(); reject(error); }
    });
  });
  if (!windows) await chmod(endpoint, 0o600);
}
/** Whether the endpoint belongs to this user and keeps every other ordinary account out. Throws ENOENT when nothing listens there. */
export async function isPrivateEndpoint(endpoint: string): Promise<boolean> {
  if (!windows) { const metadata = await lstat(endpoint); return metadata.isSocket() && isUserPrivate(endpoint, metadata); }
  for (let attempt = 0; ; attempt++) {
    try { const security = readPipeSecurity(endpoint), user = currentUserSid(); return trustedOwner(security.owner, user) && excludesOthers(security.entries, user); }
    // Every instance is briefly taken while the server accepts another client.
    catch (error) { if (attempt >= 20 || !(error instanceof Error && "code" in error && error.code === "EBUSY")) throw error; await sleep(50); }
  }
}
/** A pipe disappears with its server; a socket file has to be removed. */
export const removeEndpoint = async (endpoint: string): Promise<void> => { if (!windows) await unlink(endpoint); };
