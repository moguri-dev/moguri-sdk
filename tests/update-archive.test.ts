import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detachTranslocations, pinnedInstalledApplication, translocationOrigin, verifyBundleIdentity } from "../apps/service/src/bundle-tree.ts";
import { stageUpdateArchive } from "../apps/service/src/update-archive.ts";
import { generatedZip } from "./fixtures/documents.ts";
import { generatedApplication } from "./fixtures/updates.ts";
import { macOnly } from "./fixtures/mac-only.ts";
import { appUpdate } from "./fixtures/windows.ts";

test("update extraction rejects traversal, collisions, links to outside bytes and symlink parents before writing application code", async () => {
  for (const entries of [
    [{ name: "Moguri.app/../generated-escape", text: "Generated outside bytes" }],
    [{ name: "Moguri.app/Contents/entry", text: "one" }, { name: "Moguri.app/Contents/ENTRY", text: "two" }],
    [{ name: "Moguri.app/Contents/Framework", text: "../../../generated-outside", mode: 0o120777 }],
    [{ name: "Moguri.app/Contents/Link", text: "Target", mode: 0o120777 }, { name: "Moguri.app/Contents/Link/entry", text: "Generated through link" }],
  ]) {
    const directory = await mkdtemp(join(tmpdir(), "moguri-generated-update-"));
    try {
      const archive = join(directory, "generated.zip"), bytes = generatedZip(entries); await writeFile(archive, bytes);
      await assert.rejects(() => stageUpdateArchive(archive, join(directory, "stage"), {
        schemaVersion: 1, repository: "mbianchidev/moguri", version: "0.31.0-alpha.1", arch: "arm64", bundleId: "dev.moguri.app",
        archive: { name: "Moguri-0.31.0-alpha.1-macos-arm64.zip", bytes: bytes.length, sha512: createHash("sha512").update(bytes).digest("hex") }, bundleSha512: "b".repeat(128),
      }, new AbortController().signal), /path|collis|link|escape|travers/i);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test("verified bundle staging preserves actual internal framework links without running downloaded code", macOnly("updates replace a packaged macOS app"), async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-update-"));
  try {
    const generated = await generatedApplication(join(directory, "source")), archive = join(directory, "generated.zip"); await writeFile(archive, generated.archive);
    const root = await stageUpdateArchive(archive, join(directory, "staged"), generated.manifest, new AbortController().signal);
    assert.equal(await readlink(join(root, "Contents/Frameworks/Generated.framework/Versions/Current")), "A");
    assert.equal(await readFile(join(root, "Contents/Frameworks/Generated.framework/Generated"), "utf8"), "Generated framework bytes.");
    await assert.rejects(() => stageUpdateArchive(archive, join(directory, "wrong-digest"), { ...generated.manifest, archive: { ...generated.manifest.archive, sha512: "a".repeat(128) } }, new AbortController().signal), /SHA-512/i);
    const metadata = generatedZip([{ name: "__MACOSX/", mode: 0o040775 }, { name: "__MACOSX/._Moguri.app", text: "Generated AppleDouble metadata.", mode: 0o100664 },
      ...generated.files.map((file) => ({ ...file, name: `Moguri.app/${file.name}` }))]);
    const metadataPath = join(directory, "with-metadata.zip"); await writeFile(metadataPath, metadata);
    await stageUpdateArchive(metadataPath, join(directory, "metadata-stage"), { ...generated.manifest,
      archive: { ...generated.manifest.archive, bytes: metadata.length, sha512: createHash("sha512").update(metadata).digest("hex") } }, new AbortController().signal);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("bundle identity accepts the embedded and installed-SDK service layouts and pins the app's own version", macOnly("updates replace a packaged macOS app"), async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-layout-"));
  try {
    const arch = process.arch === "x64" ? "x64" : "arm64";
    for (const layout of ["dist", "sdk"] as const) {
      const generated = await generatedApplication(join(directory, layout), "0.33.0-alpha.7", arch, layout);
      await verifyBundleIdentity(generated.root, "0.33.0-alpha.7", arch);
      assert.deepEqual(await pinnedInstalledApplication(join(generated.root, "Contents/Resources/app/node_modules/node/bin/node")),
        { root: await realpath(generated.root), version: "0.33.0-alpha.7" });
    }
    const partial = await generatedApplication(join(directory, "partial"), "0.33.0-alpha.7", arch, "partial");
    await assert.rejects(() => verifyBundleIdentity(partial.root, "0.33.0-alpha.7", arch), /missing an actual required runtime file/);
    await assert.rejects(() => verifyBundleIdentity(partial.root, "0.32.0-alpha.1", arch), /exact reviewed Moguri version/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a translocated app resolves to its original location from the nullfs mount table", appUpdate, async () => {
  const mount = "/private/var/folders/ab/generated/T/AppTranslocation/A23EB23D-C0AB-4A2E-80CB-FDE8F813D91D", running = `${mount}/d/Moguri.app`;
  const table = (origin: string) => async () => `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n${origin} on ${mount} (nullfs, local, nodev, nosuid, read-only, nobrowse, mounted by generated)\n`;
  assert.equal(await translocationOrigin("/Applications/Moguri.app", table("/Applications/Moguri.app")), undefined);
  assert.equal(await translocationOrigin(running, table("/Applications/Other.app")), null);
  assert.equal(await translocationOrigin(running, async () => ""), null);
  assert.equal(await translocationOrigin(running, async () => { throw new Error("generated mount failure"); }), null);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-translocation-")));
  try {
    await mkdir(join(directory, "My Apps"));
    const origin = join(directory, "My Apps", "Moguri.app"); await mkdir(origin);
    assert.equal(await translocationOrigin(running, table(origin)), origin);
    assert.equal(await translocationOrigin(running, table(join(directory, "Missing", "Moguri.app"))), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("only the translocated views of the replaced app are detached, and one that stays is reported", async () => {
  const mount = (id: string) => `/private/var/folders/ab/generated/T/AppTranslocation/${id}-C0AB-4A2E-80CB-FDE8F813D91D`;
  const line = (origin: string, at: string) => `${origin} on ${at} (nullfs, local, nodev, nosuid, read-only, nobrowse, mounted by generated)\n`;
  const root = "/Applications/Moguri.app", first = mount("A23EB23D"), second = mount("B23EB23D");
  const table = async () => line(root, first) + line("/Applications/Other.app", mount("C23EB23D")) + line("/Users/generated/Applications/Moguri.app", mount("D23EB23D")) +
    line(root, "/Volumes/Generated") + line(root, second);
  const attempted: string[] = [];
  assert.deepEqual(await detachTranslocations(root, table, async (path) => { attempted.push(path); if (path === second) throw new Error("generated busy mount"); }), [second]);
  assert.deepEqual(attempted, [first, second]);
  assert.deepEqual(await detachTranslocations(root, async () => { throw new Error("generated mount failure"); }, async () => { throw new Error("must not run"); }), []);
});

test("the pinned app is the original location of a translocated bundle, and stays translocated when that original doesn't verify", macOnly("updates replace a packaged macOS app"), async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-pinned-translocation-")));
  try {
    const arch = process.arch === "x64" ? "x64" : "arm64", mount = join(directory, "AppTranslocation", "A23EB23D-C0AB-4A2E-80CB-FDE8F813D91D");
    await mkdir(join(mount, "d"), { recursive: true }); await mkdir(join(directory, "Applications"));
    const running = await generatedApplication(join(mount, "d"), "0.33.1", arch), origin = await generatedApplication(join(directory, "Applications"), "0.33.1", arch);
    const node = join(running.root, "Contents/Resources/app/node_modules/node/bin/node"), table = async () => `${origin.root} on ${mount} (nullfs, local, read-only)\n`;
    assert.deepEqual(await pinnedInstalledApplication(node, table), { root: origin.root, version: "0.33.1" });
    await writeFile(join(origin.root, "Contents/Resources/app/package.json"), JSON.stringify({ name: "moguri", version: "0.32.6", main: "dist/desktop/main.mjs" }));
    assert.deepEqual(await pinnedInstalledApplication(node, table), { root: running.root, version: "0.33.1" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
