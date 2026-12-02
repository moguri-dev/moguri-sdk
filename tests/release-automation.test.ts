import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions, nextVersion, planRelease } from "../scripts/release-automation.mjs";
import { SDK_BUILD, aboutText, formatBuild } from "../packages/protocol/src/index.ts";

test("patch bumps leave preview, minor and major reset lower components, exact versions are validated", () => {
  assert.equal(nextVersion("0.32.0-alpha.13", "patch"), "0.32.0");
  assert.equal(nextVersion("0.32.0", "patch"), "0.32.1");
  assert.equal(nextVersion("0.32.4", "minor"), "0.33.0");
  assert.equal(nextVersion("0.32.4", "major"), "1.0.0");
  assert.equal(nextVersion("0.32.4", "v1.2.3-rc.1"), "1.2.3-rc.1");
  assert.throws(() => nextVersion("0.32.4", "1.2"), /SemVer/);
  assert.throws(() => nextVersion("0.32.4", "1.2.3+build"), /SemVer/);
});

test("versions order like SemVer, including prerelease identifiers", () => {
  assert.ok(compareVersions("0.32.0", "0.32.0-alpha.13") > 0);
  assert.ok(compareVersions("0.32.0-alpha.13", "0.32.0-alpha.2") > 0);
  assert.ok(compareVersions("0.32.0-beta.1", "0.32.0-alpha.9") > 0);
  assert.ok(compareVersions("0.33.0", "0.32.9") > 0);
  assert.equal(compareVersions("1.0.0", "v1.0.0"), 0);
});

test("a merge ships once: unchanged versions get a patch bump, changed ones are tagged as they are", () => {
  assert.deepEqual(planRelease({ version: "0.32.0", previousVersion: "0.32.0", tagged: true }), { action: "bump", version: "0.32.1" });
  assert.deepEqual(planRelease({ version: "0.33.0", previousVersion: "0.32.4", tagged: false }), { action: "tag", version: "0.33.0" });
  assert.deepEqual(planRelease({ version: "0.32.0-alpha.13", previousVersion: "0.32.0-alpha.13", tagged: true }), { action: "bump", version: "0.32.0" });
  assert.deepEqual(planRelease({ version: "0.33.0", previousVersion: "0.32.4", tagged: true }), { action: "none", version: "0.33.0" });
  assert.deepEqual(planRelease({ version: "0.32.0", previousVersion: "0.32.0", tagged: false }), { action: "tag", version: "0.32.0" });
});

test("about text names every component's exact version and full commit", () => {
  assert.equal(SDK_BUILD.name, "@moguri-dev/sdk");
  assert.equal(SDK_BUILD.version, "source", "unbuilt sources never claim a released version");
  const commit = "a".repeat(40);
  assert.equal(formatBuild({ name: "Moguri", version: "0.32.1", commit }), "0.32.1 (aaaaaaaaaaaa)");
  assert.equal(formatBuild({ name: "Moguri", version: "0.32.1", commit: null }), "0.32.1 (commit unknown)");
  assert.equal(aboutText([{ name: "Moguri desktop", version: "0.32.1", commit }, { name: "@moguri-dev/sdk", version: "0.32.0", commit: null }], 126),
    `Moguri\n  Moguri desktop   0.32.1  ${commit}\n  @moguri-dev/sdk  0.32.0  commit unknown\n  Protocol 126`);
});
