import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { MAX_INSTRUCTIONS_BYTES } from "../packages/protocol/src/index.ts";
import { installedConfigHome } from "../apps/service/src/global-folder.ts";
import { mainInstructionContext } from "../apps/service/src/project-policy.ts";
import { startService } from "../apps/service/src/server.ts";
import { instructionsRepositoryFixture } from "./fixtures/instructions-repository.ts";
import { profileFixture } from "./fixtures/profiles.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { globalEvents } from "./fixture.ts";

async function settled(sdk: MoguriSdk) {
  for (const deadline = Date.now() + ciTime(20_000); Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const { instructions } = await sdk.application.instructions.status();
    if (instructions.state !== "syncing") return instructions;
  }
  throw new Error("The generated instructions check did not settle.");
}

test("the main instructions follow a Git file and the last copy keeps working offline and after a restart", { timeout: ciTime(90_000) }, async () => {
  const remote = await instructionsRepositoryFixture(), fixture = await profileFixture(undefined, undefined, false, false, true);
  let service: Awaited<ReturnType<typeof startService>> | undefined, sdk = fixture.sdk;
  const path = join(fixture.configHome, ".moguri", "AGENTS.md"), configure = async (instructionsSource: { repository: string; ref?: string; path?: string } | null) =>
    sdk.application.configure({ instructionsSource }, (await sdk.application.status()).configuration.revision);
  try {
    assert.deepEqual((await sdk.application.instructions.status()).instructions, { source: null, path, state: "off", lastSync: null, checkedAt: null, diagnostic: null, edited: false });
    await assert.rejects(() => sdk.application.instructions.sync(), /Choose an instructions repository/);
    const first = await remote.publish({ "agents/main file.md": "Generated rule one.\n", "AGENTS.md": "Generated other file.\n" });
    await mkdir(join(fixture.configHome, ".moguri"), { recursive: true }); await writeFile(path, "My own earlier rules.\n");

    await configure({ repository: remote.repository, path: "agents/main file.md" });
    let status = await settled(sdk);
    assert.equal(status.diagnostic, null); assert.equal(status.state, "current"); assert.equal(status.lastSync?.commit, first); assert.equal(status.edited, false);
    assert.equal(await readFile(path, "utf8"), "Generated rule one.\n");
    const backups = async () => (await readdir(join(fixture.configHome, ".moguri"))).filter((name) => /^AGENTS\.backup-\d{17}\.md$/.test(name));
    assert.equal((await backups()).length, 1);
    assert.equal(await readFile(join(fixture.configHome, ".moguri", (await backups())[0]!), "utf8"), "My own earlier rules.\n");

    // An unchanged repository costs one reference read and no event.
    const recorded = () => fixture.service.store.db.prepare("SELECT count(*) AS count FROM events WHERE json_extract(data,'$.event_type')='application.instructions_synced'").get()?.count;
    assert.equal(recorded(), 1); await sdk.application.instructions.sync(); assert.equal(recorded(), 1);

    const second = await remote.publish({ "agents/main file.md": "Generated rule two.\n" });
    await sdk.application.instructions.sync();
    assert.equal(await readFile(path, "utf8"), "Generated rule two.\n"); assert.equal((await backups()).length, 1);

    remote.online(false);
    await assert.rejects(() => sdk.application.instructions.sync(), /Instructions repository/);
    status = (await sdk.application.instructions.status()).instructions;
    assert.equal(status.state, "offline"); assert.equal(status.lastSync?.commit, second); assert.ok(status.diagnostic);
    assert.equal(await readFile(path, "utf8"), "Generated rule two.\n");

    sdk.disconnect(); await fixture.service.close();
    service = await startService(fixture.options); sdk = await new MoguriSdk(service.connection).ready();
    status = await settled(sdk);
    assert.equal(status.state, "offline"); assert.equal(status.lastSync?.commit, second);
    process.env.MOGURI_AGENT_CONFIG_HOME = fixture.configHome;
    assert.match(await mainInstructionContext(), /Generated rule two/);

    // The local copy can be edited while offline; the edit is kept beside the next version.
    await writeFile(path, "Edited on a plane.\n");
    assert.equal((await sdk.application.instructions.status()).instructions.edited, true);
    remote.online(true); await sdk.application.instructions.sync();
    assert.equal(await readFile(path, "utf8"), "Generated rule two.\n"); assert.equal((await backups()).length, 2);
    assert.equal(await readFile(join(fixture.configHome, ".moguri", (await backups()).sort().at(-1)!), "utf8"), "Edited on a plane.\n");

    await configure(null);
    assert.equal((await sdk.application.instructions.status()).instructions.state, "off");
    assert.equal(await readFile(path, "utf8"), "Generated rule two.\n");
    assert.equal(globalEvents(service.store).findLast((event) => event.event_type === "application.configured")?.payload.hasOwnProperty("values"), true);
  } finally { process.env.MOGURI_AGENT_CONFIG_HOME = ""; sdk.disconnect(); await service?.close(); await fixture.close(); await remote.close(); }
});

test("a branch, a missing file, oversized text and unsafe sources never replace the local copy", { timeout: ciTime(90_000) }, async () => {
  const remote = await instructionsRepositoryFixture(), fixture = await profileFixture(undefined, undefined, false, false, true), { sdk } = fixture;
  const path = join(fixture.configHome, ".moguri", "AGENTS.md");
  const follow = async (source: { repository: string; ref?: string; path?: string }) => {
    await sdk.application.configure({ instructionsSource: source }, (await sdk.application.status()).configuration.revision); return settled(sdk);
  };
  try {
    await remote.publish({ "AGENTS.md": "Generated main rules.\n" });
    await remote.publish({ "AGENTS.md": "Generated nested rules.\n" }, "team/main");
    await remote.publish({ "AGENTS.md": "Generated stable rules.\n", "big.md": "x".repeat(MAX_INSTRUCTIONS_BYTES + 1), "binary.md": Buffer.from([0xff, 0xfe, 0]) }, "stable");
    assert.equal((await follow({ repository: remote.repository, ref: "nothing" })).state, "missing");
    assert.equal((await follow({ repository: remote.repository, ref: "stable" })).state, "current");
    assert.equal(await readFile(path, "utf8"), "Generated stable rules.\n");
    for (const [source, reason] of [[{ ref: "stable", path: "absent.md" }, /not a regular file/], [{ ref: "stable", path: "big.md" }, /larger than 64 KiB/], [{ ref: "stable", path: "binary.md" }, /not UTF-8/]] as const) {
      const status = await follow({ repository: remote.repository, ...source });
      assert.equal(status.state, "offline"); assert.match(status.diagnostic!, reason);
      assert.equal(await readFile(path, "utf8"), "Generated stable rules.\n");
    }
    await follow({ repository: remote.repository, ref: "main" });
    assert.equal(await readFile(path, "utf8"), "Generated main rules.\n");
    for (const source of [{ repository: "ext::sh -c true" }, { repository: "file:///generated" }, { repository: "https://user:secret@example.invalid/x.git" }, { repository: remote.repository, ref: "--upload-pack=x" }, { repository: remote.repository, path: "../x.md" }]) {
      await assert.rejects(() => follow(source));
    }
  } finally { await fixture.close(); await remote.close(); }
});

test("an isolated state folder never uses the installed app's global files", async () => {
  assert.equal(installedConfigHome({ HOME: "/generated" }), "/generated");
  assert.equal(installedConfigHome({ HOME: "/generated", MOGURI_STATE_DIR: "/other" }), undefined);
  assert.equal(installedConfigHome({ HOME: "/generated", MOGURI_STATE_DIR: "/other", MOGURI_STATE_DIR_EXPLICIT: "0" }), "/generated");
  assert.equal(installedConfigHome({ HOME: "/generated", MOGURI_AGENT_CONFIG_HOME: "" }), undefined);
  const fixture = await profileFixture();
  try {
    await assert.rejects(() => fixture.sdk.application.configure({ instructionsSource: { repository: "https://example.invalid/x.git" } }, 0), /its own state folder/);
    assert.equal((await fixture.sdk.application.settingsFile.status()).settings.path, null);
  } finally { await fixture.close(); }
});
