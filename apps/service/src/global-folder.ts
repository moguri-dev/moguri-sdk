import { createHash, randomUUID } from "node:crypto";
import { open, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { MoguriError } from "../../../packages/protocol/src/index.ts";
import { makePrivateDirectory, replaceFile } from "../../../packages/client/src/private-files.ts";

/**
 * The user's home whose `.moguri` folder holds the global settings and instructions files. Undefined leaves that folder alone: an
 * explicitly isolated state folder must not overwrite the installed app's files. `MOGURI_AGENT_CONFIG_HOME` picks another home, empty none.
 */
export function installedConfigHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.MOGURI_AGENT_CONFIG_HOME !== undefined) return env.MOGURI_AGENT_CONFIG_HOME || undefined;
  return env.MOGURI_STATE_DIR && env.MOGURI_STATE_DIR_EXPLICIT !== "0" ? undefined : env.HOME || homedir();
}
export const globalFile = (home: string, name: string): string => join(home, ".moguri", name);
export const textDigest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The file's text, or null when it doesn't exist. */
export async function readGlobalFile(path: string, limit: number): Promise<string | null> {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > limit) throw new MoguriError("global_file", `${path} is not a regular file of at most ${Math.round(limit / 1024)} KiB.`, 409);
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
/** Replaces the file in one step, so a reader or a crash never sees half of it. A link (into a dotfiles folder, say) is kept and its target replaced. */
export async function writeGlobalFile(path: string, text: string): Promise<void> {
  await makePrivateDirectory(dirname(path), { recursive: true });
  const target = await realpath(path).catch(() => path), temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    await replaceFile(temporary, target);
  } catch (error) { await rm(temporary, { force: true }); throw error; }
}
