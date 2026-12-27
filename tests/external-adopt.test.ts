import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { envelope } from "../apps/service/src/controller.ts";
import { DEFAULT_ACCOUNT_ID, externalActionContext, externalSessionActions, type Session } from "../packages/protocol/src/index.ts";
import { waitFor } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { NATIVE, listed } from "./fixtures/external-sessions.ts";
import { harnessFixture, type Harness } from "./fixtures/harness.ts";

const HOUR = 3_600_000;
for (const harness of ["claude stream-json", "claude sdk"] satisfies Harness[]) {
  test(`an idle external session is taken over into a Moguri chat that continues a copy of it (${harness})`, async () => {
    const scratch = await mkdtemp(join(tmpdir(), "moguri-generated-adopt-")), agents = join(scratch, "agents.json");
    await writeFile(agents, "[]");
    const fixture = await harnessFixture(harness, { external: { pollMs: { fast: HOUR, slow: HOUR }, managedSettingsDir: null } }, { FAKE_CLAUDE_AGENTS: agents });
    const { controller } = fixture.service, external = () => controller.snapshot().external!;
    const dispatch = (command: Parameters<typeof envelope>[0]) => controller.dispatch(envelope(command));
    const session = (id: string): Session => controller.snapshot().sessions.find((entry) => entry.id === id)!;
    const say = async (id: string, text: string) => {
      await dispatch({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text, attachments: [] });
      await dispatch({ type: "message.send", sessionId: id, expectedRevision: session(id).draft.revision, delivery: "queue" });
      return waitFor(() => { const current = session(id); return current.messages.some((message) => message.text.startsWith(`Generated Claude reply: ${text}`)) && !current.turnId ? current : false; }, 30_000);
    };
    const root = controller.snapshot().projects.find((project) => project.id === fixture.session().projectId)!.path;
    try {
      assert.deepEqual(external(), { sessions: [], approvals: [], actions: [], hooks: null, watch: null }, "the snapshot carries an empty list while the feature is off");
      await assert.rejects(dispatch({ type: "external.refresh" }), /External sessions are off/);
      await fixture.update({ externalSessions: { enabled: true } });
      await writeFile(agents, JSON.stringify([listed({ cwd: join(root, "src"), status: "busy" }), listed({ pid: 4200, sessionId: NATIVE.background, cwd: "/generated/elsewhere", status: "idle", name: "Generated elsewhere" })]));
      await dispatch({ type: "external.refresh" });
      const watched = external().sessions.find((entry) => entry.nativeId === NATIVE.terminal)!, elsewhere = external().sessions.find((entry) => entry.nativeId === NATIVE.background)!;
      assert.equal(watched.projectId, fixture.session().projectId, "the session's folder is matched to the Moguri project that contains it");
      assert.ok(!external().sessions.some((entry) => entry.nativeId === fixture.session().agentSession?.nativeSessionId));
      const actions = (id: string) => externalSessionActions(external().sessions.find((entry) => entry.id === id)!, externalActionContext(controller.snapshot()));

      assert.match(actions(watched.id).adopt.reason ?? "", /Wait until Claude Code is idle/);
      await assert.rejects(dispatch({ type: "external.adopt", id: watched.id }), /Wait until Claude Code is idle/);
      await assert.rejects(dispatch({ type: "external.adopt", id: elsewhere.id }), /Add this session's folder to Moguri as a project first/);
      await assert.rejects(dispatch({ type: "external.adopt", id: "ext_generated_missing" }), /no longer listed/);
      await writeFile(agents, JSON.stringify([listed({ cwd: join(root, "src"), status: "idle" })]));
      await dispatch({ type: "external.refresh" });
      assert.deepEqual(actions(watched.id).adopt, { available: true, reason: null });
      await assert.rejects(dispatch({ type: "external.adopt", id: watched.id, modelId: "generated.not-claude" }), /continues on a Claude Agent model/);
      const before = controller.snapshot().sessions.length;

      const adopted = (await dispatch({ type: "external.adopt", id: watched.id })).id!;
      assert.equal(controller.snapshot().sessions.length, before + 1);
      assert.deepEqual(session(adopted).adoptedFrom, { agent: "claude-code", externalSessionId: watched.id, nativeSessionId: NATIVE.terminal });
      assert.deepEqual([session(adopted).projectId, session(adopted).controls.modelId, session(adopted).title], [fixture.session().projectId, fixture.modelId, "Generated terminal session"]);
      assert.equal(external().sessions.find((entry) => entry.id === watched.id)?.adoptedSessionId, adopted);
      await assert.rejects(dispatch({ type: "external.adopt", id: watched.id }), /already taken over into a Moguri chat/);

      await say(adopted, "generated first");
      const option = (args: string[], name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1); };
      const launches = async () => (await fixture.log() as { args?: string[]; managed?: string | null }[]).filter((entry) => entry.args?.includes("--input-format"));
      const first = (await launches()).at(-1)!;
      assert.equal(option(first.args!, "--resume"), NATIVE.terminal);
      assert.ok(first.args!.includes("--fork-session") && option(first.args!, "--session-id") === undefined, "the first turn starts a copy and lets Claude Code name it");
      assert.equal(first.managed, "1", "Moguri's own runs carry the marker the hook listener skips");
      const binding = session(adopted).agentSession!;
      assert.notEqual(binding.nativeSessionId, NATIVE.terminal, "the external session's own history is not continued in place");
      assert.equal(binding.resumed, false);

      await say(adopted, "generated second");
      const second = (await launches()).at(-1)!;
      assert.equal(option(second.args!, "--resume"), binding.nativeSessionId);
      assert.ok(!second.args!.includes("--fork-session"), "later turns resume the copy");

      await writeFile(agents, JSON.stringify([listed({ cwd: join(root, "src"), status: "idle" }), listed({ pid: 4300, sessionId: binding.nativeSessionId, cwd: root, status: "busy" })]));
      await dispatch({ type: "external.refresh" });
      assert.ok(!external().sessions.some((entry) => entry.nativeId === binding.nativeSessionId), "the copy is Moguri's own session and never listed as external");
    } finally { await fixture.close(); await removeGenerated(scratch); }
  });
}

test("a taken-over chat runs on the default Claude account, whose folder holds the external session, until the user selects an account", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "moguri-generated-adopt-account-")), agents = join(scratch, "agents.json");
  await writeFile(agents, "[]");
  const fixture = await harnessFixture("claude stream-json", { external: { pollMs: { fast: HOUR, slow: HOUR }, managedSettingsDir: null } }, { FAKE_CLAUDE_AGENTS: agents, FAKE_CLAUDE_AUTH: "claude.ai" });
  const { controller } = fixture.service, harness = "claude-agent" as const;
  const dispatch = (command: Parameters<typeof envelope>[0]) => controller.dispatch(envelope(command));
  const session = (id: string): Session => controller.snapshot().sessions.find((entry) => entry.id === id)!;
  const group = () => controller.snapshot().harnessAccounts!.harnesses.find((entry) => entry.harness === harness)!;
  const select = (accountId: string) => dispatch({ type: "harness.account.select", harness, accountId, expectedRevision: controller.snapshot().harnessAccounts!.revision });
  const say = async (id: string, text: string) => {
    await dispatch({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text, attachments: [] });
    await dispatch({ type: "message.send", sessionId: id, expectedRevision: session(id).draft.revision, delivery: "queue" });
    await waitFor(() => session(id).messages.some((message) => message.text.startsWith(`Generated Claude reply: ${text}`)) && !session(id).turnId, 30_000);
    return (await fixture.log() as { args?: string[]; configDir?: string }[]).filter((entry) => entry.args?.includes("--input-format")).at(-1)!;
  };
  const root = controller.snapshot().projects.find((project) => project.id === fixture.session().projectId)!.path;
  try {
    await waitFor(() => group().accounts[0]?.signedIn === "signed_in", 15_000);
    const work = (await dispatch({ type: "harness.account.add", harness, label: "Work", expectedRevision: controller.snapshot().harnessAccounts!.revision })).id!;
    const hint = group().accounts.find((account) => account.id === work)!.signIn!;
    execFileSync(fixture.platform.claudeAgent!.executable!, ["auth", "login"], { env: { ...process.env, [hint.variable]: hint.directory }, stdio: "ignore", windowsHide: true });
    await select(work);
    await fixture.update({ externalSessions: { enabled: true } });
    await writeFile(agents, JSON.stringify([listed({ cwd: join(root, "src"), status: "idle" })]));
    await dispatch({ type: "external.refresh" });
    const watched = controller.snapshot().external!.sessions.find((entry) => entry.nativeId === NATIVE.terminal)!;
    const adopted = (await dispatch({ type: "external.adopt", id: watched.id })).id!;

    const first = await say(adopted, "generated first");
    assert.equal(first.args![first.args!.indexOf("--resume") + 1], NATIVE.terminal);
    assert.equal(first.configDir, undefined, "the copying turn looks for the external session where Claude Code keeps it by default");
    assert.equal(session(adopted).agentSession?.accountId, undefined, "the chat shows the default account");
    const copy = session(adopted).agentSession!.nativeSessionId;
    const second = await say(adopted, "generated second");
    assert.deepEqual([second.configDir, second.args![second.args!.indexOf("--resume") + 1]], [undefined, copy], "it stays on the default account and resumes its copy");
    assert.equal(group().activeAccountId, work, "the user's selection for other chats is unchanged");
    assert.equal((await say(fixture.sessionId, "generated other")).configDir, hint.directory, "another chat uses the selected account");

    // A selection the user makes after the takeover applies to this chat like to any other.
    await select(DEFAULT_ACCOUNT_ID); await select(work);
    const third = await say(adopted, "generated third");
    assert.equal(third.configDir, hint.directory);
    assert.equal(session(adopted).agentSession?.accountId, work);
  } finally { await fixture.close(); await removeGenerated(scratch); }
});
