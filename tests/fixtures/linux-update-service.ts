import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startService } from "../../apps/service/src/server.ts";
import type { ProviderAdapter } from "../../apps/service/src/provider.ts";
import { generatedInstalledAppImage, generatedLinuxRelease, generatedReaders, generatedSigstore, serveLinuxReleases } from "./linux-updates.ts";

/** A service that runs from a generated AppImage and finds one newer generated release, in its own process so its installer can outlive it. */
const directory = await realpath(process.argv[2]!);
if (process.env.MOGURI_TEST_WINDOW !== "hidden") throw new Error("The generated Linux update service needs a hidden test window.");
const sigstore = await generatedSigstore(), feed = await serveLinuxReleases([await generatedLinuxRelease(sigstore.attest, "1.1.0")]);
feed.unref(); // Only the service keeps this process alive, and it closes itself for the installer.
const refuse = () => { throw new Error("No login or model request is allowed in generated updater tests."); };
const provider: ProviderAdapter = { state: { status: "disconnected", models: [], login: null, diagnostic: null }, onChange: () => {}, refresh: async () => {}, logout: async () => {}, cancel: async () => {}, login: refuse, prepare: refuse };
const service = await startService({ stateDir: join(directory, "state"), provider, retentionKey: Buffer.alloc(32, 0x6b),
  updates: { version: "1.0.0", arch: "x64", vault: { read: async () => null, write: async () => {}, remove: async () => {} }, fetch: feed.fetcher, homebrewPrefixes: [], packageReaders: generatedReaders,
    trustRoot: async () => sigstore.root, installerSource: resolve("dist/update-installer.mjs"), installerRuntime: process.execPath,
    linux: { kind: "appimage", root: join(directory, "mount/opt/Moguri"), version: "1.0.0", appImage: await generatedInstalledAppImage(join(directory, "Applications"), "1.0.0") } } });
await new Promise<void>((resolve, reject) => { process.send!({ type: "ready", connection: service.connection }, (error: Error | null) => { if (error) reject(error); else resolve(); }); });
process.disconnect!();
process.once("SIGTERM", () => { void service.close(); });
