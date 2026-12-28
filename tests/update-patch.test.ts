import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PatchUnsuitable } from "../apps/service/src/update-archive.ts";
import { stageUpdatePatch, type RangeRead } from "../apps/service/src/update-patch.ts";
import { bundleTreeSha512 } from "../apps/service/src/bundle-tree.ts";
import { generatedZip } from "./fixtures/documents.ts";
import { generatedApplication } from "./fixtures/updates.ts";
import { appUpdate } from "./fixtures/windows.ts";

const identity = process.platform === "darwin" ? undefined : async () => undefined;

test("an update copies unchanged files from the installed app, fetches only changed ones by range and still must match the release digest", appUpdate, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-patch-"));
  try {
    const installed = await generatedApplication(join(directory, "installed"), "0.31.0-alpha.1"), release = await generatedApplication(join(directory, "release"), "0.31.0-alpha.2");
    const ranges: [number, number][] = [];
    const range: RangeRead = async function* (start, end) { ranges.push([start, end]); yield Buffer.from(release.archive.subarray(start, end)); };
    const seen: { fetchedBytes: number; reusedBytes: number; totalFetchBytes: number; totalBytes: number }[] = [];
    const root = await stageUpdatePatch(range, installed.root, join(directory, "staged"), release.manifest, new AbortController().signal, (done) => seen.push(done), identity);
    assert.equal(await bundleTreeSha512(root), release.manifest.bundleSha512);
    assert.match(await readFile(join(root, "Contents/Resources/app/package.json"), "utf8"), /0\.31\.0-alpha\.2/);
    assert.equal(await readlink(join(root, "Contents/Frameworks/Generated.framework/Versions/Current")), "A");
    const last = seen.at(-1)!;
    assert.ok(last.reusedBytes > 0 && last.fetchedBytes === last.totalFetchBytes && last.totalFetchBytes > 0);
    assert.ok(last.totalFetchBytes < release.archive.length / 2, "only the changed file's bytes are fetched");

    await writeFile(join(installed.root, "Contents/Resources/app/dist/desktop/main.mjs"), "export const generatedDesktop = false;\n");
    const again = await stageUpdatePatch(range, installed.root, join(directory, "staged-again"), release.manifest, new AbortController().signal, undefined, identity);
    assert.equal(await bundleTreeSha512(again), release.manifest.bundleSha512, "a locally modified file is fetched instead of copied");

    await assert.rejects(() => stageUpdatePatch(range, installed.root, join(directory, "wrong"), { ...release.manifest, bundleSha512: "a".repeat(128) }, new AbortController().signal), /bundle digest/);
    await assert.rejects(() => stageUpdatePatch(async function* () { yield Buffer.alloc(3); }, installed.root, join(directory, "short"), release.manifest, new AbortController().signal), PatchUnsuitable);
    const empty = join(directory, "empty", "Moguri.app");
    assert.equal(await bundleTreeSha512(await stageUpdatePatch(range, empty, join(directory, "all"), release.manifest, new AbortController().signal, undefined, identity)), release.manifest.bundleSha512);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an archive index larger than the first read is fetched at once instead of entry by entry", appUpdate, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-index-"));
  try {
    const installed = await generatedApplication(join(directory, "installed"), "0.31.0-alpha.1"), release = await generatedApplication(join(directory, "release"), "0.31.0-alpha.2");
    // Finder metadata is skipped when staging, so it enlarges only the index.
    const filler = Array.from({ length: 30_000 }, (_, index) => ({ name: `__MACOSX/${"generated-".repeat(15)}${index}`, text: "" }));
    const archive = generatedZip([...release.files.map((file) => ({ ...file, name: `Moguri.app/${file.name}` })), ...filler]);
    const manifest = { ...release.manifest, archive: { ...release.manifest.archive, bytes: archive.length } };
    let requests = 0;
    const range: RangeRead = async function* (start, end) { requests++; yield archive.subarray(start, end); };
    const root = await stageUpdatePatch(range, installed.root, join(directory, "staged"), manifest, new AbortController().signal, undefined, identity);
    assert.equal(await bundleTreeSha512(root), release.manifest.bundleSha512);
    assert.ok(requests <= 10, `the index and one changed file took ${requests} requests`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a large changed file reports progress while it downloads", appUpdate, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-stream-"));
  try {
    const release = await generatedApplication(join(directory, "release"), "0.31.0-alpha.2"), seen: number[] = [];
    const large = release.files.find((file) => file.name.endsWith("main.mjs"))!;
    large.text = `// ${randomBytes(512 * 1024).toString("base64")}\n`;
    await writeFile(join(release.root, large.name), large.text);
    // Skipped Finder metadata keeps the changed files under the patch's share of the archive.
    const archive = generatedZip([...release.files.map((file) => ({ ...file, name: `Moguri.app/${file.name}` })), { name: "__MACOSX/generated", bytes: randomBytes(1024 * 1024) }]);
    const manifest = { ...release.manifest, archive: { ...release.manifest.archive, bytes: archive.length }, bundleSha512: await bundleTreeSha512(release.root) };
    const range: RangeRead = async function* (start, end) { for (let at = start; at < end; at += 65_536) yield archive.subarray(at, Math.min(end, at + 65_536)); };
    await stageUpdatePatch(range, join(directory, "empty"), join(directory, "staged"), manifest, new AbortController().signal, (done) => seen.push(done.fetchedBytes / done.totalFetchBytes), identity);
    assert.ok(seen.some((share) => share > 0.3 && share < 0.7), "the middle of the large file is reported");
    assert.deepEqual(seen, [...seen].sort((a, b) => a - b)); assert.equal(seen.at(-1), 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("many small changed files are fetched in a few grouped requests", appUpdate, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-many-"));
  try {
    const release = await generatedApplication(join(directory, "release"), "0.31.0-alpha.2"), folder = "Contents/Resources/app/generated";
    await mkdir(join(release.root, folder));
    // Every tenth file is unchanged, and unchanged data that is too large to fetch along splits the rest in two.
    const small = Array.from({ length: 1000 }, (_, index) => ({ name: `${folder}/${String(index).padStart(4, "0")}.js`, bytes: randomBytes(64) }));
    const large = { name: `${folder}/0499-large.bin`, bytes: randomBytes(1024 * 1024) }, files = [...small.slice(0, 500), large, ...small.slice(500)];
    for (const file of files) await writeFile(join(release.root, file.name), file.bytes, { mode: 0o644 });
    const installed = join(directory, "installed", "Moguri.app"); await mkdir(join(installed, folder), { recursive: true });
    for (const file of [large, ...small.filter((_, index) => index % 10 === 0)]) await writeFile(join(installed, file.name), file.bytes);
    const archive = generatedZip([...release.files.map((file) => ({ ...file, name: `Moguri.app/${file.name}` })), { name: `Moguri.app/${folder}/`, text: "", mode: 0o40755 }, ...files.map((file) => ({ ...file, name: `Moguri.app/${file.name}` }))]);
    const manifest = { ...release.manifest, archive: { ...release.manifest.archive, bytes: archive.length }, bundleSha512: await bundleTreeSha512(release.root) };
    let requests = 0, bytes = 0;
    const range: RangeRead = async function* (start, end) { requests++; bytes += end - start; yield archive.subarray(start, end); };
    const root = await stageUpdatePatch(range, installed, join(directory, "staged"), manifest, new AbortController().signal, undefined, identity);
    assert.equal(await bundleTreeSha512(root), manifest.bundleSha512);
    assert.ok(requests <= 6, `900 changed files took ${requests} requests`);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
