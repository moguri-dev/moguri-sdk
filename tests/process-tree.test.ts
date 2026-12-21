import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { COMMAND_MARK, markedProcesses } from "../apps/service/src/process-tree.ts";
import { runCommand } from "../apps/service/src/supervisor.ts";
import { waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const run = promisify(execFile);
const linuxOnly = { skip: process.platform !== "linux" && "Finding descendants that left their process group needs Linux /proc." };
/** PIDs of this run's generated sleepers, which are told apart by a duration no other process uses. */
const sleepers = async (seconds: number) => (await run("ps", ["-eo", "pid=,args="])).stdout.split("\n").map((line) => line.trim())
  .filter((line) => line.endsWith(`sleep ${seconds}`) && !line.includes("sh -c")).map((line) => Number(line.split(/\s+/)[0]));
const uniqueSeconds = () => 100_000 + Math.floor(Math.random() * 800_000);

test("a marked process is found only by its exact mark and never includes this process", linuxOnly, async (t) => {
  const seconds = uniqueSeconds(), mark = `generated-${seconds}`;
  const child = execFile("sleep", [String(seconds)], { env: { PATH: process.env.PATH, [COMMAND_MARK]: mark } });
  t.after(() => { child.kill("SIGKILL"); });
  await waitFor(() => markedProcesses(mark).length === 1);
  assert.deepEqual(markedProcesses(mark), [child.pid]);
  assert.deepEqual(markedProcesses(mark.slice(0, -1)), []); assert.deepEqual(markedProcesses(`${mark}0`), []);
});

test("stopping a command on Linux also stops descendants that left its process group, session and parent", { ...linuxOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "moguri-generated-tree-")); t.after(() => rm(root, { recursive: true, force: true }));
  const seconds = uniqueSeconds(), abort = new AbortController();
  t.after(async () => { for (const pid of await sleepers(seconds)) process.kill(pid, "SIGKILL"); });
  // A grandchild in the group, a child in its own session, a double-forked daemon reparented to init, and the foreground command.
  const command = `(sleep ${seconds} &) ; setsid sleep ${seconds} & (setsid sh -c 'sleep ${seconds} &' &) ; nohup setsid sleep ${seconds} >/dev/null 2>&1 & sleep ${seconds}`;
  const running = runCommand(root, command, ciTime(20_000), abort.signal, () => {}, () => {});
  const before = await waitForCount(seconds, 5);
  assert.equal(before.length, 5);
  abort.abort();
  const result = await running;
  assert.equal(result.outcome, "partial"); assert.equal(result.cleanup, "known-group-stopped");
  assert.match(result.text, /descendants? that left the group (was|were) also stopped/);
  assert.deepEqual(await sleepers(seconds), []);
});

test("a deadline stops the same whole tree as a cancellation", { ...linuxOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "moguri-generated-tree-")); t.after(() => rm(root, { recursive: true, force: true }));
  const seconds = uniqueSeconds();
  t.after(async () => { for (const pid of await sleepers(seconds)) process.kill(pid, "SIGKILL"); });
  const result = await runCommand(root, `setsid sleep ${seconds} & sleep ${seconds}`, 1500, new AbortController().signal, () => {}, () => {});
  assert.equal(result.outcome, "partial"); assert.match(result.text, /Command deadline exceeded/);
  assert.deepEqual(await sleepers(seconds), []);
});

test("a command that finishes keeps the macOS rule: its group is stopped, a process it detached on purpose is not", { ...linuxOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "moguri-generated-tree-")); t.after(() => rm(root, { recursive: true, force: true }));
  const seconds = uniqueSeconds();
  t.after(async () => { for (const pid of await sleepers(seconds)) process.kill(pid, "SIGKILL"); });
  // The short wait lets the background child reach its own session before the shell exits and its group is stopped.
  const result = await runCommand(root, `setsid sleep ${seconds} >/dev/null 2>&1 & sleep 0.5; echo generated`, ciTime(10_000), new AbortController().signal, () => {}, () => {});
  assert.equal(result.outcome, "completed");
  assert.equal((await sleepers(seconds)).length, 1);
});

async function waitForCount(seconds: number, count: number): Promise<number[]> {
  const deadline = Date.now() + ciTime(10_000);
  for (;;) {
    const found = await sleepers(seconds);
    if (found.length === count || Date.now() >= deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
