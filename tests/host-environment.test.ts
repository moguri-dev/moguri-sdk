import assert from "node:assert/strict";
import test from "node:test";
import { Check } from "typebox/value";
import { desktopSession, hostExecutablePath, hostSessionEnvironment } from "../packages/client/src/host-environment.ts";
import { UpdateInstallRequestSchema } from "../packages/protocol/src/application-updates.ts";
import { posixPaths } from "./fixtures/windows.ts";

test("macOS executable discovery preserves the inherited path, including explicit empty segments and repeated directories", posixPaths, () => {
  const inherited = "/generated/preferred-bin::/usr/bin:/generated/preferred-bin:";
  assert.equal(hostExecutablePath(inherited, "darwin"), `${inherited}:/usr/local/bin:/opt/homebrew/bin`);
});

test("macOS discovery appends only missing standard locations and remains stable across service and program boundaries", posixPaths, () => {
  const inherited = "/generated/preferred-bin:/opt/homebrew/bin:/usr/bin";
  const selected = hostExecutablePath(inherited, "darwin");
  assert.equal(selected, `${inherited}:/usr/local/bin`);
  assert.equal(hostExecutablePath(selected, "darwin"), selected);
  assert.equal(hostExecutablePath("/usr/local/bin:/opt/homebrew/bin:/usr/bin", "darwin"), "/usr/local/bin:/opt/homebrew/bin:/usr/bin");
});

test("an absent macOS PATH gets system defaults but an explicitly empty PATH stays empty", posixPaths, () => {
  assert.equal(hostExecutablePath(undefined, "darwin"), "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin");
  assert.equal(hostExecutablePath("", "darwin"), "");
});

test("other execution platforms keep their exact PATH instead of acquiring macOS tool locations", () => {
  for (const path of [undefined, "", "/generated/preferred-bin:/usr/bin"]) assert.equal(hostExecutablePath(path, "linux"), path);
  assert.equal(hostExecutablePath("C:\\generated;C:\\Windows", "win32"), "C:\\generated;C:\\Windows");
});

test("a Linux service inherits only what it needs to reach the keyring and its state, and to know how the app was installed", () => {
  const ambient = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/generated/bus", XDG_RUNTIME_DIR: "/generated/runtime", XDG_STATE_HOME: "/generated/state",
    APPIMAGE: "/generated/Moguri.AppImage", APPDIR: "/generated/mount", HOMEBREW_PREFIX: "/generated/homebrew", ARGV0: "generated", OWD: "/generated",
    XDG_CONFIG_HOME: "/generated/config", MOGURI_GENERATED_UNFORWARDED: "generated-not-a-credential", SSH_AUTH_SOCK: "/generated/agent" };
  assert.deepEqual(hostSessionEnvironment(ambient, "linux"), { DBUS_SESSION_BUS_ADDRESS: "unix:path=/generated/bus", XDG_RUNTIME_DIR: "/generated/runtime", XDG_STATE_HOME: "/generated/state",
    APPIMAGE: "/generated/Moguri.AppImage", APPDIR: "/generated/mount", HOMEBREW_PREFIX: "/generated/homebrew" });
  assert.deepEqual(hostSessionEnvironment({ XDG_RUNTIME_DIR: "/generated/runtime", DBUS_SESSION_BUS_ADDRESS: "" }, "linux"), { XDG_RUNTIME_DIR: "/generated/runtime" });
  assert.deepEqual(hostSessionEnvironment({}, "linux"), {});
  for (const platform of ["darwin", "freebsd"] as const) assert.deepEqual(hostSessionEnvironment(ambient, platform), {});
  assert.deepEqual(hostSessionEnvironment(ambient, "win32"), { NoDefaultCurrentDirectoryInExePath: "1" });
});

test("an AppImage update carries the display and state folder of the app's session, and no other variable", () => {
  const session = { HOME: "/home/generated", PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/generated/runtime", MOGURI_STATE_DIR: "/generated/state", LANG: "en_US.UTF-8" };
  const ambient = { ...session, DISPLAY: "", APPIMAGE: "/generated/Moguri.AppImage", APPDIR: "/generated/mount", NODE_OPTIONS: "--inspect", GENERATED_API_KEY: "generated-not-a-credential", SSH_AUTH_SOCK: "/generated/agent" };
  assert.deepEqual(desktopSession(ambient, "linux"), session); assert.equal(desktopSession(ambient, "darwin"), undefined);
  const request = { action: "update-install", id: "10000000-0000-4000-8000-000000000001", expectedDigest: "a".repeat(64), desktopPid: 2, confirm: true };
  assert.ok(Check(UpdateInstallRequestSchema, { ...request, session })); assert.ok(Check(UpdateInstallRequestSchema, request));
  for (const extra of [{ NODE_OPTIONS: "--inspect" }, { HOME: "/a\0b" }, { HOME: "" }]) assert.equal(Check(UpdateInstallRequestSchema, { ...request, session: { ...session, ...extra } }), false);
});
