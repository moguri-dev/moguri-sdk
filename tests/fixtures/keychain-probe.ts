import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retentionKey } from "../../apps/service/src/retention-key.ts";
import { MoguriError } from "../../packages/protocol/src/index.ts";

// Asks for the data key of a new generated store in this process's environment and reports how the request ended.
const directory = await mkdtemp(join(tmpdir(), "moguri-generated-keychain-probe-"));
try {
  const database = join(directory, "state.sqlite");
  let code = "stored", actionable = false;
  try { await retentionKey(database); }
  catch (error) {
    code = error instanceof MoguriError ? error.code : "unexpected";
    actionable = error instanceof Error && /dbus-run-session/.test(error.message) && /Nothing was stored in plain text/.test(error.message);
  }
  const files = await readdir(directory);
  const plaintext = files.some((name) => name !== "state.sqlite") || (await stat(database)).size > 0;
  console.log(JSON.stringify({ code, actionable, plaintext }));
} finally { await rm(directory, { recursive: true, force: true }); }
