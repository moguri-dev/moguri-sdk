import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApplicationUpdate, UpdateInstallJournal } from "../packages/protocol/src/index.ts";
import { ApplicationUpdates, quarantineUpdate, reconcileInstallation } from "../apps/service/src/updates.ts";
import { GLOBAL_PROFILE_ID } from "../packages/protocol/src/index.ts";
import { setupFixture } from "./fixture.ts";
import { writeInstallJournal } from "../apps/service/src/update-installation.ts";
import { generatedApplication } from "./fixtures/updates.ts";
import { macOnly } from "./fixtures/mac-only.ts";
import { appUpdate } from "./fixtures/windows.ts";

const deadPid = 2 ** 22 + 17;
async function scenario(run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reconcile-")));
  try { await run(await setup(directory)); } finally { await rm(directory, { recursive: true, force: true }); }
}
async function setup(directory: string) {
  await mkdir(join(directory, "Applications"));
  const old = await generatedApplication(join(directory, "Applications"), "0.30.0-alpha.1"), update = await generatedApplication(join(directory, "release")), id = randomUUID();
  const sibling = join(directory, "Applications", `.Moguri-update-${id}`), helperDirectory = join(directory, "updates", `installer-${id}`);
  await mkdir(sibling, { mode: 0o700 }); await mkdir(helperDirectory, { recursive: true, mode: 0o700 });
  const intentDigest = "d".repeat(64), journal = join(helperDirectory, "journal.json");
  const value = (helperPid = deadPid, digest: string | undefined = intentDigest): ApplicationUpdate => ({ id, commandId: "generated-command", status: "partial", currentVersion: old.manifest.version,
    release: { repositoryId: 42, releaseId: 1, manifestAssetId: 2, archiveAssetId: 3, manifest: update.manifest }, stagedBundle: update.root, diagnostic: null,
    installation: { helperDirectory, journal, requestedProfileId: "generated", helperPid, intentDigest: digest, review: { id, version: update.manifest.version, destination: old.root, stagedBundle: update.root,
      candidateSibling: join(sibling, "Moguri.app"), backup: join(sibling, "previous.app"), oldBundleSha512: old.manifest.bundleSha512, bundleSha512: update.manifest.bundleSha512, digest: "e".repeat(64) } } });
  const write = (state: UpdateInstallJournal["state"], diagnostic: string | null = null) => writeInstallJournal(journal, { schemaVersion: 1, id, intentDigest, state, diagnostic });
  return { directory, old, update, value, write, sibling, helperDirectory };
}

test("an installer that never replaced the app no longer blocks later checks", appUpdate, async () => {
  await scenario(async ({ old, value, write }) => {
    await write("partial", "Original service ownership ended before the exact shutdown/arm acknowledgement. No installation was replayed.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "failed"); assert.match(outcome.diagnostic!, /never replaced the app.*journal: partial/);
  });
});

test("a preparation that left no trusted journal is settled by the untouched running app", appUpdate, async () => {
  await scenario(async ({ old, value }) => {
    const outcome = await reconcileInstallation(value(deadPid, undefined), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "failed"); assert.match(outcome.diagnostic!, /journal: missing/);
  });
});

test("the exact installed bytes running from the reviewed location complete the update", appUpdate, async () => {
  await scenario(async ({ old, update, value, write, sibling }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: update.manifest.version });
    assert.equal(outcome.status, "completed"); assert.equal(outcome.diagnostic, "The update finished installing.");
  });
});

test("a newer app installed by other means settles an older unconfirmed update", appUpdate, async () => {
  await scenario(async ({ old, value, write, sibling }) => {
    await mkdir(join(sibling, "previous.app"));
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: "0.40.0" });
    assert.equal(outcome.status, "completed"); assert.match(outcome.diagnostic!, /Moguri 0\.40\.0 replaced this update/);
  });
});

test("an installed update running from another copy, such as a translocated one, asks to reopen from the reviewed location", appUpdate, async () => {
  await scenario(async ({ old, update, value, write }) => {
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: "/private/var/folders/generated/T/AppTranslocation/00000000-0000-0000-0000-000000000000/d/Moguri.app", version: update.manifest.version });
    assert.equal(outcome.status, "installed");
    assert.equal(outcome.diagnostic, `Moguri ${update.manifest.version} was installed in ${old.root}, but Moguri couldn't confirm it's running from there. Quit Moguri and open it from ${old.root}.`);
  });
});

test("a replacement interrupted with changed destination bytes and a retained backup stays unconfirmed", appUpdate, async () => {
  await scenario(async ({ old, update, value, write, sibling }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("replacing");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "partial"); assert.match(outcome.diagnostic!, /unconfirmed/);
  });
});

test("a live helper or an unverifiable running location keeps the installation unconfirmed", appUpdate, async () => {
  await scenario(async ({ old, value, write }) => {
    await write("armed");
    assert.equal((await reconcileInstallation(value(process.pid), { root: old.root, version: old.manifest.version })).status, "partial");
    assert.equal((await reconcileInstallation(value(), { root: undefined, version: old.manifest.version })).status, "partial");
    assert.equal((await reconcileInstallation(value(), { root: old.root, version: "development" })).status, "partial");
  });
});

test("an install whose reply was lost is recorded as failed so later checks are not blocked", appUpdate, async () => {
  await scenario(async ({ value }) => {
    const fixture = await setupFixture(), global = fixture.service.store.view("_global");
    try {
      const installing: ApplicationUpdate = { ...value(), status: "installing" };
      global.commit([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update: installing } }]);
      const updates = new ApplicationUpdates(global, fixture.directory, undefined, () => false, () => {});
      assert.equal(updates.hasPendingInstallation(), true);
      await updates.abandonInstallation(installing.id);
      const failed = updates.read(installing.id);
      assert.equal(failed.status, "failed"); assert.match(failed.diagnostic!, /install reply was lost.*not replaced/);
      assert.equal(updates.hasPendingInstallation(), false);
      assert.equal(new ApplicationUpdates(global, fixture.directory, undefined, () => false, () => {}).hasPendingInstallation(), false);
    } finally { global.close(); await fixture.close(); }
  });
});

const exists = (path: string) => access(path).then(() => true, () => false);
async function startedUpdates(directory: string, root: string, version: string, records: ApplicationUpdate[], run: (updates: ApplicationUpdates) => Promise<void>) {
  const fixture = await setupFixture(), global = fixture.service.store.view("_global");
  try {
    for (const update of records) global.commit([{ event_type: "application.update_recorded", profile_id: GLOBAL_PROFILE_ID, payload: { update } }]);
    const updates = new ApplicationUpdates(global, directory, { version, arch: "arm64", installationRoot: root, homebrewPrefixes: [],
      vault: { read: async () => null, write: async () => {}, remove: async () => {} } }, () => false, () => {});
    await updates.initialize(); await updates["cleaning"]; await updates.close();
    await run(updates);
  } finally { global.close(); await fixture.close(); }
}

test("once the new version runs, its download, installer and previous app are removed and user data is kept", macOnly("updates replace a packaged macOS app"), async () => {
  await scenario(async ({ directory, old, update, value, write, sibling, helperDirectory }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("installed");
    const record = value(), download = join(directory, "updates", record.id), database = join(directory, "moguri.sqlite");
    const unknown = join(directory, "Applications", `.Moguri-update-${randomUUID()}`);
    await mkdir(download); await writeFile(join(download, "release.zip"), "generated"); await writeFile(database, "generated user data"); await mkdir(unknown);
    await startedUpdates(directory, old.root, update.manifest.version, [record], async (updates) => {
      assert.equal(updates.read(record.id).status, "completed");
      for (const path of [download, helperDirectory, sibling]) assert.equal(await exists(path), false, path);
      for (const path of [old.root, database, unknown]) assert.equal(await exists(path), true, path);
    });
  });
});

test("an unconfirmed installation keeps its previous app and receipts", appUpdate, async () => {
  await scenario(async ({ directory, old, update, value, write, sibling, helperDirectory }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("replacing");
    await startedUpdates(directory, old.root, old.manifest.version, [value()], async (updates) => {
      assert.equal(updates.hasPendingInstallation(), true);
      for (const path of [helperDirectory, join(sibling, "previous.app")]) assert.equal(await exists(path), true, path);
    });
  });
});

test("failed and cancelled downloads are removed, while a ready update and a substituted symlink's target are kept", macOnly("updates replace a packaged macOS app"), async () => {
  await scenario(async ({ directory, old, value }) => {
    const base = { ...value(), installation: null };
    const failed = { ...base, id: randomUUID(), status: "failed" as const }, linked = { ...base, id: randomUUID(), status: "cancelled" as const }, ready = { ...base, id: randomUUID(), status: "ready" as const };
    const path = (id: string) => join(directory, "updates", id), target = join(directory, "elsewhere");
    await mkdir(path(failed.id)); await mkdir(path(ready.id)); await mkdir(target); await writeFile(join(target, "keep"), "generated"); await symlink(target, path(linked.id));
    await startedUpdates(directory, old.root, old.manifest.version, [failed, linked, ready], async () => {
      assert.equal(await exists(path(failed.id)), false);
      assert.equal(await exists(path(ready.id)), true);
      assert.equal(await exists(join(target, "keep")), true);
    });
  });
});

test("an update stays quarantined but opens in place instead of from a translocated copy", macOnly("updates replace a packaged macOS app"), async () => {
  await scenario(async ({ update }) => {
    await quarantineUpdate(update.root, "generated");
    const flags = Number.parseInt((await promisify(execFile)("/usr/bin/xattr", ["-p", "com.apple.quarantine", update.root])).stdout.split(";")[0]!, 16);
    assert.equal(flags & 0x0081, 0x0081, "Gatekeeper still checks the update");
    assert.equal(flags & 0x0100, 0x0100, "macOS does not translocate the update");
    assert.equal(flags & 0x0040, 0, "Moguri never records a user approval");
  });
});
