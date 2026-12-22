import assert from "node:assert/strict";
import test from "node:test";
import { hostExecutablePath, hostSessionEnvironment } from "../packages/client/src/host-environment.ts";

test("macOS executable discovery preserves the inherited path, including explicit empty segments and repeated directories", () => {
  const inherited = "/generated/preferred-bin::/usr/bin:/generated/preferred-bin:";
  assert.equal(hostExecutablePath(inherited, "darwin"), `${inherited}:/usr/local/bin:/opt/homebrew/bin`);
});

test("macOS discovery appends only missing standard locations and remains stable across service and program boundaries", () => {
  const inherited = "/generated/preferred-bin:/opt/homebrew/bin:/usr/bin";
  const selected = hostExecutablePath(inherited, "darwin");
  assert.equal(selected, `${inherited}:/usr/local/bin`);
  assert.equal(hostExecutablePath(selected, "darwin"), selected);
  assert.equal(hostExecutablePath("/usr/local/bin:/opt/homebrew/bin:/usr/bin", "darwin"), "/usr/local/bin:/opt/homebrew/bin:/usr/bin");
});

test("an absent macOS PATH gets system defaults but an explicitly empty PATH stays empty", () => {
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
  for (const platform of ["darwin", "win32", "freebsd"] as const) assert.deepEqual(hostSessionEnvironment(ambient, platform), {});
});
