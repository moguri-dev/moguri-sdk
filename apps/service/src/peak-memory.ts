import { readFileSync } from "node:fs";
import { MoguriError } from "../../../packages/protocol/src/core.ts";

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
