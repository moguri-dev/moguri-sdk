import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute, resolve } from "node:path";
import { canonicalPathSync, makePrivateDirectorySync } from "../../../packages/client/src/private-files.ts";
import { relative } from "../../../packages/client/src/host-paths.ts";

const safe = (sessionId: string) => sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
/** A session's own folder under the system temporary directory (D99). It is created on first use and removed when the session ends. */
export function sessionScratch(sessionId: string, base = tmpdir()): string { return join(base, "moguri", safe(sessionId)); }
/** Creates the folder, private to the user, and returns its real path (macOS `/tmp` is a link). */
export function ensureSessionScratch(sessionId: string, base = tmpdir()): string {
  const path = sessionScratch(sessionId, base);
  makePrivateDirectorySync(path, { recursive: true });
  return canonicalPathSync(path);
}
export function insideScratch(scratch: string, path: string): boolean {
  const scoped = relative(scratch, resolve(path));
  return scoped === "" || !isAbsolute(scoped) && scoped !== ".." && !scoped.startsWith("../");
}
export async function removeSessionScratch(sessionId: string, base = tmpdir(), log: (message: string) => void = (message) => console.error(message)): Promise<void> {
  try { await rm(sessionScratch(sessionId, base), { recursive: true, force: true, maxRetries: 2 }); }
  catch (error) { log(`Moguri could not remove the session's temporary folder: ${error instanceof Error ? error.message : String(error)}`); }
}
export const scratchGuidance = (scratch: string) => ` Temporary files go in ${scratch}, removed with the session; no other folder outside the workspace.`;
