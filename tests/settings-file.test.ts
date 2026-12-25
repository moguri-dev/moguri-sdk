import assert from "node:assert/strict";
import test from "node:test";
import { lstat, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { defaultSettings, type SettingsFile, type UserSettings } from "../packages/protocol/src/index.ts";
import { startService } from "../apps/service/src/server.ts";
import { parseSettingsFile, restoredSettings } from "../apps/service/src/settings-file.ts";
import { profileFixture } from "./fixtures/profiles.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { assertPrivate } from "./fixtures/private-mode.ts";
import { allowWriting, denyWriting } from "./fixtures/access.ts";

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (const deadline = Date.now() + ciTime(10_000); !accept(value) && Date.now() < deadline; value = await read()) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(accept(value), `The expected state did not appear: ${JSON.stringify(value)?.slice(0, 1500)}`); return value;
}
const change = async (sdk: MoguriSdk, edit: (settings: UserSettings) => void) => {
  await sdk.refresh(); const current = sdk.settings.get()!, settings = structuredClone(current.values); edit(settings);
  await sdk.settings.update(settings, current.revision, true);
};

test("every setting is mirrored to the global file and a clean install restores it", { timeout: ciTime(120_000) }, async () => {
  const fixture = await profileFixture(undefined, undefined, false, false, true), path = join(fixture.configHome, ".moguri", "settings.json");
  const file = async () => JSON.parse(await readFile(path, "utf8")) as SettingsFile;
  let service: Awaited<ReturnType<typeof startService>> | undefined, sdk: MoguriSdk | undefined;
  const here = join(fixture.directory, "repository-here"), later = join(fixture.directory, "repository-later");
  try {
    await assertPrivate(path, 0o600);
    assert.equal((await file()).profiles.length, 1);
    await mkdir(here); await mkdir(later);
    const { client: beta, profile } = await fixture.create("Generated Beta");
    for (const folder of [here, later]) await fixture.sdk.command({ type: "project.add", path: folder });
    await fixture.sdk.refresh();
    const projects = fixture.sdk.getState().snapshot!.projects, project = (folder: string) => projects.find((entry) => entry.path.endsWith(basename(folder)!))!;
    for (const folder of [here, later]) {
      const { configuration } = await fixture.sdk.projects.configuration(project(folder).id);
      await fixture.sdk.projects.configure(project(folder).id, { ...configuration.values, instructions: `Generated rules for ${basename(folder)}`, repo: { ...configuration.values.repo, pushMethod: "https" },
        mcpServers: [{ id: `p-${project(folder).id.slice(0, 8)}-docs`, name: "docs", enabled: false, projectIds: [project(folder).id], transport: { type: "stdio", command: "generated-mcp", args: [] } }] }, configuration.revision);
    }
    await change(fixture.sdk, (settings) => {
      settings.instructions = "Generated guidance."; settings.systemPrompt = "Generated system prompt."; settings.retention.afterDays = 30; settings.git = { pushMethod: "gh" };
      settings.workspace = { worktreesFolder: join(homedir(), "generated-worktrees") };
      settings.permissions.commands = [{ id: "generated", command: "~/generated --flag", decision: "deny" }];
      settings.permissions.webAllowlist = [{ id: "web", scope: { kind: "project", projectId: project(here).id }, site: "example.invalid" }];
      settings.mcpServers = [{ id: "shared", name: "Shared", enabled: true, projectIds: [project(here).id], transport: { type: "http", url: "https://example.invalid/mcp", auth: "bearer" } }];
      settings.startup = { ...settings.startup, global: { ...settings.startup.global, autonomy: "Guided" } };
    });
    // A file linked from a dotfiles folder stays a link. The change above is saved first, or its late write could replace the new link.
    await eventually(file, (value) => value.profiles[0]?.settings.startup?.global.autonomy === "Guided");
    const dotfiles = join(fixture.directory, "dotfiles.json"); await rename(path, dotfiles); await symlink(dotfiles, path);
    await change(beta, (settings) => { settings.user = { name: "Generated Beta user" }; });
    await fixture.sdk.application.configure({ menuBar: false }, 0);
    await fixture.sdk.command({ type: "policy.set", allowedEnvs: ["Local", "Remote"] });

    const saved = await eventually(file, (value) => value.allowedEnvs.length === 2 && value.profiles[1]?.settings.user?.name === "Generated Beta user");
    assert.equal((await lstat(path)).isSymbolicLink(), true); assert.equal(await readFile(dotfiles, "utf8"), await readFile(path, "utf8"));
    assert.equal(saved.application.menuBar, false); assert.equal(saved.profiles[0]!.settings.instructions, "Generated guidance.");
    assert.equal(saved.profiles[0]!.settings.workspace?.worktreesFolder, "~/generated-worktrees");
    assert.equal(saved.profiles[0]!.projects.length, 2);
    assert.equal(Object.hasOwn(saved.profiles[0]!.settings, "hostedDeviceId"), false);
    // The export is the same document, and the last change is saved even when Moguri stops right after it.
    assert.equal((await fixture.sdk.application.settingsFile.export()).export.text, await readFile(path, "utf8"));
    await change(fixture.sdk, (settings) => { settings.retention.afterDays = 31; });
    for (const client of fixture.clients) client.disconnect();
    await fixture.service.close();
    assert.equal((await file()).profiles[0]!.settings.retention!.afterDays, 31);

    // A new laptop: the same home file, no state, and only one of the two repositories.
    await rm(later, { recursive: true });
    service = await startService({ ...fixture.options, stateDir: join(fixture.directory, "new-state") }); sdk = await new MoguriSdk(service.connection).ready();
    const restored = sdk.settings.get()!.values;
    assert.equal(restored.instructions, "Generated guidance."); assert.equal(restored.systemPrompt, "Generated system prompt."); assert.equal(restored.retention.afterDays, 31);
    assert.equal(restored.git?.pushMethod, "gh");
    assert.equal(restored.workspace?.worktreesFolder, join(homedir(), "generated-worktrees"));
    assert.equal(restored.permissions.commands[0]?.command, "~/generated --flag");
    assert.deepEqual(restored.permissions.webAllowlist, []);
    assert.equal(restored.startup.global.autonomy, "Guided");
    assert.equal((await sdk.application.status()).configuration.values.menuBar, false);
    const { catalog } = await sdk.profiles.list();
    assert.deepEqual(catalog.environmentPolicy.allowedEnvs, ["Local", "Remote"]);
    const second = catalog.profiles.find((entry) => entry.name === "Generated Beta")!;
    assert.notEqual(second.id, profile.id); assert.equal(second.color, profile.color);
    const gamma = await sdk.profiles.open(second.id);
    assert.equal(gamma.settings.get()!.values.user?.name, "Generated Beta user"); gamma.disconnect();

    const waiting = await eventually(async () => (await sdk!.application.settingsFile.status()).settings, (value) => value.restoration?.pendingProjects.length === 1);
    assert.equal(waiting.restoration!.origin, "clean-install"); assert.equal(waiting.restoration!.status, "completed");
    assert.deepEqual(waiting.restoration!.attention, ["Generated Beta: ", "Default: "].slice(1).map((prefix) => `${prefix}Sign in to the MCP server Shared again.`));
    await sdk.refresh();
    const adopted = sdk.getState().snapshot!.projects; assert.equal(adopted.length, 1);
    const { configuration } = await sdk.projects.configuration(adopted[0]!.id);
    assert.equal(configuration.values.instructions, "Generated rules for repository-here"); assert.equal(configuration.values.repo.pushMethod, "https");
    assert.deepEqual(configuration.values.mcpServers.map((server) => [server.id, server.projectIds]), [[`p-${adopted[0]!.id.slice(0, 8)}-docs`, [adopted[0]!.id]]]);
    assert.deepEqual(sdk.settings.get()!.values.mcpServers[0]!.projectIds, [adopted[0]!.id]);

    // The missing repository's settings stay in the file and apply once its folder is added.
    await eventually(file, (value) => value.profiles[0]!.projects.length === 2);
    await mkdir(later); const { id } = await sdk.command({ type: "project.add", path: later });
    await eventually(async () => (await sdk!.application.settingsFile.status()).settings, (value) => value.restoration?.pendingProjects.length === 0);
    assert.equal((await sdk.projects.configuration(id!)).configuration.values.instructions, "Generated rules for repository-later");

    // Restarting an existing installation never reads the file back; a manual edit is kept, not applied.
    sdk.disconnect(); await service.close();
    const edited = await file(); edited.profiles[0]!.settings.instructions = "Edited by hand."; await writeFile(path, JSON.stringify(edited));
    service = await startService({ ...fixture.options, stateDir: join(fixture.directory, "new-state") }); sdk = await new MoguriSdk(service.connection).ready();
    assert.equal(sdk.settings.get()!.values.instructions, "Generated guidance.");
    const { previousPath } = (await sdk.application.settingsFile.status()).settings;
    assert.equal((JSON.parse(await readFile(previousPath!, "utf8")) as SettingsFile).profiles[0]!.settings.instructions, "Edited by hand.");
    const { preview } = await sdk.application.settingsFile.preview(previousPath!);
    assert.deepEqual(preview.profiles, [{ name: "Default", exists: true, projects: 2 }, { name: "Generated Beta", exists: true, projects: 0 }]);
    await assert.rejects(() => sdk!.application.settingsFile.import("0".repeat(64), true, previousPath!), /changed since you reviewed/);
    await sdk.application.settingsFile.import(preview.digest, true, previousPath!); await sdk.refresh();
    assert.equal(sdk.settings.get()!.values.instructions, "Edited by hand.");
    assert.equal((await sdk.profiles.list()).catalog.profiles.length, 2);
    await eventually(file, (value) => value.profiles[0]!.settings.instructions === "Edited by hand.");
  } finally { sdk?.disconnect(); await service?.close(); await fixture.close(); }
});

test("an unusable file never blocks a clean start and is kept; a folder that can't be written is reported", { timeout: ciTime(60_000) }, async () => {
  const fixture = await profileFixture(undefined, undefined, false, false, true), folder = join(fixture.configHome, ".moguri"), path = join(folder, "settings.json");
  let service: Awaited<ReturnType<typeof startService>> | undefined, sdk: MoguriSdk | undefined;
  try {
    fixture.sdk.disconnect(); await fixture.service.close();
    const future = JSON.stringify({ format: "moguri-settings", version: 999 }); await writeFile(path, future);
    service = await startService({ ...fixture.options, stateDir: join(fixture.directory, "future-state") }); sdk = await new MoguriSdk(service.connection).ready();
    const { settings } = await sdk.application.settingsFile.status();
    assert.equal(settings.restoration, null); assert.equal(await readFile(settings.previousPath!, "utf8"), future);
    await assert.rejects(() => sdk!.application.settingsFile.preview(settings.previousPath!), /different Moguri version/);
    denyWriting(folder);
    await change(sdk, (value) => { value.instructions = "Generated unsaved guidance."; });
    if (process.getuid?.() !== 0) await eventually(async () => (await sdk!.application.settingsFile.status()).settings.diagnostic, (value) => /could not save/.test(value ?? ""));
    allowWriting(folder);
    await change(sdk, (value) => { value.instructions = "Generated saved guidance."; });
    await eventually(async () => (await sdk!.application.settingsFile.status()).settings.diagnostic, (value) => value === null);
    await eventually(() => readFile(path, "utf8"), (value) => value.includes("Generated saved guidance."));
  } finally { allowWriting(folder); sdk?.disconnect(); await service?.close(); await fixture.close(); }
});

test("a restored file can't add trust, accounts, a speech model or an unqualified sandbox", () => {
  const current = { ...defaultSettings(), hostedDeviceId: undefined, voice: { ...defaultSettings().voice, enabled: false } };
  delete current.hostedDeviceId;
  const saved = structuredClone(defaultSettings());
  saved.skillSwitches = [{ sourceId: "market", path: "a/SKILL.md", enabled: true, trust: { digest: "a".repeat(64), packageDigest: "b".repeat(64), actor: "user", commandId: "generated", at: "2026-01-01T00:00:00.000Z" } }];
  saved.hostedProviders = ["anthropic"]; saved.sandboxManagement = { ...saved.sandboxManagement!, enabled: true };
  saved.notifications.completedSound = { enabled: true, id: "generated-missing-sound" };
  saved.permissions.remembered = [{ id: "one", scope: { kind: "session", sessionId: "gone" }, env: "Local", target: { kind: "tool", tool: "write_file" } } as never];
  const attention: string[] = [], next = restoredSettings(saved, current, { sessions: [], projects: [], notificationSounds: [] }, attention);
  assert.equal(next.skillSwitches![0]!.trust, undefined); assert.equal(next.hostedProviders, undefined); assert.equal(next.voice.enabled, false);
  assert.equal(next.sandboxManagement!.enabled, false); assert.equal(next.notifications.completedSound!.id, "default"); assert.deepEqual(next.permissions.remembered, []);
  assert.equal(attention.length, 4);
});

test("one unreadable section is reported and the rest of the file still loads", () => {
  const base = { format: "moguri-settings", version: 1, application: { menuBar: true, automaticUpdates: true }, allowedEnvs: ["Local"], globalBudget: null };
  const parsed = parseSettingsFile(JSON.stringify({ ...base, profiles: [{ id: "default", name: "Default", color: null, settings: { instructions: "Generated.", retention: { afterDays: "soon" }, newer: true }, projects: [] }] }));
  assert.deepEqual(parsed.unreadable, ["Default: retention", "Default: newer"]); assert.deepEqual(parsed.file.profiles[0]!.settings, { instructions: "Generated." });
  const local = defaultSettings(); local.retention.afterDays = 12; local.subagents.enabled = true;
  const next = restoredSettings(parsed.file.profiles[0]!.settings, local, { sessions: [], projects: [], notificationSounds: [] }, [], new Set(["retention"]));
  assert.equal(next.retention.afterDays, 12); assert.equal(next.subagents.enabled, false);
  for (const broken of ["{", "{}", JSON.stringify({ ...base, allowedEnvs: [], profiles: [{ id: "default", name: "Default", settings: {} }] }), JSON.stringify({ ...base, profiles: [] })]) assert.throws(() => parseSettingsFile(broken));
});
