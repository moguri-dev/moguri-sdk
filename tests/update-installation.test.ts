import assert from "node:assert/strict";
import { link, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appUpdate } from "./fixtures/windows.ts";
import { readPrivateInstallerFile } from "../apps/service/src/update-installation.ts";

test("installer metadata stays readable while it is replaced, and a file with a second name is refused", appUpdate, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-journal-")), path = join(directory, "journal.json");
  try {
    await writeFile(path, "0", { mode: 0o600 });
    let writing = true;
    const writer = (async () => { for (let index = 1; index <= 1500; index++) { await writeFile(`${path}.next`, String(index), { mode: 0o600 }); await rename(`${path}.next`, path); } writing = false; })();
    const readers = Array.from({ length: 8 }, async () => { while (writing) assert.match(await readPrivateInstallerFile(path), /^\d+$/); });
    // The writer ends first in every case, so a failed read is reported and not hidden by the cleanup.
    const results = await Promise.allSettled([writer, ...readers]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assert.equal(await readPrivateInstallerFile(path), "1500");
    await link(path, join(directory, "second-name"));
    await assert.rejects(readPrivateInstallerFile(path), /changed ownership, size or type/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
