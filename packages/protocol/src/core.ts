import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { DecisionError as MoguriError } from "@moguri-dev/decision/shared";

export const MAX_TEXT = 128 * 1024;
export { MoguriError };
export function parse<T extends TSchema>(schema: T, value: unknown): Static<T> {
  if (!Value.Check(schema, value)) throw new MoguriError("invalid_request", "The request does not match the protocol schema.");
  return value;
}
export const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** An absolute path on the computer running the service: `/Users/...` on macOS and Linux, `C:\\Users\\...` on Windows. Network and device paths are not. */
export const isHostPath = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
/** Whether `path` is `root` or lies inside it, for paths written the way isHostPath accepts. */
export const insideHostPath = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`) || !root.startsWith("/") && path.startsWith(`${root}\\`);
