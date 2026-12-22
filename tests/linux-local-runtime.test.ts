import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { installPackedSdk } from "./fixtures/packed-consumer.mjs";
import { ciTime } from "./fixtures/time-scale.ts";
import { linuxQualification } from "./fixtures/linux-qualification.ts";

// D08. The packed SDK, installed into a separate consumer, must run Local sessions on a real Linux host. Needs `npm run build`.
const qualification = linuxQualification("a D-Bus session that has an unlocked Secret Service keyring");
const run = promisify(execFile);
let installed: Promise<{ packageRoot: string; temporary: string }> | undefined;
const packageRoot = async () => (await (installed ??= (async () => {
  const temporary = await mkdtemp(join(tmpdir(), "moguri-generated-linux-consumer-"));
  return { temporary, packageRoot: (await installPackedSdk(temporary)).packageRoot };
})())).packageRoot;
const qualify = async (mode: "session" | "no-keyring") => {
  const { stdout } = await run(process.execPath, ["--import", "tsx", resolve("tests/fixtures/installed-linux-runtime.mjs"), await packageRoot(), mode],
    { timeout: ciTime(180_000), maxBuffer: 4 * 1024 * 1024 });
  console.log(stdout.trim());
  assert.match(stdout, new RegExp(`Linux Local runtime qualification passed: ${mode}\\.`));
};
test.after(async () => { if (installed) await rm((await installed).temporary, { recursive: true, force: true }); });

test("an installed SDK on real Linux runs an edit and an approved command, stops a whole command tree, serves a phone and resumes after a restart",
  { ...qualification, timeout: ciTime(600_000) }, () => qualify("session"));

test("without a Secret Service keyring the installed Linux service refuses to start and says how to fix it",
  { ...qualification, timeout: ciTime(600_000) }, () => qualify("no-keyring"));
