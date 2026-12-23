import { createHash, randomBytes } from "node:crypto";
import { AsyncEntry } from "@napi-rs/keyring";
import { MoguriError } from "../../../packages/protocol/src/index.ts";

/** One secret in the operating system's credential store: macOS Keychain, the Secret Service (libsecret API over D-Bus) on Linux, or Windows Credential Manager. */
export interface KeychainEntry {
  getPassword(signal?: AbortSignal): Promise<string | null>;
  setPassword(value: string, signal?: AbortSignal): Promise<void>;
  deleteCredential(signal?: AbortSignal): Promise<boolean>;
}
type OpenEntry = (service: string, account: string) => KeychainEntry;
const nativeEntry: OpenEntry = (service, account) => new AsyncEntry(service, account, { linux: { store: "secret-service" } });

function secretServiceUnavailable(error: unknown): MoguriError {
  const detail = error instanceof Error ? error.message : "unknown failure";
  const failure = new MoguriError("secret_service_unavailable", `Moguri could not use a Secret Service keyring on this Linux host (${detail}). ` +
    "Moguri keeps credentials and its data key only in the system keyring. In a desktop session, unlock GNOME Keyring or KWallet. " +
    "On a headless machine, container or SSH login, start Moguri inside `dbus-run-session` after unlocking `gnome-keyring-daemon --unlock --components=secrets` " +
    "(docs/platform-support.md). Nothing was stored in plain text.", 503);
  failure.cause = error;
  return failure;
}

/** CRED_MAX_CREDENTIAL_BLOB_SIZE is 2560 bytes, and Credential Manager keeps text as UTF-16. */
const WINDOWS_UNITS = 1280, WINDOWS_PARTS = 256;
const PARTS = /^moguri-parts:1:([a-f0-9]{16}):([1-9]\d{0,2}):([a-f0-9]{64})$/;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
function windowsParts(value: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < value.length;) {
    let end = Math.min(value.length, start + WINDOWS_UNITS);
    // Never split a surrogate pair: half of one is not valid text.
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
    parts.push(value.slice(start, end)); start = end;
  }
  return parts;
}
/**
 * One secret in Windows Credential Manager. A longer value is split over several credentials of the same kind. The entry itself then
 * names the parts by an unused generation, with their count and digest, and is written last, so an interrupted change keeps the old value.
 */
function windowsEntry(service: string, account: string, open: OpenEntry): KeychainEntry {
  const main = open(service, account), part = (generation: string, index: number) => open(service, `${account}#${generation}.${index}`);
  const remove = async (manifest: RegExpExecArray | null, signal?: AbortSignal) => {
    for (let index = 0; manifest && index < Number(manifest[2]); index++) await part(manifest[1]!, index).deleteCredential(signal);
  };
  const manifestOf = (value: string | null) => value === null ? null : PARTS.exec(value);
  return {
    async getPassword(signal) {
      for (let attempt = 0; ; attempt++) {
        const value = await main.getPassword(signal), manifest = manifestOf(value);
        if (!manifest) return value;
        const parts: (string | null)[] = [];
        for (let index = 0; index < Number(manifest[2]); index++) parts.push(await part(manifest[1]!, index).getPassword(signal));
        if (!parts.includes(null) && sha256(parts.join("")) === manifest[3]) return parts.join("");
        // Another process may have replaced the value between these reads.
        if (attempt >= 2) throw new MoguriError("credential_incomplete", "Part of this credential is missing from Windows Credential Manager. Enter it again. Nothing was guessed.", 503);
      }
    },
    async setPassword(value, signal) {
      const previous = manifestOf(await main.getPassword(signal));
      if (value.length <= WINDOWS_UNITS && !PARTS.test(value)) await main.setPassword(value, signal);
      else {
        const parts = windowsParts(value), generation = randomBytes(8).toString("hex");
        if (parts.length > WINDOWS_PARTS) throw new MoguriError("credential_size", "This credential is too large for Windows Credential Manager. Nothing was stored.", 413);
        const manifest = `moguri-parts:1:${generation}:${parts.length}:${sha256(value)}`;
        try {
          for (const [index, text] of parts.entries()) await part(generation, index).setPassword(text, signal);
          await main.setPassword(manifest, signal);
        } catch (error) {
          if (await main.getPassword().catch(() => manifest) !== manifest) await remove(PARTS.exec(manifest)).catch((failure: unknown) => console.error("Unused credential parts could not be removed:", failure instanceof Error ? failure.message : failure));
          throw error;
        }
      }
      await remove(previous).catch((error: unknown) => console.error("Replaced credential parts could not be removed:", error instanceof Error ? error.message : error));
    },
    async deleteCredential(signal) {
      const manifest = manifestOf(await main.getPassword(signal)), deleted = await main.deleteCredential(signal);
      await remove(manifest);
      return deleted;
    },
  };
}

/**
 * The secret backend every credential goes through. There is no plain-text fallback on any platform: a Linux host without a
 * reachable, unlocked Secret Service fails with an error that says how to provide one.
 */
export function keychainEntry(service: string, account: string, options: { platform?: NodeJS.Platform; open?: OpenEntry } = {}): KeychainEntry {
  const open = options.open ?? nativeEntry;
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return windowsEntry(service, account, open);
  if (platform !== "linux") return open(service, account);
  // The native entry connects to the session bus when it is created, so creation is part of every guarded request.
  const guarded = async <T>(signal: AbortSignal | undefined, request: (entry: KeychainEntry) => Promise<T>): Promise<T> => {
    try { return await request(open(service, account)); }
    catch (error) {
      if (signal?.aborted) throw error;
      throw secretServiceUnavailable(error);
    }
  };
  return {
    getPassword: (signal) => guarded(signal, (entry) => entry.getPassword(signal)),
    setPassword: (value, signal) => guarded(signal, (entry) => entry.setPassword(value, signal)),
    deleteCredential: (signal) => guarded(signal, (entry) => entry.deleteCredential(signal)),
  };
}
