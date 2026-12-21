import { AsyncEntry } from "@napi-rs/keyring";
import { MoguriError } from "../../../packages/protocol/src/index.ts";

/** One secret in the operating system's credential store: macOS Keychain, or the Secret Service (libsecret API over D-Bus) on Linux. */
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

/**
 * The secret backend every credential goes through. There is no plain-text fallback on any platform: a Linux host without a
 * reachable, unlocked Secret Service fails with an error that says how to provide one.
 */
export function keychainEntry(service: string, account: string, options: { platform?: NodeJS.Platform; open?: OpenEntry } = {}): KeychainEntry {
  const open = options.open ?? nativeEntry;
  if ((options.platform ?? process.platform) !== "linux") return open(service, account);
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
