import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ciTime } from "./fixtures/time-scale.ts";

const child = fileURLToPath(new URL("./fixtures/memory-secrets-child.ts", import.meta.url));
type Result = {
  keychainEntries: string[]; authorizations: (string | undefined)[]; models?: string[]; copilot?: string; login?: string;
  reopened?: boolean; "memoryReopenError"?: string; "os-keychainReopenError"?: string; started?: boolean; error?: string;
};
const run = async (mode: "memory" | "os-keychain" | "os-keychain-closed") => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", child, mode], { timeout: ciTime(60_000) });
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as Result;
};

test("an embedded runtime with memory secrets never opens the OS keychain, and its state refuses a later runtime", { timeout: ciTime(90_000) }, async () => {
  const result = await run("memory");
  assert.deepEqual(result.keychainEntries, []);
  assert.deepEqual(result.models, ["generated-memory-model"]);
  assert.ok(result.authorizations.includes("Bearer generated-memory-token"));
  assert.equal(result.copilot, "disconnected");
  assert.match(result.login ?? "", /secrets: "memory"/);
  assert.match(result.login ?? "", /OS keychain/);
  assert.notEqual(result.reopened, true);
  for (const error of [result.memoryReopenError, result["os-keychainReopenError"]]) {
    assert.match(error ?? "", /secrets: "memory"/);
    assert.match(error ?? "", /new state directory/);
    assert.match(error ?? "", /No existing state was changed/);
  }
});

for (const mode of ["os-keychain", "os-keychain-closed"] as const) {
  test(`an OS keychain that ${mode === "os-keychain" ? "refuses a read" : "cannot be opened"} fails embedded startup with the cause, the fix and the memory alternative`, { timeout: ciTime(90_000) }, async () => {
    const result = await run(mode);
    assert.notEqual(result.started, true);
    assert.deepEqual(result.keychainEntries, ["dev.moguri.profile.default.retention"]);
    assert.match(result.error ?? "", /OS keychain/);
    assert.match(result.error ?? "", process.platform === "linux" ? /Secret Service/ : /login keychain/);
    assert.match(result.error ?? "", /secrets: "memory"/);
    assert.match(result.error ?? "", /Generated platform secure storage failure/);
  });
}
