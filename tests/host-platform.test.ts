import assert from "node:assert/strict";
import test from "node:test";
import { hostNoun, localEnvReadiness, qualifiedLocalHost, sandboxHostUnsupported, updatesHostUnsupported, virtualDiskHostUnsupported } from "../apps/service/src/host-platform.ts";

test("Local is ready on macOS, Linux and Windows x64 with Git Bash, and any other platform says why it is not", () => {
  assert.deepEqual(localEnvReadiness("darwin"), { ready: true, reason: "Runs directly on this Mac. Shell commands are not sandboxed." });
  assert.deepEqual(localEnvReadiness("linux"), { ready: true, reason: "Runs directly on this computer. Shell commands are not sandboxed." });
  assert.deepEqual(localEnvReadiness("win32", { arch: "x64", gitBash: () => true }), { ready: true, reason: "Runs directly on this computer. Shell commands are not sandboxed." });
  assert.match(localEnvReadiness("win32", { arch: "x64", gitBash: () => false }).reason, /Bash from Git for Windows.*Install it from https:\/\/gitforwindows\.org.*WSL are not used instead/);
  assert.match(localEnvReadiness("win32", { arch: "arm64", gitBash: () => true }).reason, /x64 only, not on arm64.*nothing runs locally/);
  for (const platform of ["freebsd", "openbsd", "sunos", "aix", "android"] as const) {
    const readiness = localEnvReadiness(platform);
    assert.equal(readiness.ready, false); assert.equal(qualifiedLocalHost(platform), null);
    assert.match(readiness.reason, new RegExp(`qualified on macOS, Linux and Windows only, not on ${platform}`)); assert.match(readiness.reason, /nothing runs locally/);
  }
  assert.equal(hostNoun("darwin"), "this Mac"); assert.equal(hostNoun("linux"), "this computer");
});

test("features with no port report an unsupported reason off macOS and stay unchanged on macOS", () => {
  for (const reason of [sandboxHostUnsupported, virtualDiskHostUnsupported]) {
    assert.equal(reason("darwin"), null);
    assert.match(reason("linux") ?? "", /unsupported on this host: .*There is no Linux port yet\./);
    assert.match(reason("win32") ?? "", /unsupported on this host: .*There is no Windows port yet\./);
    assert.match(reason("freebsd") ?? "", /unsupported on this host: .*freebsd is not a supported host\./);
  }
  assert.match(sandboxHostUnsupported("linux") ?? "", /Sandbox chats never fall back to Local\.$/);
  assert.match(virtualDiskHostUnsupported("linux") ?? "", /hdiutil.*Nothing was created\.$/);
  for (const platform of ["darwin", "linux"] as const) assert.equal(updatesHostUnsupported(platform), null);
  assert.match(updatesHostUnsupported("win32") ?? "", /unsupported on this host: .*There is no Windows port yet\. Update Moguri the way it was installed\.$/);
});
