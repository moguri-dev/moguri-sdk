import { cp, lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { MoguriError, type SessionHomeRoot } from "../../../packages/protocol/src/index.ts";
import { captureChatHome } from "./chat-workspace.ts";
import { makePrivateDirectory, replaceFile } from "../../../packages/client/src/private-files.ts";

const missing = (error: unknown) => error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code));
/**
 * The folder an "ask Moguri" chat works in (D89): a private copy of the Moguri docs and code that the app bundles, one per bundled
 * version, so a chat never writes into the app and an update never moves an existing chat's folder.
 */
export async function moguriReferenceRoot(source: string | undefined, stateDir: string): Promise<SessionHomeRoot> {
  if (!source) throw new MoguriError("moguri_reference_missing", "This build has no bundled Moguri docs and code, so ask Moguri can't start. Use a packaged app or set MOGURI_REFERENCE_DIR.", 409);
  let version: string;
  try { version = (await readFile(join(source, "VERSION"), "utf8")).trim(); }
  catch (error) {
    if (!missing(error)) throw error;
    throw new MoguriError("moguri_reference_missing", `The bundled Moguri docs and code at ${source} are missing their VERSION file, so ask Moguri can't start.`, 409);
  }
  if (!/^[0-9A-Za-z.+_-]{1,100}$/.test(version)) throw new MoguriError("moguri_reference_version", "The bundled Moguri docs and code have an invalid VERSION, so ask Moguri can't start.", 409);
  const parent = join(stateDir, "moguri-reference"), target = join(parent, version);
  try { await lstat(target); }
  catch (error) {
    if (!missing(error)) throw error;
    await makePrivateDirectory(parent, { recursive: true });
    const staging = join(parent, `.${version}-${randomUUID()}`);
    try {
      await cp(source, staging, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
      await replaceFile(staging, target);
    } catch (copy) {
      await rm(staging, { recursive: true, force: true });
      if (!(copy instanceof Error && "code" in copy && ["EEXIST", "ENOTEMPTY"].includes(String(copy.code)))) throw copy;
    }
  }
  return captureChatHome(target);
}
