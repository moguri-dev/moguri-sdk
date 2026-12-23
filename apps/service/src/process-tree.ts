import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChildProcess } from "node:child_process";
import { MoguriError } from "../../../packages/protocol/src/core.ts";
import { processMayExist } from "../../../packages/client/src/process-exists.ts";
import { assignToJob, closeNative, createKillOnCloseJob, jobActiveProcesses, listProcesses, openOwnedProcess, startedAt, terminateJob } from "../../../packages/client/src/windows-native.ts";

const windows = process.platform === "win32";
/**
 * Spawn options for a child whose whole tree this process owns; call ownTree right after spawning it. POSIX gives it its own process
 * group. Windows uses a Job Object instead, and `detached` there would open a console window and outlive the service.
 */
export const OWNED_SPAWN = windows ? { windowsHide: true } : { detached: true };

const jobs = new Map<number, number>();
const release = (pid: number, job: number) => { if (jobs.get(pid) === job) jobs.delete(pid); closeNative(job); };
/** Adds the children the process started before it was in the job, and theirs. Later descendants join by themselves. */
function adoptDescendants(job: number, root: number, started: bigint): void {
  const owned = new Set([root]);
  for (let grown = true; grown;) {
    grown = false;
    for (const { pid, parent } of listProcesses()) {
      if (!owned.has(parent) || owned.has(pid)) continue;
      // A process whose parent exited keeps the old parent ID, and this root may have been given that ID again. A real descendant is never
      // older. One that cannot even be read belongs to Windows itself: what a program of this user starts can always be read.
      const state = startedAt(pid);
      if (!state || state.created < started) continue;
      owned.add(pid); grown = true;
      const child = openOwnedProcess(pid);
      if (child !== null) try { assignToJob(job, child); } finally { closeNative(child); }
    }
  }
}
/**
 * Windows only; does nothing elsewhere. Puts a process this one just started, and everything it starts, in a Job Object that ends
 * them all when it is stopped or when this process exits. Must run in the same tick as the spawn, while the process ID cannot be reused.
 */
export function ownTree(pid: number | undefined): void {
  if (!windows || !pid) return;
  const earlier = jobs.get(pid);
  if (earlier !== undefined) { terminateJob(earlier); release(pid, earlier); }
  const job = createKillOnCloseJob();
  try {
    const handle = openOwnedProcess(pid);
    try { if (handle !== null) assignToJob(job, handle); } finally { if (handle !== null) closeNative(handle); }
    // Also when the process already ended: what it started may still run.
    const root = startedAt(pid);
    if (root) adoptDescendants(job, pid, root.created);
    jobs.set(pid, job);
  } catch (error) {
    terminateJob(job); closeNative(job);
    try { process.kill(pid); } catch (failure) { if (!(failure instanceof Error && "code" in failure && failure.code === "ESRCH")) console.error(`Process ${pid} could not be stopped after its ownership failed:`, failure); }
    throw new MoguriError("process_ownership", `Process ${pid} could not be placed in a Job Object, so it was stopped. ${error instanceof Error ? error.message : ""}`, 409);
  }
}
/** ownTree for a child process, releasing its job once the child exited and left nothing running. */
export function ownChild<T extends ChildProcess>(child: T): T {
  if (!windows || !child.pid) return child;
  const pid = child.pid;
  ownTree(pid);
  // A console host leaves the job a moment after its program. Anything that stays longer remains owned until this process exits.
  const settle = (delay: number) => {
    const job = jobs.get(pid);
    if (job === undefined) return;
    if (jobActiveProcesses(job) === 0) release(pid, job); else if (delay < 10_000) setTimeout(() => settle(delay * 4), delay).unref();
  };
  child.once("exit", () => settle(50));
  return child;
}

export type TreeState = "present" | "absent" | "unconfirmed";
/** Signals an owned process group, or ends an owned Job Object. Signal 0 only looks. Windows has no gentle signal, so any other one ends it. */
export function signalTree(pid: number, signal: NodeJS.Signals | 0): TreeState {
  if (windows) {
    const job = jobs.get(pid);
    // Without a job there is no proof of ownership: the ID may belong to another process by now, so it is never signalled.
    if (job === undefined) return processMayExist(pid) ? "unconfirmed" : "absent";
    if (jobActiveProcesses(job) === 0) { release(pid, job); return "absent"; }
    if (signal !== 0) terminateJob(job);
    return "present";
  }
  try { process.kill(-pid, signal); return "present"; } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return "absent";
      if (error.code === "EPERM") return "unconfirmed";
    }
    throw error;
  }
}
/** Whether anything the exited leader started is still running. A console host on Windows leaves its job a moment after the program it served. */
export async function hasSurvivors(pid: number): Promise<boolean> {
  for (let i = 0; windows && i < 15 && signalTree(pid, 0) === "present"; i++) await sleep(20);
  return signalTree(pid, 0) === "present";
}
/** Windows only: whether the process is a live child of this one, which rules out a reused process ID. */
export const isLiveChild = (pid: number): boolean => listProcesses().some((entry) => entry.pid === pid && entry.parent === process.pid);
/** Runs `start` and, on Windows, takes ownership of the processes it created directly, such as the console host of a pseudoconsole. */
export function ownStarted<T>(start: () => T): { value: T; stop(): void } {
  if (!windows) return { value: start(), stop: () => {} };
  const children = () => listProcesses().filter((entry) => entry.parent === process.pid).map((entry) => entry.pid), before = new Set(children());
  const value = start(), started = children().filter((pid) => !before.has(pid));
  for (const pid of started) ownTree(pid);
  return { value, stop: () => { for (const pid of started) signalTree(pid, "SIGKILL"); } };
}
export const groupExists = (pid: number) => signalTree(pid, 0) !== "absent";
export async function stopGroup(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 1) throw new MoguriError("process_ownership", "An owned process group must have a PID greater than one.");
  if (signalTree(pid, "SIGTERM") === "absent") return true;
  // macOS can transiently return EPERM while an owned group exits. Only ESRCH confirms cleanup.
  for (let i = 0; i < 10 && groupExists(pid); i++) await sleep(30);
  if (groupExists(pid) && signalTree(pid, "SIGKILL") === "absent") return true;
  for (let i = 0; i < 20 && groupExists(pid); i++) await sleep(30);
  return !groupExists(pid);
}

/** Marks every process a supervised command starts, so Linux can find the ones that left its process group. */
export const COMMAND_MARK = "MOGURI_COMMAND_MARK";

/**
 * Linux only. This user's live processes whose starting environment carries the mark: descendants of the marked command, wherever
 * they were reparented and whatever session or group they joined. A process that replaced its environment is not found.
 */
export function markedProcesses(mark: string, proc = "/proc"): number[] {
  if (process.platform !== "linux") return [];
  const entry = `${COMMAND_MARK}=${mark}`, found: number[] = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let environment: string;
    // A process that exited meanwhile, or one of another user, cannot be read and is not ours to stop.
    try { environment = readFileSync(join(proc, name, "environ"), "utf8"); } catch { continue; }
    if (environment.split("\0").includes(entry)) found.push(Number(name));
  }
  return found;
}

/** Stops the marked processes that outlived their group: SIGTERM first, then SIGKILL. `clean` is false while any is still running. */
export async function stopMarked(mark: string): Promise<{ stopped: number; clean: boolean }> {
  const stopped = new Set<number>();
  for (let round = 0; round < 30; round++) {
    const live = markedProcesses(mark);
    if (!live.length) return { stopped: stopped.size, clean: true };
    for (const pid of live) {
      stopped.add(pid);
      try { process.kill(pid, round < 5 ? "SIGTERM" : "SIGKILL"); }
      catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) console.error(`Detached descendant ${pid} could not be signalled:`, error instanceof Error ? error.message : error); }
    }
    await sleep(40);
  }
  return { stopped: stopped.size, clean: markedProcesses(mark).length === 0 };
}
