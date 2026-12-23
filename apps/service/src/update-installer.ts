import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, open, realpath, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { bundleTreeSha512, detachTranslocations, fileSha512, verifyBundleIdentity } from "./bundle-tree.ts";
import { installerIntent, readInstallJournal, readPrivateInstallerFile, writeInstallJournal } from "./update-installation.ts";
import type { UpdateInstallJournal, UpdateInstallerIntent } from "../../../packages/protocol/src/index.ts";

const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
async function reviewedDirectory(path: string): Promise<void> {
  const directory = await lstat(path);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || directory.mode & 0o077 ||
    await realpath(path) !== path) throw new Error("The reviewed same-filesystem installation directory changed.");
}
async function syncDirectory(path: string): Promise<void> { const parent = await open(path, "r"); try { await parent.sync(); } finally { await parent.close(); } }
export async function performBundleReplacement(intent: UpdateInstallerIntent, intentDigest: string, hooks: {
  launch: (path: string) => Promise<void>; afterBackup?: () => Promise<void>; detach?: (root: string) => Promise<string[]>;
}): Promise<void> {
  const write = (state: UpdateInstallJournal["state"], diagnostic: string | null = null) => writeInstallJournal(intent.journal, { schemaVersion: 1, id: intent.id, intentDigest, state, diagnostic });
  let verified = false;
  try {
    installerIntent(intent);
    await reviewedDirectory(dirname(intent.candidate));
    if (await bundleTreeSha512(intent.destination) !== intent.oldBundleSha512 || await bundleTreeSha512(intent.candidate) !== intent.bundleSha512) throw new Error("Actual old/candidate application bytes changed after review. Nothing was replaced.");
    await verifyBundleIdentity(intent.candidate, intent.version, intent.arch);
    try { await lstat(intent.backup); throw new Error("The exact previous-app backup path already exists. It was not overwritten."); } catch (error) { if (!missing(error)) throw error; }
    await write("replacing");
    const attached = await (hooks.detach ?? detachTranslocations)(intent.destination);
    await rename(intent.destination, intent.backup); await hooks.afterBackup?.();
    try { await lstat(intent.destination); throw new Error("Another destination appeared after preserving the old app. Nothing there was overwritten."); } catch (error) { if (!missing(error)) throw error; }
    await rename(intent.candidate, intent.destination);
    await syncDirectory(dirname(intent.destination));
    if (await bundleTreeSha512(intent.destination) !== intent.bundleSha512) throw new Error("The actual replacement bytes did not verify. The previous app and original stage remain retained.");
    verified = true;
    await write("installed", `Moguri ${intent.version} was installed and is reopening.${attached.length ? " macOS still holds a view of the previous app. If Moguri does not open (error -47), restart the Mac." : ""}`);
    await hooks.launch(intent.destination);
  } catch (error) {
    await write(verified ? "installed" : "partial", error instanceof Error ? error.message : "Application replacement is unconfirmed. Inspect original candidate, destination and previous-app backup.");
    throw error;
  }
}
/** How the newly installed app's start went. `unknown` covers a start nobody confirmed in time and an app that quit normally. */
export type LaunchOutcome = { status: "started" | "unknown" } | { status: "failed"; reason: string };
/**
 * Starts the new version and waits until its service confirms it runs, which it does by writing `started` to this journal. The service
 * then removes the finished update, so a journal that is gone is the same confirmation.
 */
export async function launchAndConfirm(path: string, env: NodeJS.ProcessEnv, started: () => Promise<boolean>, timeoutMs = 3 * 60_000, pollMs = 250): Promise<LaunchOutcome> {
  let exit: string | null | undefined;
  const child = spawn(path, [], { detached: true, stdio: "ignore", env, cwd: env.HOME ?? homedir() });
  child.once("error", (error) => { exit = `it could not be started: ${error.message}`; });
  child.once("exit", (code, signal) => { exit ??= code === 0 ? null : signal ? `it was stopped by ${signal}` : `it exited with status ${code}`; });
  const deadline = Date.now() + timeoutMs;
  try {
    while (true) {
      const ended = exit;
      if (await started()) return { status: "started" };
      if (ended) return { status: "failed", reason: ended };
      if (ended === null || Date.now() >= deadline) return { status: "unknown" };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  } finally { child.unref(); }
}
function storeSchema(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return Number(db.prepare("PRAGMA user_version").get()?.user_version); } finally { db.close(); }
}
/**
 * Replaces one AppImage. The rename is atomic, so its path always names a complete app. The old file stays beside it until the new version
 * confirms it started. When the new version fails to start, the old file goes back, unless the new version already changed the state
 * database in a way the old one cannot read.
 */
export async function performAppImageReplacement(intent: UpdateInstallerIntent, intentDigest: string, hooks: {
  launch: (path: string) => Promise<LaunchOutcome>; reopen: (path: string) => Promise<void>; afterBackup?: () => Promise<void>;
}): Promise<void> {
  const write = (state: UpdateInstallJournal["state"], diagnostic: string | null = null) => writeInstallJournal(intent.journal, { schemaVersion: 1, id: intent.id, intentDigest, state, diagnostic });
  const parent = dirname(intent.destination);
  let replaced = false;
  const restore = async (reason: string) => {
    if (await fileSha512(intent.backup) !== intent.oldBundleSha512) throw new Error(`${reason} The previous version in ${intent.backup} changed, so it was not put back.`);
    await rename(intent.backup, intent.destination); replaced = false; await syncDirectory(parent);
  };
  try {
    installerIntent(intent);
    await reviewedDirectory(dirname(intent.candidate));
    if (await fileSha512(intent.candidate) !== intent.bundleSha512 || await fileSha512(intent.destination) !== intent.oldBundleSha512) throw new Error("The installed or downloaded AppImage changed after it was checked. Nothing was replaced.");
    await write("replacing");
    try { await link(intent.destination, intent.backup); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && ["EPERM", "ENOTSUP", "EOPNOTSUPP", "EMLINK", "ENOSYS"].includes(String(error.code)))) throw error;
      await copyFile(intent.destination, intent.backup, constants.COPYFILE_EXCL);
    }
    if (await fileSha512(intent.backup) !== intent.oldBundleSha512) throw new Error("The copy of the previous version did not verify. Nothing was replaced.");
    await hooks.afterBackup?.();
    await rename(intent.candidate, intent.destination); replaced = true;
    await syncDirectory(parent);
    if (await fileSha512(intent.destination) !== intent.bundleSha512) { await restore("The replaced AppImage did not verify."); throw new Error("The replaced AppImage did not verify, so the previous version was put back."); }
    await write("installed", `Moguri ${intent.version} was installed and is starting.`);
  } catch (error) {
    await write("partial", error instanceof Error ? error.message : "The AppImage replacement is unconfirmed.");
    if (!replaced) await hooks.reopen(intent.destination).catch((failure: unknown) => console.error("Moguri installer could not reopen the current version:", failure instanceof Error ? failure.message : failure));
    throw error;
  }
  const outcome = await hooks.launch(intent.destination);
  if (outcome.status !== "failed") {
    if (outcome.status === "unknown") console.error(`Moguri installer: ${intent.version} did not confirm that it started. The previous version stays in ${intent.backup}.`);
    return;
  }
  const failed = `Moguri ${intent.version} didn't start (${outcome.reason}).`;
  try {
    if (storeSchema(intent.store!.path) !== intent.store!.schema) {
      await write("installed", `${failed} It had already updated your data, which the previous version can't read, so it was not put back. The previous version is in ${intent.backup}.`); return;
    }
    await restore(failed);
  } catch (error) {
    await write("installed", `${failed} The previous version was not put back: ${error instanceof Error ? error.message : "unknown error"} It is in ${intent.backup}.`.slice(0, 4096));
    throw error;
  }
  await write("rolled_back", `${failed} The previous version was put back.`);
  await hooks.reopen(intent.destination);
}
async function main(): Promise<void> {
  const [path, expectedDigest] = process.argv.slice(2);
  if (!path || !expectedDigest || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw new Error("An exact original installer intent/digest is required.");
  const text = await readPrivateInstallerFile(path);
  if (createHash("sha256").update(text).digest("hex") !== expectedDigest) throw new Error("The immutable original installer intent changed.");
  const intent = installerIntent(JSON.parse(text));
  if (process.ppid !== intent.servicePid || await realpath(process.execPath) !== await realpath(intent.runtime.path) ||
    fileURLToPath(import.meta.url) !== intent.helper.path || await fileSha512(intent.runtime.path) !== intent.runtime.sha512 || await fileSha512(intent.helper.path) !== intent.helper.sha512 ||
    dirname(path) !== dirname(intent.helper.path)) throw new Error("The current trusted installer/runtime lost its exact retained parent or byte identity.");
  if ((intent.package === "appimage") === (process.platform === "darwin") && process.env.MOGURI_TEST_WINDOW !== "hidden") throw new Error("This installer intent belongs to another platform.");
  const hidden = process.env.MOGURI_TEST_WINDOW === "hidden";
  const appEnvironment = hidden ? undefined : intent.session;
  if (intent.package === "appimage" && !hidden && !appEnvironment) throw new Error("This AppImage installer does not know which display to open the new version on.");
  const previous = await readInstallJournal(intent.journal);
  if (previous.id !== intent.id || previous.intentDigest !== expectedDigest || previous.state !== "prepared") throw new Error("Installer intent was already consumed or changed. No replacement was replayed.");
  let armed = false, started = false;
  const finish = async () => {
    if (started) return; started = true;
    if (!armed) { await writeInstallJournal(intent.journal, { ...previous, state: "partial", diagnostic: "Original service ownership ended before the exact shutdown/arm acknowledgement. No installation was replayed." }); return; }
    const deadline = Date.now() + 60_000;
    const mayExist = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") return false; throw error; } };
    while (mayExist(intent.servicePid) || mayExist(intent.desktopPid)) {
      if (Date.now() >= deadline) { await writeInstallJournal(intent.journal, { ...previous, state: "partial", diagnostic: "The exact original service/desktop exit was not confirmed. No PID was signalled and no app was replaced." }); return; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (intent.package === "appimage") {
      await performAppImageReplacement(intent, expectedDigest, {
        launch: async (path) => {
          if (!appEnvironment) {
            await writeInstallJournal(intent.journal, { ...previous, state: "installed", diagnostic: "Generated hidden AppImage replacement verified. Launching it was deliberately suppressed." }); return { status: "unknown" };
          }
          return launchAndConfirm(path, appEnvironment, async () => {
            try { return (await readInstallJournal(intent.journal)).state === "started"; } catch (error) { if (missing(error)) return true; throw error; }
          });
        },
        reopen: async (path) => {
          if (!appEnvironment) return;
          const child = spawn(path, [], { detached: true, stdio: "ignore", env: appEnvironment, cwd: appEnvironment.HOME });
          await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
          child.unref();
        },
      });
      return;
    }
    await performBundleReplacement(intent, expectedDigest, { launch: async (path) => {
      if (hidden) {
        await writeInstallJournal(intent.journal, { ...previous, state: "installed", diagnostic: "Generated hidden bundle replacement verified. OS application launch was deliberately suppressed." }); return;
      }
      await promisify(execFile)("/usr/bin/open", ["-n", path], { timeout: 15_000, maxBuffer: 4096 });
    } });
  };
  process.on("message", (message: unknown) => {
    if (!message || typeof message !== "object" || !("id" in message) || message.id !== intent.id || !("intentDigest" in message) || message.intentDigest !== expectedDigest || !("action" in message) || message.action !== "arm" || armed) return;
    void writeInstallJournal(intent.journal, { ...previous, state: "armed", diagnostic: null }).then(() => {
      armed = true; process.send?.({ type: "armed", id: intent.id, intentDigest: expectedDigest });
    }).catch((error: unknown) => { console.error("Installer arm acknowledgement failed:", error instanceof Error ? error.message : "private journal failure"); process.exitCode = 1; process.disconnect?.(); });
  });
  process.once("disconnect", () => { void finish().catch((error: unknown) => { console.error("Moguri installer retained a partial outcome:", error instanceof Error ? error.message : "inspect the private journal"); process.exitCode = 1; }); });
  process.send?.({ type: "ready", id: intent.id, intentDigest: expectedDigest });
}
if (import.meta.main) void main().catch((error: unknown) => { console.error("Moguri installer refused:", error instanceof Error ? error.message : "invalid original intent"); process.exitCode = 1; process.disconnect?.(); });
