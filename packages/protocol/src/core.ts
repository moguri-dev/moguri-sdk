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
/** isHostPath as a schema pattern, and the same for a path on one line. */
export const HOST_PATH = "^(?:/|[A-Za-z]:[\\\\/])", HOST_PATH_LINE = `${HOST_PATH}[^\\u0000\\r\\n]*$`;
/** Whether `path` is the entry `name` directly inside `root`, on either kind of host. */
export const isHostChild = (path: string, root: string, name: string): boolean => path === `${root}/${name}` || !root.startsWith("/") && path === `${root}\\${name}`;
/** Whether `path` is `root` or lies inside it, for paths written the way isHostPath accepts. */
export const insideHostPath = (path: string, root: string): boolean => {
  if (path === root) return true;
  // A disk's own root, `/` or `C:\\`, already ends with its separator.
  const base = (root.startsWith("/") ? /\/$/ : /[\\/]$/).test(root) ? root.slice(0, -1) : root;
  return path.startsWith(`${base}/`) || !root.startsWith("/") && path.startsWith(`${base}\\`);
};
