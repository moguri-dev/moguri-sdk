import assert from "node:assert/strict";
import test from "node:test";
import { hostNoun, localEnvReadiness, qualifiedLocalHost, sandboxHostUnsupported, updatesHostUnsupported, virtualDiskHostUnsupported } from "../apps/service/src/host-platform.ts";

test("Local is ready on macOS and Linux, and any other platform says why it is not", () => {
  assert.deepEqual(localEnvReadiness("darwin"), { ready: true, reason: "Runs directly on this Mac. Shell commands are not sandboxed." });
  assert.deepEqual(localEnvReadiness("linux"), { ready: true, reason: "Runs directly on this computer. Shell commands are not sandboxed." });
  for (const platform of ["win32", "freebsd", "openbsd", "sunos", "aix", "android"] as const) {
    const readiness = localEnvReadiness(platform);
    assert.equal(readiness.ready, false); assert.equal(qualifiedLocalHost(platform), null);
    assert.match(readiness.reason, new RegExp(`qualified on macOS and Linux only, not on ${platform}`)); assert.match(readiness.reason, /nothing runs locally/);
  }
  assert.equal(hostNoun("darwin"), "this Mac"); assert.equal(hostNoun("linux"), "this computer");
});

test("features with no port report an unsupported reason off macOS and stay unchanged on macOS", () => {
  for (const reason of [sandboxHostUnsupported, virtualDiskHostUnsupported]) {
    assert.equal(reason("darwin"), null);
    assert.match(reason("linux") ?? "", /unsupported on this host: .*There is no Linux port yet\./);
    assert.match(reason("win32") ?? "", /unsupported on this host: .*win32 is not a supported host\./);
  }
  assert.match(sandboxHostUnsupported("linux") ?? "", /Sandbox chats never fall back to Local\.$/);
  assert.match(virtualDiskHostUnsupported("linux") ?? "", /hdiutil.*Nothing was created\.$/);
  for (const platform of ["darwin", "linux"] as const) assert.equal(updatesHostUnsupported(platform), null);
  assert.match(updatesHostUnsupported("win32") ?? "", /unsupported on this host: .*win32 is not a supported host\. Update Moguri the way it was installed\.$/);
});
