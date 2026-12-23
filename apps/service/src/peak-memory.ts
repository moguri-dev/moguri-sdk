import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { residentKiB } from "../../../packages/client/src/windows-native.ts";
import { MoguriError } from "../../../packages/protocol/src/core.ts";

/** The current physical memory of a child process in KiB, or null when it could not be read. */
export function readResidentKiB(pid: number, done: (value: number | null) => void): void {
  if (process.platform === "win32") {
    let value: number | null = null;
    try { value = residentKiB(pid); } catch (error) { console.error(`Memory of process ${pid} could not be read:`, error instanceof Error ? error.message : error); }
    done(value); return;
  }
  execFile("/bin/ps", ["-o", "rss=", "-p", String(pid)], { timeout: 1000, maxBuffer: 1024, env: {} }, (error, stdout) => { done(error ? null : Number(stdout.trim())); });
}

const STATUS = "/proc/self/status";
/** Lets a worker under Node's permission model read its own memory record on Linux, and nothing else. */
export const peakMemoryGrant = (platform: NodeJS.Platform = process.platform): string[] => platform === "linux" ? [`--allow-fs-read=${STATUS}`] : [];

/**
 * This process's own peak resident memory in KiB. On Linux `ru_maxrss` survives fork and exec, so a worker started by a large
 * service would report the service's memory; `VmHWM` starts again with each program.
 */
export function peakRssKiB(code: string, platform: NodeJS.Platform = process.platform, read = () => readFileSync(STATUS, "utf8")): number {
  if (platform !== "linux") return process.resourceUsage().maxRSS;
  let cause: unknown;
  try {
    const peak = Number(/^VmHWM:\s+(\d+) kB$/m.exec(read())?.[1]);
    if (peak > 0) return peak;
  } catch (error) { cause = error; }
  const failure = new MoguriError(code, `The worker's peak memory could not be read from ${STATUS}, so its memory limit is unproven and its result was refused.`, 409);
  failure.cause = cause;
  throw failure;
}
