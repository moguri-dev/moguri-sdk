import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { envelope } from "../apps/service/src/controller.ts";
import { startService } from "../apps/service/src/server.ts";
import type { ClaudeAgentOptions } from "../apps/service/src/claude-agent.ts";
import { claudeModelRefusal, claudeSignInNotice, claudeSignInRefused, defaultClaudeAgentSettings, MoguriSdk, type ClaudeAgentSettings, type ClaudeAgentTransport, type Snapshot } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { readJsonLines } from "./fixtures/json-lines.ts";
import { profileFixture } from "./fixtures/profiles.ts";
import { call, command, enable, errorCode, pair } from "./fixtures/phone.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const options = { timeout: ciTime(90_000) }, OLD = "claude-agent.claude-opus-9-1";
const models = (opus: string, ...older: string[]) => [{ value: "default", resolvedModel: opus, displayName: "Default (recommended)", description: "" }, { value: "opus", resolvedModel: opus, displayName: "Opus", description: "" },
  { value: "sonnet", resolvedModel: "claude-sonnet-9", displayName: "Sonnet", description: "" }, ...older.map((value) => ({ value, resolvedModel: value, displayName: value, description: "" }))];
const before = { version: "9.0.1", models: models("claude-opus-9-1", "claude-opus-8") }, after = { version: "9.0.2", models: models("claude-opus-9-2", "claude-opus-9-1", "claude-opus-8") };
interface Logged { args?: string[]; claude?: "models" | "update"; pid?: number; safeMode?: string | null; prompt?: string; stdin?: string; subtype?: string }

/** A generated Claude Code at the native installer's own location, whose version, models and updater a test changes through one file. */
async function listFixture(state: Record<string, unknown>, settings: Partial<ClaudeAgentSettings> = {}, extra: Partial<ClaudeAgentOptions> = {}, environment: Record<string, string> = {}, native: boolean | "npm" = true) {
  const home = await mkdtemp(join(tmpdir(), "moguri-generated-claude-list-")), log = join(home, "claude.log"), stateFile = join(home, "claude-state.json"), listing = join(home, "agents.json");
  writeFileSync(listing, "[]");
  const set = (value: Record<string, unknown>) => writeFileSync(stateFile, JSON.stringify(value));
  set(state);
  const versions = join(home, ".local", "share", "claude", "versions"), bin = join(home, ".local", "bin");
  mkdirSync(versions, { recursive: true }); mkdirSync(bin, { recursive: true });
  const program = { node: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STATE: stateFile, FAKE_CLAUDE_AGENTS: listing } };
  let executable: string;
  if (!native) executable = generatedProgram(join(home, "generated-claude"), program);
  else if (native === "npm") {
    const folder = join(home, "lib", "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(folder, { recursive: true }); executable = generatedProgram(join(folder, "claude.exe"), program);
  }
  else if (process.platform === "win32") executable = generatedProgram(join(bin, "claude"), program);
  else { executable = join(bin, "claude"); symlinkSync(generatedProgram(join(versions, "9.0.1"), program), executable); }
  /** What `claude update` does from 2.1.358 on: the version is a link into `bundles`, and the launcher moves to it. */
  const bundle = (version: string) => {
    const folder = join(versions, "bundles", `${version}@generated.1`, "claude.app", "Contents", "MacOS");
    mkdirSync(folder, { recursive: true }); symlinkSync(generatedProgram(join(folder, "claude"), program), join(versions, version));
    rmSync(executable); symlinkSync(join(versions, version), executable);
  };
  const platform = { claudeAgent: { executable, environment: { PATH: process.env.PATH, HOME: home, ...environment }, latestVersion: async () => "9.0.2", ...extra } };
  const fixture = await setupFixture({ platform }), sdk = await new MoguriSdk(fixture.service.connection).ready();
  const update = async (change: Partial<ClaudeAgentSettings>) => {
    const current = sdk.settings.get()!;
    await sdk.settings.update({ ...current.values, claudeAgent: { ...defaultClaudeAgentSettings(), ...current.values.claudeAgent, ...change } }, current.revision);
  };
  await update({ enabled: true, transport: "stream-json", ...settings });
  const snapshot = () => fixture.service.controller.snapshot(), provider = () => snapshot().provider.catalogue!.providers.find((entry) => entry.id === "claude-agent")!;
  await waitFor(() => provider()?.status !== "connecting" && provider()?.installation, 15_000);
  const ids = (value: Snapshot = snapshot()) => value.provider.models.filter((model) => model.source === "claude-agent").map((model) => `${model.id.slice("claude-agent.".length)}${model.older ? " (older)" : ""}`);
  const choose = (modelId: string) => sdk.sessions.configure(fixture.sessionId, { ...fixture.session().controls, modelId });
  const settled = () => waitFor(() => { const current = fixture.session(); return !current.turnId && current.messages.length ? current : false; }, 20_000);
  const updated = () => waitFor(() => { const installation = provider().installation; return installation && !installation.update.running && installation.update.last && provider().status !== "connecting" ? installation : false; }, 20_000);
  return { ...fixture, modelProvider: fixture.provider, sdk, home, platform, set, update, snapshot, provider, ids, choose, settled, updated, bundle, listing: (value: string) => writeFileSync(listing, value), log: () => readJsonLines<Logged>(log),
    close: async () => { await fixture.close(); await removeGenerated(home); } };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("the installed Claude Code's list is offered, read again on refresh, without hooks, MCP servers, a prompt, a saved session or a process left behind", options, async () => {
  const fixture = await listFixture(before);
  try {
    assert.deepEqual(fixture.ids(), ["sonnet", "opus", "claude-opus-8 (older)"]);
    assert.equal(fixture.snapshot().provider.models.find((model) => model.id === "claude-agent.opus")?.name, "Claude Agent / Opus 9.1");
    assert.equal(fixture.provider().installation?.models, "reported");
    fixture.set({ ...before, models: after.models });
    await fixture.sdk.models.refresh();
    assert.deepEqual(fixture.ids(), ["sonnet", "opus", "claude-opus-9-1 (older)", "claude-opus-8 (older)"]);
    const log = await fixture.log(), reads = log.filter((entry) => entry.claude === "models");
    assert.ok(reads.length >= 2);
    for (const { pid, safeMode } of reads) { assert.equal(safeMode, "1"); assert.equal(alive(pid!), false, "the process ended"); }
    for (const args of log.flatMap((entry) => entry.args?.includes("--strict-mcp-config") ? [entry.args] : [])) {
      assert.ok(args.includes("--no-session-persistence")); assert.equal(args[args.indexOf("--tools") + 1], "");
      assert.ok(args.includes('{"disableAllHooks":true}')); assert.ok(!args.includes("--mcp-config") && !args.includes("-p") && !args.includes("--model"));
    }
    assert.ok(!log.some((entry) => entry.prompt !== undefined || entry.stdin === "user"), "nothing was asked of a model");
  } finally { await fixture.close(); }
});

for (const list of ["error", "exit", "hang"] as const) test(`a list that cannot be read (${list}) leaves the four aliases and says why`, options, async () => {
  const fixture = await listFixture({ ...before, list }, {}, { probeTimeoutMs: ciTime(1500) });
  try {
    assert.equal(fixture.provider().status, "connected");
    assert.deepEqual(fixture.ids(), ["sonnet", "opus", "fable", "haiku"]);
    assert.equal(fixture.provider().installation?.models, "aliases");
    assert.match(fixture.provider().installation!.modelsDiagnostic!, /only the model families are offered/);
    await assert.rejects(fixture.choose(OLD), { code: "claude_agent_model" });
    for (const { pid } of (await fixture.log()).filter((entry) => entry.claude === "models")) assert.equal(alive(pid!), false);
    await fixture.choose("claude-agent.opus"); await fixture.send("Generated alias turn.");
    assert.equal((await fixture.settled()).status, "completed");
  } finally { await fixture.close(); }
});

for (const transport of ["stream-json", "sdk"] satisfies ClaudeAgentTransport[]) test(`a pinned version is passed unchanged, survives a restart and a resumed session, and is refused once it is gone (${transport})`, options, async () => {
  const fixture = await listFixture(after, { transport });
  let again: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    await fixture.choose(OLD); await fixture.send("Generated pinned turn.");
    const first = await fixture.settled();
    assert.equal(first.status, "completed", first.lastError ?? "");
    await fixture.service.close();
    again = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.modelProvider, platform: fixture.platform, retentionKey: fixture.retentionKey, phone: { port: 0 } });
    const controller = again.controller, session = () => controller.snapshot().sessions.find((entry) => entry.id === fixture.sessionId)!;
    await waitFor(() => controller.snapshot().provider.models.some((model) => model.id === OLD), 15_000);
    assert.equal(session().controls.modelId, OLD);
    const send = async (text: string) => {
      await controller.dispatch(envelope({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: session().draft.revision, text, attachments: [] }));
      return controller.dispatch(envelope({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: session().draft.revision, delivery: "queue" }));
    };
    await send("Generated resumed turn.");
    await waitFor(() => !session().turnId && session().messages.some((message) => message.text === "Generated Claude reply: Generated resumed turn."), 20_000);
    assert.equal(session().agentSession?.resumed, true);
    const option = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const turns = async () => (await fixture.log()).flatMap((entry) => entry.args && option(entry.args, "--model") && entry.args[0] !== "-p" ? [entry.args] : []);
    assert.deepEqual((await turns()).map((args) => option(args, "--model")), ["claude-opus-9-1", "claude-opus-9-1"]);
    for (const args of await turns()) assert.deepEqual((JSON.parse(option(args, "--settings")!) as { fallbackModel?: string[] }).fallbackModel, []);
    // The version leaves the list: nothing starts, and nothing else answers.
    fixture.set({ ...after, models: models("claude-opus-9-2") });
    await controller.dispatch(envelope({ type: "provider.refresh" }));
    await assert.rejects(send("Generated refused turn."), (error: Error & { code?: string }) => error.code === "claude_agent_model" && /no longer offers claude-opus-9-1/.test(error.message));
    assert.equal(session().controls.modelId, OLD);
    assert.equal((await turns()).length, 2);
  } finally { await again?.close(); await fixture.close(); }
});

for (const transport of ["stream-json", "sdk"] satisfies ClaudeAgentTransport[]) test(`a turn ends with a clear error when Claude Code answers with another version than the pinned one (${transport})`, options, async () => {
  const fixture = await listFixture({ ...after, uses: { "claude-opus-9-1": "claude-opus-9-2" } }, { transport });
  try {
    await fixture.choose(OLD); await fixture.send("Generated pinned turn.");
    const session = await fixture.settled();
    assert.notEqual(session.status, "completed");
    assert.match(session.lastError ?? "", /used claude-opus-9-2 instead of claude-opus-9-1/);
    assert.ok(!session.messages.some((message) => message.text.startsWith("Generated Claude reply")));
  } finally { await fixture.close(); }
});

test("an older version picked for one chat never becomes the model of new chats, and a remembered pick does", options, async () => {
  const fixture = await listFixture(after);
  try {
    await fixture.choose(OLD);
    const settings = fixture.sdk.settings.get()!;
    // The saved default is gone, so a new chat falls back to a recent chat's model, but not to the older version picked there.
    await fixture.sdk.settings.update({ ...settings.values, startup: { global: { modelId: "generated-missing" }, profile: {} } }, settings.revision);
    const created = async () => { const { id } = await fixture.sdk.sessions.create(fixture.session().projectId, "Generated new chat"); return fixture.snapshot().sessions.find((entry) => entry.id === id)!.controls.modelId; };
    assert.notEqual(await created(), OLD);
    const current = fixture.sdk.settings.get()!;
    await fixture.sdk.settings.update({ ...current.values, startup: { global: { modelId: OLD }, profile: {} } }, current.revision);
    assert.equal(await created(), OLD, "the user's own default is kept");
  } finally { await fixture.close(); }
});

test("an outdated Claude Code is reported and updated, and its new models appear without a restart", options, async () => {
  const fixture = await listFixture({ ...before, update: { delayMs: 400, set: after } });
  try {
    const outdated = await waitFor(() => fixture.provider().installation?.outdated && fixture.provider().installation, 10_000);
    assert.deepEqual([outdated.version, outdated.latest, outdated.update.available, outdated.update.command], ["9.0.1", "9.0.2", true, "claude update"]);
    assert.ok(!(await fixture.log()).some((entry) => entry.claude === "update"), "nothing is updated by itself");
    await fixture.sdk.models.updateClaude();
    assert.equal(fixture.provider().installation?.update.running, true);
    await fixture.choose("claude-agent.opus");
    await assert.rejects(fixture.send("Generated turn during an update."), { code: "claude_update_running" });
    await assert.rejects(fixture.sdk.models.updateClaude(), { code: "claude_update_running" });
    const installation = await fixture.updated();
    assert.deepEqual([installation.version, installation.outdated, installation.update.last?.outcome, installation.update.last?.from, installation.update.last?.to, installation.update.last?.error], ["9.0.2", false, "updated", "9.0.1", "9.0.2", null]);
    assert.deepEqual(fixture.ids(), ["sonnet", "opus", "claude-opus-9-1 (older)", "claude-opus-8 (older)"]);
    assert.equal((await fixture.log()).filter((entry) => entry.claude === "update").length, 1);
  } finally { await fixture.close(); }
});

test("a failed update shows the updater's own error and keeps the working version in use", options, async () => {
  const fixture = await listFixture({ ...before, update: { code: 1, output: "generated: no permission to write" } });
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    await fixture.sdk.models.updateClaude();
    const failed = await fixture.updated();
    assert.deepEqual([failed.version, failed.outdated, failed.update.last?.outcome], ["9.0.1", true, "failed"]);
    assert.match(failed.update.last!.error!, /code 1.*generated: no permission to write/);
    await fixture.choose("claude-agent.opus"); await fixture.send("Generated turn after a failure.");
    assert.equal((await fixture.settled()).status, "completed");
    // A package manager that has no newer version yet ends well but changes nothing.
    fixture.set({ ...before, update: {} });
    await fixture.sdk.models.updateClaude();
    await waitFor(() => /still 9\.0\.1/.test(fixture.provider().installation?.update.last?.error ?? ""), 20_000);
  } finally { await fixture.close(); }
});

const external = (count: number) => JSON.stringify(Array.from({ length: count }, (_, index) => ({ kind: "interactive", cwd: "/generated", sessionId: `00000000-0000-4000-8000-00000000000${index}`, status: "idle", pid: 90_000 + index })));
const updates = async (fixture: Awaited<ReturnType<typeof listFixture>>) => (await fixture.log()).filter((entry) => entry.claude === "update").length;

test("sessions outside Moguri never stop a native update, and are still listed afterwards", options, async () => {
  const fixture = await listFixture({ ...before, update: { set: after } });
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    fixture.listing(external(8));
    const settings = fixture.sdk.settings.get()!;
    await fixture.sdk.settings.update({ ...settings.values, externalSessions: { ...settings.values.externalSessions!, enabled: true } }, settings.revision);
    const listed = () => fixture.snapshot().external?.sessions.length;
    await waitFor(() => listed() === 8, 10_000);
    await fixture.sdk.models.updateClaude();
    assert.equal((await fixture.updated()).version, "9.0.2");
    assert.equal(listed(), 8);
  } finally { await fixture.close(); }
});

test("a native update does not need the session list", options, async () => {
  const fixture = await listFixture({ ...before, update: { set: after } });
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    fixture.listing("!fail");
    await fixture.sdk.models.updateClaude();
    assert.equal((await fixture.updated()).version, "9.0.2");
  } finally { await fixture.close(); }
});

test("an update waits for Moguri's own Claude Agent chat and runs when it finishes", options, async () => {
  const fixture = await listFixture({ ...before, update: { set: after } });
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    await fixture.choose("claude-agent.opus"); await fixture.send("generated claude hang");
    await waitFor(() => fixture.session().turnId, 10_000);
    await fixture.sdk.models.updateClaude();
    assert.match(fixture.provider().installation!.update.waiting!.reason, /1 Claude Agent chat/);
    assert.equal(fixture.provider().installation?.update.running, false);
    assert.equal(await updates(fixture), 0);
    await fixture.sdk.sessions.stop(fixture.sessionId); await fixture.settled();
    const done = await fixture.updated();
    assert.deepEqual([done.version, done.update.last?.outcome, done.update.waiting ?? null], ["9.0.2", "updated", null]);
    assert.equal(await updates(fixture), 1);
  } finally { await fixture.close(); }
});

test("an install whose files are replaced warns about open sessions and can be updated anyway", { ...options, skip: process.platform === "win32" }, async () => {
  const fixture = await listFixture({ ...before, update: { set: after } }, {}, {}, {}, "npm");
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    fixture.listing(external(2));
    await assert.rejects(fixture.sdk.models.updateClaude(), (error: Error & { code?: string }) => error.code === "claude_update_sessions" && /2 Claude Code sessions/.test(error.message));
    fixture.listing("!fail");
    await assert.rejects(fixture.sdk.models.updateClaude(), { code: "claude_update_unlisted" });
    fixture.listing(external(2));
    // By itself Moguri never takes that risk: it waits, says why, and looks again.
    await fixture.sdk.models.setClaudeAutoUpdate(true);
    await waitFor(() => fixture.provider().installation?.update.waiting?.automatic, 10_000);
    assert.equal(await updates(fixture), 0);
    await fixture.sdk.models.updateClaude({ confirmNoSessions: true });
    assert.equal((await fixture.updated()).version, "9.0.2");
  } finally { await fixture.close(); }
});

test("an automatic update that waited for sessions runs once they are closed", { ...options, skip: process.platform === "win32" }, async () => {
  const fixture = await listFixture({ ...before, update: { set: after } }, {}, { updateRetryMs: 100 }, {}, "npm");
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    fixture.listing(external(1));
    await fixture.sdk.models.setClaudeAutoUpdate(true);
    await waitFor(() => fixture.provider().installation?.update.waiting, 10_000);
    fixture.listing("[]");
    const done = await fixture.updated();
    assert.deepEqual([done.version, done.update.last?.automatic], ["9.0.2", true]);
  } finally { await fixture.close(); }
});

test("an update made outside Moguri is noticed without a refresh, in both native layouts", { ...options, skip: process.platform === "win32" }, async () => {
  const fixture = await listFixture(before, {}, { watchMs: 100 });
  try {
    await waitFor(() => fixture.provider().status === "connected", 10_000);
    fixture.set(after); fixture.bundle("9.0.2");
    await waitFor(() => fixture.ids().includes("claude-opus-9-1 (older)") && fixture.provider().installation?.version === "9.0.2", 10_000);
    assert.deepEqual([fixture.provider().installation?.update.method, fixture.provider().installation?.outdated], ["claude-update", false]);
  } finally { await fixture.close(); }
});

test("a pinned version an outdated Claude Code does not list asks for the update", options, async () => {
  const fixture = await listFixture(before);
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    await fixture.choose("claude-agent.claude-opus-8");
    fixture.set({ ...before, models: models("claude-opus-9-1") }); await fixture.sdk.models.refresh();
    await waitFor(() => fixture.provider().installation?.outdated && fixture.provider().status === "connected", 10_000);
    await assert.rejects(fixture.send("Generated refused turn."), { code: "claude_agent_model", message: claudeModelRefusal(fixture.provider().installation!, "claude-opus-8") });
  } finally { await fixture.close(); }
});

test("automatic updates are off by default, run only when chosen, and do not repeat a failed release", options, async () => {
  assert.equal(defaultClaudeAgentSettings().autoUpdate, undefined);
  const fixture = await listFixture({ ...before, update: { code: 1, output: "generated failure" } });
  try {
    await waitFor(() => fixture.provider().installation?.outdated, 10_000);
    await fixture.sdk.models.setClaudeAutoUpdate(true);
    const failed = await fixture.updated();
    assert.deepEqual([failed.update.last?.outcome, failed.update.last?.automatic], ["failed", true]);
    await fixture.sdk.models.refresh(); await fixture.sdk.models.refresh();
    assert.equal((await fixture.log()).filter((entry) => entry.claude === "update").length, 1);
  } finally { await fixture.close(); }
});

test("an install Moguri cannot update, or whose updates are turned off, says so and runs nothing", options, async () => {
  for (const [extra, reason] of [[{ native: false, environment: {} }, /does not know how/], [{ native: true, environment: { DISABLE_UPDATES: "1" } }, /turned off/]] as const) {
    const fixture = await listFixture(before, {}, {}, extra.environment, extra.native);
    try {
      assert.equal(fixture.provider().installation?.update.available, false);
      assert.match(fixture.provider().installation!.update.reason!, reason);
      await assert.rejects(fixture.sdk.models.updateClaude(), { code: "claude_update_unavailable" });
      assert.ok(!(await fixture.log()).some((entry) => entry.claude === "update"));
    } finally { await fixture.close(); }
  }
});

test("a phone reads the list and the installed version and picks a model, but cannot update Claude Code", options, async () => {
  const fixture = await listFixture(after);
  try {
    const origin = await enable(fixture.sdk), { token } = await pair(fixture.sdk, origin);
    const snapshot = await (await call(origin, "/phone/v1/snapshot", { token })).json() as Snapshot;
    assert.deepEqual(fixture.ids(snapshot), fixture.ids());
    assert.equal(snapshot.provider.catalogue!.providers.find((entry) => entry.id === "claude-agent")?.installation?.version, "9.0.2");
    const session = fixture.session();
    const chosen = await command(origin, token, { type: "session.configure", sessionId: session.id, expectedRevision: session.revision, controls: { ...session.controls, modelId: OLD } });
    assert.equal(chosen.status, 200);
    assert.equal(fixture.session().controls.modelId, OLD);
    const refused = await command(origin, token, { type: "harness.update", harness: "claude-agent" });
    assert.deepEqual([refused.status, await errorCode(refused)], [403, "phone_scope"]);
  } finally { await fixture.close(); }
});

test("the list follows the selected account", options, async () => {
  const fixture = await listFixture(after);
  try {
    const { id } = await fixture.sdk.accounts.add("claude-agent", "Generated work");
    const account = () => fixture.snapshot().harnessAccounts!.harnesses.find((entry) => entry.harness === "claude-agent")!.accounts.find((entry) => entry.id === id)!;
    writeFileSync(join(account().signIn!.directory!, "generated-sign-in.json"), JSON.stringify({ authMethod: "claude.ai" }));
    fixture.set({ ...after, accounts: { [id!]: models("claude-opus-8") } });
    await fixture.choose(OLD);
    await fixture.sdk.accounts.select("claude-agent", id!);
    assert.deepEqual(fixture.ids(), ["sonnet", "opus"]);
    assert.equal(fixture.snapshot().provider.models.find((model) => model.id === "claude-agent.opus")?.resolvedModel, "claude-opus-8");
    await assert.rejects(fixture.send("Generated turn on another account."), { code: "claude_agent_model" });
    await fixture.sdk.accounts.select("claude-agent", "default");
    assert.ok(fixture.ids().includes("claude-opus-9-1 (older)"));
  } finally { await fixture.close(); }
});

test("profiles that share one Claude Code share its update: a turn in one delays it in the other, and both read the new list", options, async () => {
  const home = await mkdtemp(join(tmpdir(), "moguri-generated-claude-shared-")), stateFile = join(home, "claude-state.json"), versions = join(home, "share", "claude", "versions");
  mkdirSync(versions, { recursive: true }); writeFileSync(stateFile, JSON.stringify({ ...before, update: { set: after } }));
  const windows = process.platform === "win32", folder = windows ? join(home, ".local", "bin") : versions;
  mkdirSync(folder, { recursive: true });
  const executable = generatedProgram(join(folder, windows ? "claude" : "9.0.1"), { node: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_STATE: stateFile } });
  const profiles = await profileFixture(() => ({ claudeAgent: { executable, environment: { PATH: process.env.PATH, HOME: home }, latestVersion: async () => "9.0.2" } }));
  try {
    const { client } = await profiles.create("Generated other"), sdks = [profiles.sdk, client];
    const provider = (sdk: MoguriSdk) => sdk.getState().snapshot?.provider.catalogue?.providers.find((entry) => entry.id === "claude-agent");
    for (const sdk of sdks) {
      const settings = sdk.settings.get()!;
      await sdk.settings.update({ ...settings.values, claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "stream-json" } }, settings.revision);
      await waitFor(() => provider(sdk)?.status === "connected", 15_000);
    }
    const { id } = await client.sessions.create(null, "Generated busy chat", { modelId: "claude-agent.opus" });
    await client.command({ type: "draft.save", sessionId: id!, expectedRevision: 0, text: "generated claude hang", attachments: [] });
    await client.command({ type: "message.send", sessionId: id!, expectedRevision: 1, delivery: "queue" });
    await waitFor(() => client.getState().snapshot!.sessions.find((session) => session.id === id)!.turnId, 10_000);
    await profiles.sdk.models.updateClaude();
    assert.match(provider(profiles.sdk)!.installation!.update.waiting!.reason, /1 Claude Agent chat/);
    await client.sessions.stop(id!);
    await waitFor(() => !client.getState().snapshot!.sessions.find((session) => session.id === id)!.turnId, 20_000);
    for (const sdk of sdks) await waitFor(() => provider(sdk)?.installation?.version === "9.0.2" && sdk.getState().snapshot!.provider.models.some((model) => model.id === OLD && model.older), 20_000);
  } finally { await profiles.close(); await removeGenerated(home); }
});

test("a signed-out Claude Code is signed in from Moguri with its own sign-in, and the models are read again", options, async () => {
  const fixture = await listFixture({ ...before, auth: "none", login: { set: { auth: "claude.ai" } } }, {}, {}, { DISPLAY: ":generated" });
  const signIn = () => fixture.provider().installation!.signIn, ended = (outcome: string) => waitFor(() => !signIn().running && signIn().last?.outcome === outcome, 20_000);
  try {
    assert.equal(fixture.provider().status, "disconnected"); assert.deepEqual([signIn().signedOut, signIn().available, signIn().running, signIn().last], [true, true, false, null]);
    assert.match(claudeSignInNotice(fixture.provider().installation)!, /not signed in/); assert.deepEqual(fixture.ids(), []);

    fixture.set({ ...before, auth: "none", login: { code: 3, output: "generated refusal" } });
    await fixture.sdk.models.signInClaude(); await ended("failed");
    assert.match(signIn().last!.error!, /code 3/); assert.equal(signIn().signedOut, true);
    fixture.set({ ...before, auth: "none", login: {} });
    await fixture.sdk.models.signInClaude(); await waitFor(() => !signIn().running && /still says/.test(signIn().last?.error ?? ""), 20_000);

    fixture.set({ ...before, auth: "none", login: { hang: true } });
    await fixture.sdk.models.signInClaude(); assert.equal(signIn().running, true);
    await assert.rejects(fixture.sdk.models.signInClaude(), { code: "claude_sign_in_running" });
    await fixture.sdk.models.cancelClaudeSignIn(); await ended("cancelled"); assert.equal(signIn().last!.error, null);

    fixture.set({ ...before, auth: "none", login: { set: { auth: "claude.ai" } } });
    await fixture.sdk.models.signInClaude(); await ended("signed_in");
    assert.equal(fixture.provider().status, "connected"); assert.equal(signIn().signedOut, false); assert.equal(claudeSignInNotice(fixture.provider().installation), null);
    assert.deepEqual(fixture.ids(), ["sonnet", "opus", "claude-opus-8 (older)"]);
    assert.ok(!JSON.stringify(fixture.snapshot()).includes("generated-private"), "the sign-in page's address is never kept");
  } finally { await fixture.close(); }
});

test("a sign-in waits only so long, and is refused where no browser can open", options, async () => {
  const fixture = await listFixture({ ...before, auth: "none", login: { hang: true } }, {}, { signInTimeoutMs: 400 }, { DISPLAY: ":generated" });
  try {
    await fixture.sdk.models.signInClaude();
    const last = await waitFor(() => { const { signIn } = fixture.provider().installation!; return !signIn.running && signIn.last; }, 20_000);
    assert.equal(last.outcome, "failed"); assert.match(last.error!, /Nobody finished/);
    const container = process.env.MOGURI_CONTAINER; process.env.MOGURI_CONTAINER = "1";
    try { await assert.rejects(fixture.sdk.models.signInClaude(), (error: Error & { code?: string }) => error.code === "claude_sign_in_unavailable" && /container.*claude auth login/.test(error.message)); }
    finally { if (container === undefined) delete process.env.MOGURI_CONTAINER; else process.env.MOGURI_CONTAINER = container; }
  } finally { await fixture.close(); }
});

test("only Claude Code's own words about its sign-in ask for a new one", () => {
  for (const text of ["Please run /login · API Error: 401 OAuth token has expired", "Your login expired. Sign in again to continue.", "Not logged in · Please run /login", "API Error: 401 Invalid authentication credentials", "Its sign-in was refused."]) assert.equal(claudeSignInRefused(text), true, text);
  for (const text of [null, "", "You've hit your limit", "API Error: 529 Overloaded", "The login page test failed", "GitHub returned 401"]) assert.equal(claudeSignInRefused(text), false, String(text));
});
