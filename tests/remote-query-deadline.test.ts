import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createSshTarget } from "./fixtures/ssh-target.ts";
import { RemoteRuntime } from "../apps/service/src/remote.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";

test("a Remote query stopped by its caller deadline reports the deadline, not an unexplained SSH loss", { timeout: ciTime(30_000) }, async () => {
  const directory = resolve(".test-output", `remote-deadline-${randomUUID()}`);
  await mkdir(join(directory, "ssh"), { recursive: true, mode: 0o700 });
  const ssh = await createSshTarget(join(directory, "ssh"));
  // A generated worker that authenticates over real SSH but never answers.
  const target = { ...ssh.target, command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] };
  const remote = new RemoteRuntime(directory, () => target, resolve("apps/service/src/worker.ts"));
  const init = { action: "probe", protocol: PROTOCOL_VERSION, stateDir: target.stateDir, root: null, workerDigest: "a".repeat(64) } as const;
  try {
    await assert.rejects(() => remote.query(target, init, AbortSignal.timeout(ciTime(1500))), { code: "remote_timeout" });
    const cancel = new AbortController(), pending = remote.query(target, init, cancel.signal);
    setTimeout(() => cancel.abort(new Error("Generated explicit cancellation.")), ciTime(1500));
    await assert.rejects(() => pending, { code: "ssh_connection" });
  } finally { await remote.close(); await ssh.close(); await rm(directory, { recursive: true, force: true }); }
});
