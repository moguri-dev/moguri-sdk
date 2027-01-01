import assert from "node:assert/strict";
import test from "node:test";
import {
  claudeAgentAlias, claudeAgentModelName, claudeAgentModels, claudeAgentPinnedModel, claudeAgentUltracode, claudeFixedVersion, claudeModelFamilies, claudeModelRefusal, claudeUpdateNotice, latestModelsFirst, parseClaudeModels,
  parseClaudeModelVersion, phoneScopeViolation, sameClaudeModel, splitOlderModels, starredModelGroups, type ClaudeInstallation,
} from "../packages/sdk/src/index.ts";
import { claimClaudeInstall, claudeInstallUpdating, claudeUpdatePlan, runningClaudeSessions } from "../apps/service/src/claude-update.ts";
import { claudeFlagSettings, claudeTitleArgs, ClaudeStreamNormalizer } from "../apps/service/src/claude-agent-stream.ts";
import type { ClaudeWorkerStart } from "../apps/service/src/agent-harness-protocol.ts";

const row = (value: string, resolvedModel?: string, displayName = value, description = "") => ({ value, displayName, description, ...(resolvedModel ? { resolvedModel } : {}) });
const list = (...rows: ReturnType<typeof row>[]) => claudeAgentModels(parseClaudeModels(rows));
const offered = (models: ReturnType<typeof claudeAgentModels>) => models.filter((entry) => entry.offered).map(({ model }) => [model.id, model.name.replace("Claude Agent / ", ""), model.older === true]);

test("Claude model names are split into family and version, and unknown names are never guessed", () => {
  const read = (name: string) => { const value = parseClaudeModelVersion(name); return value && [value.family, value.version.join("."), value.date, value.extended]; };
  assert.deepEqual(read("claude-opus-9-2"), ["opus", "9.2", null, false]);
  assert.deepEqual(read("claude-opus-9[1m]"), ["opus", "9", null, true]);
  assert.deepEqual(read("claude-3-5-haiku-20300101"), ["haiku", "3.5", "20300101", false]);
  assert.deepEqual(read("us.anthropic.claude-sonnet-9-1-20300101-v1:0"), ["sonnet", "9.1", "20300101", false]);
  assert.deepEqual(read("claude-opus-9-1@20300101"), ["opus", "9.1", "20300101", false]);
  for (const name of ["opus", "default", "<synthetic>", "generated-gateway-model", "arn:aws:bedrock:us-east-1:000000000000:application-inference-profile/generated"]) assert.equal(read(name), null, name);
  assert.ok(sameClaudeModel("claude-opus-9-1", "claude-opus-9-1-20300101"));
  assert.ok(sameClaudeModel("claude-opus-9-1[1m]", "claude-opus-9-1"));
  assert.ok(sameClaudeModel("claude-opus-9-1", "<synthetic>"));
  for (const other of ["claude-opus-9-2", "claude-sonnet-9-1", "claude-opus-9"]) assert.equal(sameClaudeModel("claude-opus-9-1", other), false, other);
});

test("the reported list puts each family's newest version on its alias and marks exact older versions", () => {
  const models = list(row("default", "claude-opus-9-2", "Default (recommended)"), row("claude-opus-9-1", "claude-opus-9-1", "Opus 9.1"), row("claude-opus-8", undefined, "Opus 8"), row("opus", "claude-opus-9-2", "Opus"),
    row("sonnet", undefined, "Sonnet", "Sonnet 9.3 for everyday work"), row("claude-sonnet-9-1"), row("haiku", "claude-haiku-9-20300101"), row("claude-nova-2"), row("claude-nova-1"));
  assert.deepEqual(offered(models), [["claude-agent.sonnet", "Sonnet 9.3", false], ["claude-agent.opus", "Opus 9.2", false], ["claude-agent.haiku", "Haiku 9", false],
    ["claude-agent.claude-nova-2", "Nova 2", false], ["claude-agent.claude-sonnet-9-1", "Sonnet 9.1", true], ["claude-agent.claude-opus-9-1", "Opus 9.1", true], ["claude-agent.claude-opus-8", "Opus 8", true],
    ["claude-agent.claude-nova-1", "Nova 1", true]]);
  assert.deepEqual(models.find(({ model }) => model.id === "claude-agent.fable"), { offered: false, model: models.find(({ model }) => model.id === "claude-agent.fable")!.model }, "an unlisted family is not offered");
  const opus = models.find(({ model }) => model.id === "claude-agent.opus")!.model;
  assert.deepEqual([opus.family, opus.resolvedModel, opus.contextWindow], ["opus", "claude-opus-9-2", 1_000_000]);
  const { latest, older } = splitOlderModels(models.filter((entry) => entry.offered).map((entry) => entry.model));
  assert.deepEqual([latest.length, older.length], [4, 4]);
  assert.deepEqual(starredModelGroups([...latest, ...older], ["claude-agent.claude-opus-8"]).starred.map((model) => model.id), ["claude-agent.claude-opus-8"]);
});

test("a family Claude Code lists only as its default, or with a separate 1M window, keeps its alias", () => {
  assert.deepEqual(offered(list(row("default", "claude-opus-4-6", "Default"), row("opus[1m]", "claude-opus-4-6[1m]"), row("haiku"))),
    [["claude-agent.opus", "Opus 4.6", false], ["claude-agent.haiku", "Haiku", false], ["claude-agent.opus[1m]", "Opus 4.6 (1M context)", false]]);
  // The alias already has the 1M window here, so the second row is the same choice.
  assert.deepEqual(offered(list(row("opus", "claude-opus-9-2"), row("opus[1m]", "claude-opus-9-2[1m]"))), [["claude-agent.opus", "Opus 9.2", false]]);
});

test("without a readable list only the four aliases are offered", () => {
  for (const value of [undefined, null, [], "x", [{}], [{ value: "--generated-flag" }]]) {
    assert.deepEqual(offered(claudeAgentModels(parseClaudeModels(value))).map(([id]) => id), ["claude-agent.sonnet", "claude-agent.opus", "claude-agent.fable", "claude-agent.haiku"]);
  }
});

test("model IDs keep the exact name, and existing alias IDs stay valid", () => {
  assert.deepEqual([claudeAgentAlias("claude-agent.opus"), claudeAgentPinnedModel("claude-agent.opus"), claudeAgentModelName("claude-agent.opus")], ["opus", null, "opus"]);
  assert.deepEqual([claudeAgentAlias("claude-agent.claude-opus-9-1[1m]"), claudeAgentPinnedModel("claude-agent.claude-opus-9-1[1m]")], [null, "claude-opus-9-1[1m]"]);
  assert.ok(claudeAgentUltracode("claude-agent.claude-opus-9-1"));
  for (const id of [null, "claude-opus-9-1", "codex-agent.claude", "claude-agent.", "claude-agent.--resume", "claude-agent.a b"]) assert.equal(claudeAgentModelName(id), null, String(id));
});

test("a list of exact Anthropic names is grouped into the newest of each family and older ones", () => {
  const names = ["claude-opus-9-1", "claude-opus-9-2", "claude-haiku-9", "claude-haiku-9-20300101", "claude-sonnet-8-20290101", "generated-other"];
  assert.deepEqual(latestModelsFirst(names, (name) => name), ["claude-opus-9-2", "claude-haiku-9", "claude-sonnet-8-20290101", "generated-other", "claude-opus-9-1", "claude-haiku-9-20300101"]);
  assert.deepEqual([...claudeModelFamilies(names)].filter(([, place]) => place.older).map(([name]) => name), ["claude-opus-9-1", "claude-haiku-9-20300101"]);
});

test("a pinned turn turns off configured fallbacks and ends when Claude Code reports another version", () => {
  const start = (model: string) => ({ model, title: { prompt: "p", systemPrompt: "s" } }) as ClaudeWorkerStart & { title: { prompt: string; systemPrompt: string } };
  assert.equal(claudeFlagSettings(start("opus")), null);
  assert.deepEqual(claudeFlagSettings({ model: "claude-opus-9-1", ultracode: true }), { ultracode: true, fallbackModel: [] });
  assert.ok(claudeTitleArgs(start("claude-opus-9-1")).includes('{"fallbackModel":[]}'));
  const session = "11111111-1111-4111-8111-111111111111", init = (model: string) => ({ type: "system", subtype: "init", session_id: session, model });
  assert.throws(() => new ClaudeStreamNormalizer(session, () => {}, undefined, "claude-opus-9-1").handle(init("claude-opus-9-2")), /used claude-opus-9-2 instead of claude-opus-9-1/);
  const normalizer = new ClaudeStreamNormalizer(session, () => {}, undefined, "claude-opus-9-1");
  normalizer.handle(init("claude-opus-9-1-20300101"));
  const reply = (model: string, parent: string | null = null) => ({ type: "assistant", parent_tool_use_id: parent, message: { id: "m", model, content: [] } });
  normalizer.handle(reply("<synthetic>")); normalizer.handle(reply("claude-haiku-9", "toolu_generated"));
  assert.throws(() => normalizer.handle(reply("claude-sonnet-9")), /Moguri stopped the turn/);
});

test("the install type decides the update command", () => {
  const plan = (path: string, present: string[] = [], channel: "latest" | "stable" = "latest") => { const value = claudeUpdatePlan(path, { PATH: "" }, channel, (file) => present.includes(file)); return [value.method, value.command, value.run?.program ?? null, value.channel]; };
  const native = "/home/generated/.local/share/claude/versions/9.0.1", npm = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe";
  assert.deepEqual(plan(native, [], "stable"), ["claude-update", "claude update", native, "stable"]);
  assert.deepEqual(plan(npm), ["claude-update", "claude update", npm, "latest"]);
  assert.deepEqual(plan("/opt/homebrew/Caskroom/claude-code/9.0.1/claude", ["/opt/homebrew/bin/brew"]), ["homebrew", "brew upgrade --cask claude-code", "/opt/homebrew/bin/brew", "stable"]);
  assert.deepEqual(plan("/opt/homebrew/Caskroom/claude-code@latest/9.0.1/claude", ["/opt/homebrew/bin/brew"]), ["homebrew", "brew upgrade --cask claude-code@latest", "/opt/homebrew/bin/brew", "latest"]);
  assert.deepEqual(plan("/opt/homebrew/Caskroom/claude-code/9.0.1/claude").slice(0, 3), ["homebrew", "brew upgrade --cask claude-code", null]);
  assert.deepEqual(plan("/usr/bin/claude", ["/usr/bin/dnf"]).slice(0, 3), ["manual", "sudo dnf upgrade claude-code", null]);
  for (const path of ["/home/generated/bin/claude", "/home/generated/pnpm/global/5/.pnpm/x/node_modules/@anthropic-ai/claude-code/cli.js"]) assert.deepEqual(plan(path).slice(0, 3), ["unknown", null, null]);
});

test("the native installer's old and new layouts are one install, updated beside running sessions", () => {
  const root = "/home/generated/.local/share/claude/versions", old = `${root}/9.0.1`, bundled = `${root}/bundles/9.0.2@0a1b2c.3d4e/claude.app/Contents/MacOS/claude`;
  for (const path of [old, bundled]) { const plan = claudeUpdatePlan(path, { PATH: "" }); assert.deepEqual([plan.method, plan.run?.program, plan.replaces], ["claude-update", path, false]); }
  const release = claimClaudeInstall(old);
  try { assert.equal(claudeInstallUpdating(bundled), true); } finally { release(); }
  assert.equal(claudeInstallUpdating(bundled), false);
  for (const path of ["/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", "/opt/homebrew/Caskroom/claude-code/9.0.1/claude"]) assert.equal(claudeUpdatePlan(path, { PATH: "" }, "latest", () => true).replaces, true);
});

test("a saved path to one version is recognised in both layouts, with the launcher that follows updates", () => {
  const home = "/home/generated", launcher = `${home}/.local/bin/claude`;
  assert.deepEqual(claudeFixedVersion(`${home}/.local/share/claude/versions/9.0.1`), { version: "9.0.1", launcher });
  assert.deepEqual(claudeFixedVersion(`${home}/.local/share/claude/versions/bundles/9.0.2@0a1b.2c/claude.app/Contents/MacOS/claude`), { version: "9.0.2", launcher });
  for (const path of [null, launcher, "/opt/homebrew/bin/claude", `${home}/.local/share/claude/versions/generated`]) assert.equal(claudeFixedVersion(path), null);
});

test("a refused model is blamed on the account only when Claude Code is known to be up to date", () => {
  const installation: ClaudeInstallation = { version: "9.0.1", latest: "9.0.2", channel: "latest", outdated: true, models: "reported", modelsDiagnostic: null,
    update: { method: "claude-update", command: "claude update", available: true, reason: null, running: false, last: null },
    signIn: { signedOut: false, available: true, reason: null, running: false, last: null } };
  const nothing = "Nothing was started and no other model was used.";
  assert.equal(claudeModelRefusal(installation, "claude-opus-9-2"), `Claude Code 9.0.1 doesn't list claude-opus-9-2. Update to 9.0.2, then try again. ${nothing}`);
  assert.equal(claudeModelRefusal({ ...installation, version: "9.0.2", outdated: false }, "claude-opus-8"), `Claude Code no longer offers claude-opus-8 for your account. Choose another Claude Agent model for this chat. ${nothing}`);
  const unknown = claudeModelRefusal({ ...installation, latest: null, outdated: false }, "claude-opus-9-2");
  assert.match(unknown, /9\.0\.1 doesn't list claude-opus-9-2.*newest version is not known/); assert.doesNotMatch(unknown, /account/);
  assert.match(claudeModelRefusal({ ...installation, models: "aliases" }, "claude-opus-9-2"), /could not be read/);
});

test("a session listing counts what still runs, and an unreadable one is not zero", () => {
  const entry = (kind: string, change: object = {}) => ({ kind, cwd: "/generated", ...change });
  assert.equal(runningClaudeSessions("[]"), 0);
  assert.equal(runningClaudeSessions(JSON.stringify([entry("interactive", { status: "idle" }), entry("background", { state: "done" }), entry("background", { state: "working" })])), 2);
  for (const output of ["", "{}", JSON.stringify([{ kind: "generated-unknown", cwd: "/generated" }])]) assert.equal(runningClaudeSessions(output), null);
});

test("the notice names the versions, and a phone may choose a listed model but not update", () => {
  const installation: ClaudeInstallation = { version: "9.0.1", latest: "9.0.2", channel: "latest", outdated: true, models: "reported", modelsDiagnostic: null,
    update: { method: "claude-update", command: "claude update", available: true, reason: null, running: false, last: null },
    signIn: { signedOut: false, available: true, reason: null, running: false, last: null } };
  assert.match(claudeUpdateNotice(installation)!, /9\.0\.1 is outdated; 9\.0\.2 is available/);
  assert.match(claudeUpdateNotice({ ...installation, update: { ...installation.update, method: "manual", command: "generated upgrade", available: false, reason: "Needs rights." } })!, /Needs rights\. Run: generated upgrade/);
  assert.equal(claudeUpdateNotice({ ...installation, outdated: false }), null);
  assert.equal(phoneScopeViolation({ type: "session.create", projectId: "p", overrides: { modelId: "claude-agent.claude-opus-9-1" } }), null);
  assert.ok(phoneScopeViolation({ type: "harness.update", harness: "claude-agent" }));
  assert.ok(phoneScopeViolation({ type: "settings.update" }));
});
