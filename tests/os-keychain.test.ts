import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { keychainEntry, type KeychainEntry } from "../apps/service/src/os-keychain.ts";
import { McpKeychain } from "../apps/service/src/gateway.ts";
import { retentionKey } from "../apps/service/src/retention-key.ts";
import { MoguriError } from "../packages/protocol/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { linuxQualification } from "./fixtures/linux-qualification.ts";

const run = promisify(execFile);
const failing = (message: string): KeychainEntry => ({
  getPassword: async () => { throw new Error(message); }, setPassword: async () => { throw new Error(message); }, deleteCredential: async () => { throw new Error(message); },
});
const unavailable = (error: unknown) => {
  assert.ok(error instanceof MoguriError);
  assert.equal(error.code, "secret_service_unavailable"); assert.equal(error.status, 503);
  assert.match(error.message, /Secret Service keyring/); assert.match(error.message, /dbus-run-session/); assert.match(error.message, /gnome-keyring-daemon/);
  assert.match(error.message, /Nothing was stored in plain text/);
  return true;
};

test("Linux keyring failures name the Secret Service, the fix and that nothing was stored in plain text", async () => {
  const detail = "Platform failure: DBus error: set your DBUS_SESSION_BUS_ADDRESS instead";
  const thrownOnOpen = keychainEntry("dev.moguri.generated", "entry", { platform: "linux", open: () => { throw new Error(detail); } });
  for (const entry of [thrownOnOpen, keychainEntry("dev.moguri.generated", "entry", { platform: "linux", open: () => failing(detail) })]) {
    await assert.rejects(entry.getPassword(), unavailable);
    await assert.rejects(entry.setPassword("generated-value"), unavailable);
    await assert.rejects(entry.deleteCredential(), unavailable);
  }
  await assert.rejects(thrownOnOpen.getPassword(), (error: unknown) => error instanceof MoguriError && error.message.includes(detail) && error.cause instanceof Error);
});

test("a cancelled Linux keyring request stays a cancellation", async () => {
  const abort = new AbortController(), reason = new Error("Generated cancellation.");
  const entry = keychainEntry("dev.moguri.generated", "entry", { platform: "linux", open: () => ({ ...failing("unused"), getPassword: async () => { abort.abort(reason); throw reason; } }) });
  await assert.rejects(entry.getPassword(abort.signal), (error: unknown) => error === reason);
});

test("a working Linux keyring and every other platform pass values and failures through unchanged", async () => {
  const values = new Map<string, string>();
  const working = (service: string, account: string): KeychainEntry => ({
    getPassword: async () => values.get(`${service}/${account}`) ?? null,
    setPassword: async (value) => { values.set(`${service}/${account}`, value); },
    deleteCredential: async () => values.delete(`${service}/${account}`),
  });
  const entry = keychainEntry("dev.moguri.generated", "entry", { platform: "linux", open: working });
  assert.equal(await entry.getPassword(), null);
  await entry.setPassword("generated-value"); assert.equal(await entry.getPassword(), "generated-value");
  assert.equal(await entry.deleteCredential(), true); assert.equal(await entry.getPassword(), null);
  for (const platform of ["darwin", "win32", "freebsd"] as const) {
    await assert.rejects(keychainEntry("dev.moguri.generated", "entry", { platform, open: () => failing("Generated native failure.") }).getPassword(),
      (error: unknown) => !(error instanceof MoguriError) && error instanceof Error && error.message === "Generated native failure.");
    assert.throws(() => keychainEntry("dev.moguri.generated", "entry", { platform, open: () => { throw new Error("Generated open failure."); } }), /Generated open failure/);
  }
});

const SYNTHETIC = "dev.moguri.generated.linux-qualification";
const probe = fileURLToPath(new URL("./fixtures/keychain-probe.ts", import.meta.url));
const probeIn = (env: NodeJS.ProcessEnv) => run(process.execPath, ["--import", "tsx", probe, SYNTHETIC], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, timeout: ciTime(30_000) });

test("a real Secret Service keeps the data key and credentials, and no keyring fails with the actionable error", { ...linuxQualification("an unlocked Secret Service keyring on the session D-Bus"), timeout: ciTime(60_000) }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-keyring-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const vault = new McpKeychain(SYNTHETIC), value = `generated-${process.pid}-${Date.now()}`;
  t.after(() => vault.remove("credential").catch(() => {}));
  assert.equal(await vault.read("credential"), null);
  await vault.write("credential", value); assert.equal(await vault.read("credential"), value);
  // The value is in the keyring, reachable by another Secret Service client, and never on a command line or in a file of ours.
  const listed = await run("secret-tool", ["lookup", "service", SYNTHETIC, "username", "credential"], { timeout: ciTime(10_000) });
  assert.equal(listed.stdout, value);
  await vault.remove("credential"); assert.equal(await vault.read("credential"), null);

  const database = join(directory, "state.sqlite");
  const first = await retentionKey(database);
  t.after(() => keychainEntry("dev.moguri.profile.default.retention", first.id).deleteCredential().catch(() => {}));
  assert.equal(first.key.byteLength, 32);
  assert.equal((await keychainEntry("dev.moguri.profile.default.retention", first.id).getPassword()), first.key.toString("base64"));

  // No session bus at all (SSH, container): the probe must fail with the actionable error and store nothing.
  for (const env of [{}, { DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(directory, "absent-bus")}` }]) {
    const result = await probeIn({ ...env, XDG_RUNTIME_DIR: join(directory, "no-runtime") });
    const report: unknown = JSON.parse(result.stdout);
    assert.deepEqual(report, { code: "secret_service_unavailable", actionable: true, plaintext: false });
  }
});

test("a session bus with no Secret Service provider fails with the actionable error", { ...linuxQualification("dbus-daemon"), timeout: ciTime(60_000) }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-bus-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, "session.conf"), socket = join(directory, "bus");
  // A private bus with no service directories: nothing can provide org.freedesktop.secrets.
  await writeFile(config, `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=${socket}</listen><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  const bus = spawn("dbus-daemon", [`--config-file=${config}`, "--nofork", "--print-address"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => new Promise<void>((resolve) => { if (bus.exitCode !== null || bus.signalCode) resolve(); else { bus.once("exit", () => resolve()); bus.kill("SIGTERM"); } }));
  const address = await new Promise<string>((resolve, reject) => {
    bus.once("error", reject); bus.once("exit", (code) => reject(new Error(`The generated session bus exited early (${code}).`)));
    bus.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
  });
  const result = await probeIn({ DBUS_SESSION_BUS_ADDRESS: address });
  assert.deepEqual(JSON.parse(result.stdout), { code: "secret_service_unavailable", actionable: true, plaintext: false });
});
