import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { waitFor } from "./fixture.ts";
import { createSshTarget } from "./fixtures/ssh-target.ts";
import { RemoteRuntime } from "../apps/service/src/remote.ts";
import { PROTOCOL_VERSION } from "../packages/protocol/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { remoteHost } from "./fixtures/windows.ts";

test("a Remote query stopped by its caller deadline reports the deadline, not an unexplained SSH loss", { ...remoteHost, timeout: ciTime(30_000) }, async () => {
  const directory = resolve(".test-output", `remote-deadline-${randomUUID()}`), workers = join(directory, "workers");
  for (const path of [join(directory, "ssh"), workers]) await mkdir(path, { recursive: true, mode: 0o700 });
  const ssh = await createSshTarget(join(directory, "ssh"));
  // A generated worker that authenticates over real SSH, records its PID and never answers.
  const worker = `require("node:fs").writeFileSync(require("node:path").join(process.argv[1], String(process.pid)), ""); process.stdin.resume();`;
  const target = { ...ssh.target, command: [process.execPath, "-e", worker, workers] };
  const remote = new RemoteRuntime(directory, () => target, resolve("apps/service/src/worker.ts"));
  const init = { action: "probe", protocol: PROTOCOL_VERSION, stateDir: target.stateDir, root: null, workerDigest: "a".repeat(64) } as const;
  try {
    await assert.rejects(() => remote.query(target, init, AbortSignal.timeout(ciTime(1500))), { code: "remote_timeout" });
    const cancel = new AbortController(), pending = remote.query(target, init, cancel.signal);
    setTimeout(() => cancel.abort(new Error("Generated explicit cancellation.")), ciTime(1500));
    await assert.rejects(() => pending, { code: "ssh_connection" });
    await waitFor(() => readdirSync(workers).length > 0);
    await waitFor(() => readdirSync(workers).every((pid) => {
      try { process.kill(Number(pid), 0); return false; } catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH"; }
    }), 8000);
  } finally { await remote.close(); await ssh.close(); await rm(directory, { recursive: true, force: true }); }
});
