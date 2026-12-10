import { format } from "node:util";

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
/** One service.log line: ISO UTC time, then the formatted message; continuation lines keep the same prefix so each line stays dated. */
export const timestampedLine = (at: Date, args: unknown[]): string => {
  const stamp = at.toISOString();
  return format(...args).split("\n").map((line) => `${stamp} ${line}`).join("\n");
};
/** Prefixes every console line of the standalone service with its time. Embedded runtimes keep the host's console untouched. */
export function installLogTimestamps(now: () => Date = () => new Date()): () => void {
  const originals = METHODS.map((method) => [method, console[method]] as const);
  for (const [method, original] of originals) console[method] = (...args: unknown[]) => original.call(console, timestampedLine(now(), args));
  return () => { for (const [method, original] of originals) console[method] = original; };
}
