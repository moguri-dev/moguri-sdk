import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { installPackedSdk } from "./fixtures/packed-consumer.mjs";
import { ciTime } from "./fixtures/time-scale.ts";
import { windowsOnly } from "./fixtures/windows.ts";

// D08. The packed SDK, installed into a separate consumer, must run Local sessions on a real Windows host. Needs `npm run build`.
const optIn = process.env.MOGURI_WINDOWS_QUALIFICATION === "1" ? {} : { skip: "Set MOGURI_WINDOWS_QUALIFICATION=1 to pack, install and qualify the SDK on this Windows host." };

test("an installed SDK on real Windows runs an edit and an approved command, stops a whole command tree, keeps a terminal and resumes after a restart",
  { ...(windowsOnly.skip ? windowsOnly : optIn), timeout: ciTime(600_000) }, async (t) => {
    const temporary = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-windows-consumer-")));
    t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
    const { packageRoot } = await installPackedSdk(temporary);
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", resolve("tests/fixtures/installed-windows-runtime.mjs"), packageRoot],
      { timeout: ciTime(300_000), maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    console.log(stdout.trim());
    assert.match(stdout, /Windows Local runtime qualification passed\./);
  });
