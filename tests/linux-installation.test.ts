import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileSha512 } from "../apps/service/src/bundle-tree.ts";
import { pinnedLinuxApplication, shellArgument } from "../apps/service/src/linux-application.ts";
import { launchAndConfirm, performAppImageReplacement, type LaunchOutcome } from "../apps/service/src/update-installer.ts";
import { readInstallJournal, writeInstallJournal } from "../apps/service/src/update-installation.ts";
import { reconcileInstallation } from "../apps/service/src/updates.ts";
import type { ApplicationUpdate, UpdateInstallerIntent } from "../packages/protocol/src/index.ts";
import { appUpdate } from "./fixtures/windows.ts";

const exists = (path: string) => access(path).then(() => true, () => false);
const intentDigest = "c".repeat(64), deadPid = 2 ** 22 + 17;
/** An installed "AppImage" and its replacement, as shell scripts, so a real start, exit and rollback run on any host. */
async function installation(t: TestContext, next: string, old = "exit 0") {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-appimage-"))); t.after(() => rm(directory, { recursive: true, force: true }));
  const id = randomUUID(), destination = join(directory, "Moguri.AppImage"), sibling = join(directory, `.Moguri-update-${id}`), helper = join(directory, "helper"), database = join(directory, "moguri.sqlite");
  await mkdir(sibling, { mode: 0o700 }); await mkdir(helper, { mode: 0o700 });
  const script = (body: string) => `#!/bin/sh\n${body}\n`, candidate = join(sibling, "Moguri.AppImage");
  await writeFile(destination, script(`echo old >> "${directory}/runs"; ${old}`), { mode: 0o755 }); await writeFile(candidate, script(`echo new >> "${directory}/runs"; ${next}`), { mode: 0o755 });
  const db = new DatabaseSync(database); db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=137; CREATE TABLE generated (id)"); db.close();
  const intent: UpdateInstallerIntent = { schemaVersion: 1, id, keyId: "generated-store", version: "1.1.0", arch: "x64", destination, candidate, backup: join(sibling, "previous.AppImage"), journal: join(helper, "journal.json"),
    oldBundleSha512: await fileSha512(destination), bundleSha512: await fileSha512(candidate), servicePid: deadPid, desktopPid: deadPid, package: "appimage", store: { path: database, schema: 137 },
    runtime: { path: join(helper, "node"), sha512: "a".repeat(128) }, helper: { path: join(helper, "installer.mjs"), sha512: "b".repeat(128) } };
  const env = { PATH: "/usr/bin:/bin", HOME: directory }, started = async () => (await readInstallJournal(intent.journal)).state === "started";
  const reopened: string[] = [];
  const replace = (hooks: { launch?: (path: string) => Promise<LaunchOutcome>; afterBackup?: () => Promise<void> } = {}) => performAppImageReplacement(intent, intentDigest, {
    launch: (path) => launchAndConfirm(path, env, started, 5_000, 20), reopen: async (path) => { reopened.push(await fileSha512(path)); }, ...hooks });
  const record: ApplicationUpdate = { id, commandId: "generated", status: "installing", currentVersion: "1.0.0", stagedBundle: candidate, diagnostic: null,
    release: { repositoryId: 42, releaseId: 1, manifestAssetId: 2, archiveAssetId: 3, manifest: { schemaVersion: 1, platform: "linux", repository: "moguri-dev/moguri", version: "1.1.0", arch: "x64", appId: "dev.moguri.app",
      packages: { appimage: { name: "generated", bytes: 1, sha512: intent.bundleSha512 }, deb: { name: "generated", bytes: 1, sha512: "0".repeat(128) } } } },
    installation: { helperDirectory: helper, journal: intent.journal, requestedProfileId: "generated", helperPid: deadPid, intentDigest,
      review: { id, version: "1.1.0", destination, stagedBundle: candidate, candidateSibling: candidate, backup: intent.backup, oldBundleSha512: intent.oldBundleSha512, bundleSha512: intent.bundleSha512, digest: "e".repeat(64), package: "appimage" } } };
  const journal = () => readInstallJournal(intent.journal), reconcile = (version: string) => reconcileInstallation(record, { root: destination, version });
  return { directory, intent, replace, reopened, journal, reconcile, database };
}

test("the new AppImage takes the old one's place and the old file stays until the new version confirms it started", appUpdate, async (t) => {
  const { intent, replace, reopened, journal, reconcile } = await installation(t, "sleep 5");
  await replace({ launch: async (path) => {
    assert.equal(await fileSha512(path), intent.bundleSha512); assert.equal(await fileSha512(intent.backup), intent.oldBundleSha512);
    await writeInstallJournal(intent.journal, { ...await journal(), state: "started" }); return { status: "started" };
  } });
  assert.equal((await reconcile("1.1.0")).status, "completed"); assert.deepEqual(reopened, []); assert.equal((await journal()).state, "started");
});

test("a new version that fails to start is rolled back and the old one reopens", appUpdate, async (t) => {
  const { directory, intent, replace, reopened, journal, reconcile } = await installation(t, "exit 3");
  await replace();
  assert.equal(await fileSha512(intent.destination), intent.oldBundleSha512); assert.equal(await exists(intent.backup), false); assert.deepEqual(reopened, [intent.oldBundleSha512]);
  assert.equal(await readFile(join(directory, "runs"), "utf8"), "new\n");
  const value = await journal(); assert.equal(value.state, "rolled_back"); assert.match(value.diagnostic!, /1\.1\.0 didn't start \(it exited with status 3\)\. The previous version was put back/);
  const outcome = await reconcile("1.0.0"); assert.equal(outcome.status, "failed"); assert.equal(outcome.rolledBack, true); assert.match(outcome.diagnostic!, /try it again/);
});

test("a file that can't be executed at all is rolled back too", appUpdate, async (t) => {
  const { intent, replace, journal } = await installation(t, "exit 0"); await chmod(intent.candidate, 0o600);
  await replace(); assert.equal((await journal()).state, "rolled_back"); assert.equal(await fileSha512(intent.destination), intent.oldBundleSha512);
});

test("the old version is not put back once the new one has migrated the data", appUpdate, async (t) => {
  const { intent, replace, reopened, journal, database } = await installation(t, "exit 3");
  await replace({ launch: async () => { const db = new DatabaseSync(database); db.exec("PRAGMA user_version=138"); db.close(); return { status: "failed", reason: "generated" }; } });
  assert.equal((await journal()).state, "installed"); assert.match((await journal()).diagnostic!, /already updated your data.*previous\.AppImage/);
  assert.equal(await fileSha512(intent.destination), intent.bundleSha512); assert.equal(await fileSha512(intent.backup), intent.oldBundleSha512); assert.deepEqual(reopened, []);
});

test("a start nobody confirmed keeps both versions and rolls nothing back", appUpdate, async (t) => {
  const { intent, replace, reopened } = await installation(t, "exit 0"); await replace();
  assert.equal(await fileSha512(intent.destination), intent.bundleSha512); assert.equal(await exists(intent.backup), true); assert.deepEqual(reopened, []);
});

test("an interruption before the swap leaves the old AppImage in place, reopens it and doesn't block later updates", appUpdate, async (t) => {
  const { intent, replace, reopened, journal, reconcile } = await installation(t, "exit 0");
  await assert.rejects(replace({ afterBackup: async () => { throw new Error("Generated interruption."); } }), /Generated interruption/);
  assert.equal(await fileSha512(intent.destination), intent.oldBundleSha512); assert.deepEqual(reopened, [intent.oldBundleSha512]); assert.equal((await journal()).state, "partial");
  assert.equal((await reconcile("1.0.0")).status, "failed");
});

test("a power loss right after the swap is settled by the version that runs next", appUpdate, async (t) => {
  const { intent, reconcile } = await installation(t, "exit 0");
  await writeInstallJournal(intent.journal, { schemaVersion: 1, id: intent.id, intentDigest, state: "replacing", diagnostic: null });
  await link(intent.destination, intent.backup); await rm(intent.destination); await link(intent.candidate, intent.destination);
  assert.equal((await reconcile("1.1.0")).status, "completed");
});

test("an AppImage or download that changed after the review is not touched", appUpdate, async (t) => {
  for (const which of ["destination", "candidate"] as const) {
    const { intent, replace, journal } = await installation(t, "exit 0"); await writeFile(intent[which], "generated change"); const before = await fileSha512(intent.destination);
    await assert.rejects(replace(), /changed after it was checked/); assert.equal(await fileSha512(intent.destination), before); assert.equal(await exists(intent.backup), false); assert.equal((await journal()).state, "partial");
  }
});

test("the packaged Linux app is recognized by where its own runtime lives, not by APPIMAGE alone", appUpdate, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-linux-app-"))); t.after(() => rm(directory, { recursive: true, force: true }));
  const mount = join(directory, "mount"), root = join(mount, "opt/Moguri"), app = join(root, "resources/app"), execPath = join(app, "node_modules/node/bin/node"), appImage = join(directory, "Moguri.AppImage"), dpkgList = join(directory, "moguri.list");
  await mkdir(join(app, "node_modules/node/bin"), { recursive: true }); await writeFile(execPath, ""); await writeFile(appImage, "");
  await writeFile(join(app, "package.json"), JSON.stringify({ name: "moguri", version: "1.0.0", main: "dist/desktop/main.mjs" }));
  assert.deepEqual(await pinnedLinuxApplication({ execPath, env: { APPIMAGE: appImage, APPDIR: mount } }), { kind: "appimage", root, version: "1.0.0", appImage });
  assert.deepEqual(await pinnedLinuxApplication({ execPath, env: { APPIMAGE: "/generated/Terminal.AppImage", APPDIR: directory } }), { kind: "directory", root, version: "1.0.0" });
  assert.equal((await pinnedLinuxApplication({ execPath, env: {}, dpkgList }))?.kind, "directory");
  await writeFile(dpkgList, ""); assert.equal((await pinnedLinuxApplication({ execPath, env: {}, dpkgList }))?.kind, "deb");
  assert.equal(await pinnedLinuxApplication({ env: { APPIMAGE: appImage, APPDIR: mount } }), undefined);
  // Homebrew's `moguri` command starts the AppImage through its Caskroom link; an update must replace the file, not that link.
  const brewLink = join(directory, "Caskroom.AppImage"); await symlink(appImage, brewLink);
  assert.equal((await pinnedLinuxApplication({ execPath, env: { APPIMAGE: brewLink, APPDIR: mount } }))?.appImage, appImage);
});

test("a pasted command keeps every path one argument, and a path that could end the line gives no command", () => {
  assert.equal(shellArgument("/home/generated/Moguri-1.1.0-linux-x64.deb"), "/home/generated/Moguri-1.1.0-linux-x64.deb");
  assert.equal(shellArgument("/home/It's $(generated) & `more`/a.deb"), "'/home/It'\\''s $(generated) & `more`/a.deb'");
  for (const path of ["/tmp/a\nrm b", "/tmp/a\u001b[2J", "/tmp/a\u2028b"]) assert.equal(shellArgument(path), null);
});
