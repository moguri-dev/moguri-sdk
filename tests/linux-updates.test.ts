import assert from "node:assert/strict";
import { access, chmod, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { GLOBAL_PROFILE_ID, MoguriSdk, type Connection } from "../packages/sdk/src/index.ts";
import { waitForUpdateInstallArm } from "../packages/sdk/src/node.ts";
import { readInstallJournal } from "../apps/service/src/update-installation.ts";
import { startService } from "../apps/service/src/server.ts";
import type { LinuxApplication } from "../apps/service/src/linux-application.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { generatedAppImage, generatedDeb, generatedInstalledAppImage, generatedLinuxRelease, generatedReaders, generatedSigstore, serveLinuxReleases, type GeneratedLinuxRelease } from "./fixtures/linux-updates.ts";
import { appUpdate } from "./fixtures/windows.ts";

const exists = (path: string) => access(path).then(() => true, () => false);
async function settled<T>(read: () => Promise<T | null>, timeout = 20_000): Promise<T> {
  for (const deadline = Date.now() + ciTime(timeout); Date.now() < deadline;) { const value = await read(); if (value !== null) return value; await new Promise((resolve) => setTimeout(resolve, 25)); }
  throw new Error("The generated update did not settle before the deadline.");
}
const vault = { read: async () => null, write: async () => {}, remove: async () => {} };
interface Setup { kind?: LinuxApplication["kind"]; version?: string; arch?: "arm64" | "x64"; prefixes?: (directory: string) => string[]; folder?: string }
async function linuxHost(t: TestContext, build: (attest: Awaited<ReturnType<typeof generatedSigstore>>["attest"]) => Promise<GeneratedLinuxRelease[]>, setup: Setup = {}) {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const fixture = await setupFixture(); cleanup.push(() => fixture.close()); await fixture.service.close();
  const sigstore = await generatedSigstore(), feed = await serveLinuxReleases(await build(sigstore.attest)); cleanup.push(() => feed.close());
  const directory = await realpath(fixture.directory), version = setup.version ?? "1.0.0", appImage = await generatedInstalledAppImage(join(directory, setup.folder ?? "Applications"), version);
  const kind = setup.kind ?? "appimage";
  let trusted = 0;
  const start = async (running = version) => {
    const service = await startService({ stateDir: join(directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      updates: { version: running, arch: setup.arch ?? "x64", vault, fetch: feed.fetcher, homebrewPrefixes: setup.prefixes?.(directory) ?? [], packageReaders: generatedReaders,
        trustRoot: async () => { trusted++; return sigstore.root; }, linux: { kind, root: join(directory, "mount/opt/Moguri"), version: running, ...(kind === "appimage" ? { appImage } : {}) } } });
    const sdk = await new MoguriSdk(service.connection).ready(); let open = true;
    const close = async () => { if (!open) return; open = false; sdk.disconnect(); await service.close(); };
    cleanup.push(close);
    const check = async (automatic = false) => {
      const { id } = await sdk.application.updates.check(automatic);
      return waitFor(() => { const value = service.application.updates.read(id!); return ["checking", "downloading"].includes(value.status) ? null : value; });
    };
    return { service, sdk, close, check, status: async () => (await sdk.application.updates.status()).update };
  };
  return { ...await start(), start, feed, directory, appImage, sigstore, cleanup, trusted: () => trusted };
}

test("an AppImage its user can write downloads, verifies and offers the new version for installation", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")]);
  assert.deepEqual([(await host.status()).enabled, (await host.status()).installable, (await host.status()).package], [true, true, "appimage"]);
  const update = await host.check(true);
  assert.equal(update.status, "ready", update.diagnostic!); assert.equal(update.release?.manifest.version, "1.1.0");
  assert.deepEqual(await readFile(update.stagedBundle!), generatedAppImage("1.1.0")); assert.equal(host.trusted(), 1);
  assert.equal((await host.status()).manual, undefined);
  const { review } = await host.sdk.application.updates.installPreview(update.id);
  assert.equal(review.package, "appimage"); assert.equal(review.destination, host.appImage);
  assert.equal(dirname(review.candidateSibling), join(dirname(host.appImage), `.Moguri-update-${update.id}`));
  await assert.rejects(host.sdk.application.updates.check(true), /exact staged/);
});

test("packages that fail any check are refused, deleted and never offered", appUpdate, async (t) => {
  const name = "Moguri-1.1.0-linux-x64", cases: { name: string; build: Parameters<typeof linuxHost>[1]; reason: RegExp }[] = [
    { name: "a wrong hash", reason: /doesn't match the release's SHA-512/, build: async (attest) => {
      const release = await generatedLinuxRelease(attest, "1.1.0"), changed = Buffer.from(release.appImage); changed[changed.length - 2]! ^= 1; release.assets.set(`${name}.AppImage`, changed); return [release]; } },
    { name: "a manifest changed together with the package", reason: /isn't signed by Moguri's release workflow/, build: async (attest) =>
      [await generatedLinuxRelease(attest, "1.1.0", { signed: [{ name: `${name}.AppImage`, bytes: Buffer.from("generated original") }] })] },
    { name: "a signature from another repository", reason: /isn't signed by Moguri's release workflow/, build: async (attest) => [await generatedLinuxRelease(attest, "1.1.0", { claims: { repositoryId: "7" } })] },
    { name: "a missing signature", reason: /no single bounded Moguri-1\.1\.0-linux-x64\.sigstore\.json/, build: async (attest) => { const release = await generatedLinuxRelease(attest, "1.1.0"); release.assets.delete(`${name}.sigstore.json`); return [release]; } },
    { name: "another processor's package", reason: /built for another processor/, build: async (attest) => [await generatedLinuxRelease(attest, "1.1.0", { appImage: generatedAppImage("1.1.0", "arm64") })] },
    { name: "an older version under a new name", reason: /contains Moguri 0\.9\.0, not 1\.1\.0/, build: async (attest) => [await generatedLinuxRelease(attest, "1.1.0", { appImage: generatedAppImage("0.9.0") })] },
    { name: "another application", reason: /not a Moguri desktop app/, build: async (attest) => [await generatedLinuxRelease(attest, "1.1.0", { appImage: generatedAppImage("1.1.0", "x64", { name: "generated" }) })] },
    { name: "a manifest for another processor", reason: /don't agree/, build: async (attest) => {
      const release = await generatedLinuxRelease(attest, "1.1.0"), other = await generatedLinuxRelease(attest, "1.1.0", { arch: "arm64" }); release.assets.set(`${name}.manifest.json`, other.assets.get("Moguri-1.1.0-linux-arm64.manifest.json")!); return [release]; } },
  ];
  for (const entry of cases) await t.test(entry.name, async (t) => {
    const host = await linuxHost(t, entry.build), update = await host.check();
    assert.equal(update.status, "failed"); assert.match(update.diagnostic!, entry.reason); assert.equal(update.stagedBundle, null);
    const staged = join(host.directory, "state", "updates", update.id);
    if (await exists(staged)) assert.deepEqual(await readdir(staged), []);
    await assert.rejects(host.sdk.application.updates.installPreview(update.id), /ready/);
  });
});

test("an older release is never offered, and a release without Linux packages yet is reported as such", appUpdate, async (t) => {
  const older = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "0.9.0"), await generatedLinuxRelease(attest, "1.1.0-beta.1")]);
  const none = await older.check(); assert.equal(none.status, "completed"); assert.match(none.diagnostic!, /No newer eligible release/); assert.equal(none.available, undefined);
  const early = await linuxHost(t, async (attest) => { const release = await generatedLinuxRelease(attest, "1.2.0"); release.assets.clear(); release.assets.set("Moguri-1.2.0-macos-arm64.dmg", Buffer.alloc(0)); return [release]; });
  const waiting = await early.check(true); assert.equal(waiting.status, "completed"); assert.match(waiting.diagnostic!, /1\.2\.0 is released, but its Linux packages for x64 aren't available yet/);
  early.feed.releases.push(await generatedLinuxRelease(early.sigstore.attest, "1.1.0"));
  assert.equal((await early.check(true)).release?.manifest.version, "1.1.0");
});

test("a .deb is downloaded and verified, then only the user installs it with the exact quoted command", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")], { kind: "deb" });
  const update = await host.check(true); assert.equal(update.status, "ready", update.diagnostic!); assert.deepEqual(await readFile(update.stagedBundle!), generatedDeb("1.1.0"));
  let status = await host.status(); assert.equal(status.installable, false); assert.equal(status.package, "deb");
  assert.deepEqual({ ...status.manual, reason: "" }, { version: "1.1.0", method: "apt", command: `sudo apt install ${update.stagedBundle}`, reason: "", releaseNotesUrl: "https://github.com/moguri-dev/moguri/releases/tag/v1.1.0" });
  await assert.rejects(host.sdk.application.updates.installPreview(update.id), { code: "update_install_manual" });
  // Waiting for the user hides nothing newer, and the same version keeps the path of a command already copied.
  const again = await host.check(true); assert.equal(again.status, "ready"); assert.equal(again.stagedBundle, update.stagedBundle);
  assert.equal(host.feed.requests.filter((url) => url.startsWith("/download/")).length, 4);
  await host.close(); const restarted = await host.start(); await restarted.close(); assert.equal(await exists(update.stagedBundle!), true);
  host.feed.releases.push(await generatedLinuxRelease(host.sigstore.attest, "1.2.0"));
  const later = await host.start(), newer = await later.check(true); assert.equal(newer.release?.manifest.version, "1.2.0");
  assert.equal((await later.status()).manual?.command, `sudo apt install ${newer.stagedBundle}`); await later.close();
  // Once apt installed it, nothing is offered any more and the downloads go.
  const updated = await host.start("1.2.0"); status = await updated.status(); assert.equal(status.manual, undefined); await updated.close();
  for (const path of [update.stagedBundle!, newer.stagedBundle!]) assert.equal(await exists(path), false);
});

test("an AppImage in a folder its user can't write is offered with the command that replaces it", { skip: appUpdate.skip || process.getuid?.() === 0 && "root can write everywhere" }, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")], { folder: "It's shared" }), folder = dirname(host.appImage);
  await chmod(folder, 0o555); host.cleanup.push(() => chmod(folder, 0o755));
  const update = await host.check(); assert.equal(update.status, "ready", update.diagnostic!);
  const status = await host.status(); assert.equal(status.installable, false); assert.equal(status.manual?.method, "replace");
  assert.equal(status.manual?.command, `sudo install -m 0755 ${update.stagedBundle} '${host.appImage.replace("'", `'\\''`)}'`); assert.match(status.manual!.reason, /isn't allowed to change/);
  await assert.rejects(host.sdk.application.updates.installPreview(update.id), { code: "update_install_manual" });
  assert.deepEqual(await readFile(host.appImage), generatedAppImage("1.0.0"));
});

test("Homebrew updates an AppImage its cask installed, and only that one", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")], { prefixes: (directory) => [join(directory, "homebrew")] });
  const caskroom = join(host.directory, "homebrew/Caskroom/moguri/1.0.0"), other = join(host.directory, "Other.AppImage"); await mkdir(caskroom, { recursive: true });
  await writeFile(other, "generated"); await symlink(other, join(caskroom, "Moguri.AppImage"));
  assert.equal((await host.check()).status, "ready"); assert.equal((await host.status()).manager, null);
  await rename(join(caskroom, "Moguri.AppImage"), join(caskroom, "Old.txt")); await symlink(host.appImage, join(caskroom, "Moguri.AppImage"));
  const before = host.feed.requests.length, update = await host.check();
  assert.equal(update.status, "completed"); assert.equal(update.available, "1.1.0"); assert.match(update.diagnostic!, /Nothing was downloaded/);
  assert.equal(host.feed.requests.slice(before).some((url) => url.startsWith("/download/")), false);
  const status = await host.status(); assert.equal(status.manager, "homebrew"); assert.equal(status.installable, false);
  assert.equal(status.manual?.method, "homebrew"); assert.equal(status.manual?.command, "brew update && brew upgrade --cask moguri");
});

test("a copy no package installed only says where the new version is", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")], { kind: "directory" }), update = await host.check();
  assert.equal(update.available, "1.1.0"); assert.equal(host.feed.requests.some((url) => url.startsWith("/download/")), false);
  const { manual } = await host.status(); assert.deepEqual([manual?.method, manual?.command, manual?.version], ["download", null, "1.1.0"]);
});

test("automatic checks skip a version that was rolled back, and a check the user asks for offers it again", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")]), update = await host.check(), global = host.service.store.view("_global");
  global.commit([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update: { ...update, status: "failed", rolledBack: true } } }]); global.close(); await host.close();
  const later = await host.start(), skipped = await later.check(true); assert.equal(skipped.status, "completed"); assert.match(skipped.diagnostic!, /didn't start last time/);
  assert.equal((await later.check()).status, "ready");
});

test("an AppImage is not replaced for a client that can't say which display the new version opens on", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")]), update = await host.check(), { review } = await host.sdk.application.updates.installPreview(update.id);
  for (const session of [undefined, { HOME: "/home/generated", PATH: "/usr/bin" }]) await assert.rejects(host.sdk.application.updates.install(update.id, review.digest, process.pid, true, session), { code: "update_install_session" });
  assert.deepEqual(await readFile(host.appImage), generatedAppImage("1.0.0")); assert.equal((await host.sdk.application.updates.status()).update.installable, true);
});

test("a running AppImage that was swapped underneath, or a download that changed, is not replaced", appUpdate, async (t) => {
  const host = await linuxHost(t, async (attest) => [await generatedLinuxRelease(attest, "1.1.0")]), update = await host.check();
  await writeFile(host.appImage, generatedAppImage("1.0.5")); await assert.rejects(host.sdk.application.updates.installPreview(update.id), /no longer the Moguri 1\.0\.0/);
  await writeFile(host.appImage, generatedAppImage("1.0.0")); await writeFile(update.stagedBundle!, generatedAppImage("1.1.0", "arm64"));
  await assert.rejects(host.sdk.application.updates.installPreview(update.id), /changed after it was verified/);
});

test("the built installer waits for the app and service to quit, swaps the AppImage, and the new version settles the update", { ...appUpdate, timeout: ciTime(60_000) }, async (t) => {
  const fixture = await setupFixture(), directory = await realpath(fixture.directory), cleanup: (() => unknown)[] = [() => fixture.close()]; await fixture.service.close();
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  await mkdir(join(directory, "linux"));
  const worker = spawn(resolve("node_modules/node/bin/node"), ["--import", "tsx", resolve("tests/fixtures/linux-update-service.ts"), join(directory, "linux")], { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, MOGURI_TEST_WINDOW: "hidden" } });
  let logs = ""; worker.stderr!.on("data", (value: Buffer) => { logs = (logs + value.toString("utf8")).slice(-8192); });
  const stopped = once(worker, "exit"); cleanup.push(async () => { worker.kill("SIGTERM"); await stopped; });
  const [message] = await Promise.race([once(worker, "message"), stopped.then(() => { throw new Error(`The generated service exited: ${logs}`); })]) as [{ connection: Connection }];
  const sdk = await new MoguriSdk(message.connection).ready(); cleanup.push(() => sdk.disconnect());
  const { id } = await sdk.application.updates.check(), ready = await settled(async () => { const { update } = await sdk.application.updates.read(id!); return ["checking", "downloading"].includes(update.status) ? null : update; });
  assert.equal(ready.status, "ready", ready.diagnostic!);
  const { review } = await sdk.application.updates.installPreview(id!);
  const desktop = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }), quit = once(desktop, "exit"); cleanup.push(async () => { desktop.kill("SIGKILL"); await quit; });
  const accepted = await sdk.application.updates.install(id!, review.digest, desktop.pid!, true); sdk.disconnect();
  await waitForUpdateInstallArm(accepted.journal, accepted.id, accepted.intentDigest, ciTime(10_000));
  assert.deepEqual(await readFile(review.destination), generatedAppImage("1.0.0"), "nothing changes while the app runs");
  desktop.kill("SIGTERM"); await quit;
  await settled(async () => { const journal = await readInstallJournal(accepted.journal); if (journal.state === "partial") throw new Error(`${journal.diagnostic} ${logs}`); return /suppressed/.test(journal.diagnostic ?? "") || null; });
  assert.deepEqual(await readFile(review.destination), generatedAppImage("1.1.0")); assert.deepEqual(await readFile(review.backup), generatedAppImage("1.0.0"));
  const next = await startService({ stateDir: join(directory, "linux/state"), provider: fixture.provider, retentionKey: Buffer.alloc(32, 0x6b),
    updates: { version: "1.1.0", arch: "x64", vault, homebrewPrefixes: [], linux: { kind: "appimage", root: join(directory, "mount/opt/Moguri"), version: "1.1.0", appImage: review.destination } } });
  try { assert.equal(next.application.updates.read(id!).status, "completed"); } finally { await next.close(); }
  for (const path of [dirname(review.backup), dirname(accepted.journal), dirname(review.stagedBundle)]) assert.equal(await exists(path), false, path);
});
