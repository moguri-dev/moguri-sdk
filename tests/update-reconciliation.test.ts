import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ApplicationUpdate, UpdateInstallJournal } from "../packages/protocol/src/index.ts";
import { ApplicationUpdates, reconcileInstallation } from "../apps/service/src/updates.ts";
import { GLOBAL_PROFILE_ID } from "../packages/protocol/src/index.ts";
import { setupFixture } from "./fixture.ts";
import { writeInstallJournal } from "../apps/service/src/update-installation.ts";
import { generatedApplication } from "./fixtures/updates.ts";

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
  return { old, update, value, write, sibling };
}

test("an installer that never replaced the app no longer blocks later checks", async () => {
  await scenario(async ({ old, value, write }) => {
    await write("partial", "Original service ownership ended before the exact shutdown/arm acknowledgement. No installation was replayed.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "failed"); assert.match(outcome.diagnostic!, /never replaced the app.*journal: partial/);
  });
});

test("a preparation that left no trusted journal is settled by the untouched running app", async () => {
  await scenario(async ({ old, value }) => {
    const outcome = await reconcileInstallation(value(deadPid, undefined), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "failed"); assert.match(outcome.diagnostic!, /journal: missing/);
  });
});

test("the exact installed bytes running from the reviewed location complete the update", async () => {
  await scenario(async ({ old, update, value, write, sibling }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: update.manifest.version });
    assert.equal(outcome.status, "completed"); assert.equal(outcome.diagnostic, "The update finished installing.");
  });
});

test("a newer app installed by other means settles an older unconfirmed update", async () => {
  await scenario(async ({ old, value, write, sibling }) => {
    await mkdir(join(sibling, "previous.app"));
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: "0.40.0" });
    assert.equal(outcome.status, "completed"); assert.match(outcome.diagnostic!, /Moguri 0\.40\.0 replaced this update/);
  });
});

test("an installed update running from another copy, such as a translocated one, asks to reopen from the reviewed location", async () => {
  await scenario(async ({ old, update, value, write }) => {
    await write("installed", "Moguri update was installed and is reopening.");
    const outcome = await reconcileInstallation(value(), { root: "/private/var/folders/generated/T/AppTranslocation/00000000-0000-0000-0000-000000000000/d/Moguri.app", version: update.manifest.version });
    assert.equal(outcome.status, "installed");
    assert.equal(outcome.diagnostic, `Moguri ${update.manifest.version} was installed in ${old.root}, but Moguri couldn't confirm it's running from there. Quit Moguri and open it from ${old.root}.`);
  });
});

test("a replacement interrupted with changed destination bytes and a retained backup stays unconfirmed", async () => {
  await scenario(async ({ old, update, value, write, sibling }) => {
    await cp(old.root, join(sibling, "previous.app"), { recursive: true, verbatimSymlinks: true });
    await rm(old.root, { recursive: true }); await cp(update.root, old.root, { recursive: true, verbatimSymlinks: true });
    await write("replacing");
    const outcome = await reconcileInstallation(value(), { root: old.root, version: old.manifest.version });
    assert.equal(outcome.status, "partial"); assert.match(outcome.diagnostic!, /unconfirmed/);
  });
});

test("a live helper or an unverifiable running location keeps the installation unconfirmed", async () => {
  await scenario(async ({ old, value, write }) => {
    await write("armed");
    assert.equal((await reconcileInstallation(value(process.pid), { root: old.root, version: old.manifest.version })).status, "partial");
    assert.equal((await reconcileInstallation(value(), { root: undefined, version: old.manifest.version })).status, "partial");
    assert.equal((await reconcileInstallation(value(), { root: old.root, version: "development" })).status, "partial");
  });
});

test("an install whose reply was lost is recorded as failed so later checks are not blocked", async () => {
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
