import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureConnection } from "../packages/client/src/node.ts";
import { ciTime } from "./fixtures/time-scale.ts";

test("a service that exits during startup reports its own last log line, not only where the log is", { timeout: ciTime(30_000) }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-startup-failure-")); t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "service.log"), "Generated line from an earlier launch.\n", { mode: 0o600 });
  await assert.rejects(ensureConnection({ stateDir: directory, servicePath: resolve("tests/fixtures/failing-startup-service.ts") }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^Moguri service exited with code 1 before becoming ready: Generated startup failure: unlock the generated keyring, then start again\. Inspect .*service\.log\./);
    assert.doesNotMatch(error.message, /earlier/);
    return true;
  });
  assert.match(await readFile(join(directory, "service.log"), "utf8"), /^Generated line from an earlier launch\.\n/);
});
