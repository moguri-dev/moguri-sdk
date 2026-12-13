import assert from "node:assert/strict";
import { mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PatchUnsuitable } from "../apps/service/src/update-archive.ts";
import { stageUpdatePatch, type RangeRead } from "../apps/service/src/update-patch.ts";
import { bundleTreeSha512 } from "../apps/service/src/bundle-tree.ts";
import { generatedApplication } from "./fixtures/updates.ts";

test("an update copies unchanged files from the installed app, fetches only changed ones by range and still must match the release digest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-patch-"));
  try {
    const installed = await generatedApplication(join(directory, "installed"), "0.31.0-alpha.1"), release = await generatedApplication(join(directory, "release"), "0.31.0-alpha.2");
    const identity = process.platform === "darwin" ? undefined : async () => undefined;
    const ranges: [number, number][] = [];
    const range: RangeRead = async (start, end) => { ranges.push([start, end]); return Buffer.from(release.archive.subarray(start, end)); };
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
    await assert.rejects(() => stageUpdatePatch(async () => Buffer.alloc(3), installed.root, join(directory, "short"), release.manifest, new AbortController().signal), PatchUnsuitable);
    const empty = join(directory, "empty", "Moguri.app");
    assert.equal(await bundleTreeSha512(await stageUpdatePatch(range, empty, join(directory, "all"), release.manifest, new AbortController().signal, undefined, identity)), release.manifest.bundleSha512);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
