import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { isUserPrivate } from "../../packages/client/src/private-files.ts";

/** Only this user reaches the file or folder: exactly this mode, or on Windows an access list without other accounts. */
export async function assertPrivate(path: string, mode: 0o600 | 0o700): Promise<void> {
  const metadata = await lstat(path, { bigint: true });
  if (process.platform === "win32") assert.ok(isUserPrivate(path, metadata), `${path} is open to other accounts`);
  else assert.equal(Number(metadata.mode) & 0o777, mode);
}
