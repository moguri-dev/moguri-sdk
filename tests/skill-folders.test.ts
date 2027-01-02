import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { authorizeSkillFolder } from "../apps/service/src/permissions.ts";
import { skillFolderCall, skillFolderGuidance, skillFolderOf, skillFolders } from "../apps/service/src/skill-folders.ts";
import { executeTool } from "../apps/service/src/tools.ts";
import { claudeAgentModelId, defaultClaudeAgentSettings, defaultSettings, type ToolCall, type UserSettings } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { envelope } from "../apps/service/src/controller.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const file = (path: string, text = "generated\n") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
/** A home whose skill folder links into a catalog in a Git repository, as a shared catalog is usually installed. */
function generatedSkills() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "moguri-skill-folders-"))), home = join(base, "home"), repository = join(base, "catalog");
  const skill = join(repository, "skills", "testing", "generated-review"), linked = join(home, ".claude", "skills", "generated-review");
  file(join(skill, "SKILL.md"), "---\nname: generated-review\ndescription: Generated\n---\nReview a change.\n");
  file(join(skill, ".env"), "GENERATED=1\n"); file(join(repository, "private.txt")); file(join(base, "elsewhere", "notes.txt"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main"); git("add", "skills/testing/generated-review/SKILL.md"); git("commit", "-q", "-m", "Generated");
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(skill, linked, "junction"); symlinkSync(join(base, "elsewhere"), join(home, ".claude", "skills", "not-a-skill"), "junction");
  return { base, home, repository, skill, linked, git, close: () => rmSync(base, { recursive: true, force: true }) };
}
const call = (name: string, path: string, extra: Record<string, unknown> = {}): ToolCall => ({ id: "generated", name, arguments: { path, ...extra } });

test("skill folders are the folders the user set up, the catalogs behind their links and those catalogs' worktrees, without secrets or unrelated links", () => {
  const f = generatedSkills();
  try {
    const worktree = join(f.base, "wt-generated"); f.git("worktree", "add", "-q", "-b", "generated-change", worktree);
    const folders = skillFolders({ skillSources: [] }, f.home);
    assert.deepEqual(folders.map(({ root, worktree }) => [root, worktree]), [[join(f.home, ".claude", "skills"), false], [join(f.repository, "skills"), false], [join(worktree, "skills"), true]]);
    const within = (path: string) => skillFolderOf(folders, path)?.root ?? null;
    assert.equal(within(join(f.linked, "SKILL.md")), join(f.repository, "skills"));
    assert.equal(within(join(f.linked, "references", "new.md")), null);
    assert.equal(within(join(f.linked, "new.md")), join(f.repository, "skills"));
    assert.equal(within(join(worktree, "skills", "testing", "generated-review", "SKILL.md")), join(worktree, "skills"));
    for (const path of [join(f.linked, ".env"), join(f.repository, "private.txt"), join(f.home, ".claude", "skills", "not-a-skill", "notes.txt"), join(f.skill, "..", "..", "..", "private.txt")]) assert.equal(within(path), null, path);
    assert.deepEqual(skillFolders({ skillSources: [] }, null), []);
    const source = { id: "generated", name: "Generated", kind: "local" as const, path: join(f.repository, "skills") };
    assert.equal(skillFolders({ skillSources: [{ ...source, enabled: true }] }, null).length, 2);
    assert.equal(skillFolders({ skillSources: [{ ...source, enabled: false }] }, null).length, 0);
    const guidance = skillFolderGuidance(folders, false, "/generated/worktrees/<repository>/wt-<topic>");
    assert.match(guidance, /asks the user every time/); assert.match(guidance, /draft pull request/); assert.ok(guidance.includes(f.repository)); assert.ok(!guidance.includes(worktree));
    assert.doesNotMatch(skillFolderGuidance(folders, true, ""), /pull request/);
    assert.equal(skillFolderGuidance([], false, ""), "");
  } finally { f.close(); }
});

test("reading a skill is allowed under every default, changing one always asks, and a deny rule wins", () => {
  const settings = defaultSettings(), strict: UserSettings = { ...settings, permissions: { ...settings.permissions, defaultDecision: "deny" } };
  assert.equal(authorizeSkillFolder(strict, call("read_file", "/generated"), false, null).decision, "allow");
  assert.equal(authorizeSkillFolder(settings, call("write_file", "/generated"), true, null).decision, "ask");
  assert.match(authorizeSkillFolder(settings, call("write_file", "/generated"), true, "/generated/catalog").reason, /draft pull request/);
  const denied: UserSettings = { ...settings, permissions: { ...settings.permissions, tools: [{ id: "generated-deny", tool: "read_file", decision: "deny", pathPrefix: "" }] } };
  assert.equal(authorizeSkillFolder(denied, call("read_file", "/generated"), false, null).decision, "deny");
});

test("Moguri's own file tools read and change a skill through its link, and nothing outside the skill folder", async () => {
  const f = generatedSkills();
  try {
    const root = join(f.repository, "skills"), safety = { mode: "agent" as const, folders: { denied: [], readOnly: [] }, env: "Local" as const, skillFolder: true as const };
    const run = (request: ToolCall, allowed = true) => executeTool(root, request, new AbortController().signal, () => {}, () => {}, undefined, allowed ? safety : { ...safety, skillFolder: undefined });
    const read = await run(call("read_file", join(f.linked, "SKILL.md")));
    assert.match(read.text, /Review a change/);
    await assert.rejects(run(call("read_file", join(f.linked, "SKILL.md")), false), /approved project|Symlink/);
    assert.match((await run(call("list_files", f.linked))).text, /SKILL\.md/);
    const digest = /[a-f0-9]{64}/.exec(read.text)![0];
    assert.equal((await run(call("write_file", join(f.linked, "SKILL.md"), { text: "Changed.\n", expectedDigest: digest }))).isError, false);
    assert.equal(readFileSync(join(f.skill, "SKILL.md"), "utf8"), "Changed.\n");
    assert.throws(() => skillFolderCall(root, call("read_file", join(f.repository, "private.txt"))), /no longer inside/);
    await assert.rejects(run(call("read_file", join(f.linked, ".env"))), /unprotected/);
  } finally { f.close(); }
});

test("a Claude Agent session reads a skill without asking, and asks before changing it, also in Autopilot", { timeout: ciTime(60_000) }, async () => {
  const f = generatedSkills(), before = process.env.MOGURI_AGENT_CONFIG_HOME, directory = mkdtempSync(join(tmpdir(), "moguri-generated-claude-"));
  process.env.MOGURI_AGENT_CONFIG_HOME = f.home;
  const executable = generatedProgram(join(directory, "claude"), { node: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_AUTH: "api_key", FAKE_CLAUDE_LOG: join(directory, "fake-claude.log") } });
  let sdk: MoguriSdk | undefined, fixture: Awaited<ReturnType<typeof setupFixture>> | undefined;
  try {
    fixture = await setupFixture({ platform: { claudeAgent: { executable, environment: { PATH: process.env.PATH, HOME: directory } } } });
    const { controller } = fixture.service, current = fixture, modelId = claudeAgentModelId("sonnet"), settings = controller.snapshot().settings;
    await controller.dispatch(envelope({ type: "settings.update", expectedRevision: settings.revision, acknowledgePromptRisk: false, settings: { ...settings.values, claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "stream-json" } } }));
    await waitFor(() => controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
    await controller.dispatch(envelope({ type: "session.configure", sessionId: current.sessionId, expectedRevision: current.session().revision, controls: { ...current.session().controls, modelId } }));
    await controller.dispatch(envelope({ type: "session.autonomy", sessionId: current.sessionId, expectedRevision: current.session().revision, autonomy: "Autopilot" }));
    await current.send(`generated claude skill folder ${JSON.stringify(f.linked)}`);
    const approval = await waitFor(() => current.session().pendingApproval, 20_000);
    assert.equal(approval.call.name, "Edit");
    await controller.dispatch(envelope({ type: "approval.respond", sessionId: current.sessionId, approvalId: approval.id, allow: false }));
    const result = "Generated skill folder: true,true,false,false edit false", done = await current.terminal();
    assert.ok(done.messages.some((message) => message.text === result), done.lastError ?? JSON.stringify(done.messages.at(-1)));
    sdk = await new MoguriSdk(fixture.service.connection).ready();
    const permissions = sdk.permissions, check = async (tool: string, path: string) => {
      const { check } = await permissions.check(current.sessionId, tool, { path });
      return [check.decision, check.root];
    };
    const root = join(f.repository, "skills");
    assert.deepEqual(await check("read_file", join(f.linked, "SKILL.md")), ["allow", root]);
    assert.deepEqual(await check("edit_file", join(f.linked, "SKILL.md")), ["ask", root]);
    assert.equal((await check("read_file", join(f.repository, "private.txt")))[0], "deny");
  } finally {
    process.env.MOGURI_AGENT_CONFIG_HOME = before;
    sdk?.disconnect(); await fixture?.close(); await removeGenerated(directory); f.close();
  }
});
