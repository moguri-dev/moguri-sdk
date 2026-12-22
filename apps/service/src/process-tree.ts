import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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
