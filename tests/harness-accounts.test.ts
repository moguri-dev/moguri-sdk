import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { envelope } from "../apps/service/src/controller.ts";
import { codexPlanReport, LIMIT_RESUME_MARGIN_MS } from "../apps/service/src/harness-limits.ts";
import { PLAN_REFRESH_INTERVAL_MS, PlanUsage, type PlanUsageHost } from "../apps/service/src/plan-usage.ts";
import {
  DEFAULT_ACCOUNT_ID, HARNESS_ACCOUNT_SUPPORT, MoguriSdk, accountPlanUsage, accountUsageRows, accountsText, defaultClaudeAgentSettings, defaultCodexAgentSettings,
  executeInterruptedCommand, executeUsageCommand, limitAlternativeFor, limitAlternatives, limitAlternativesText, limitResetFor, phoneScopeViolation, projectHarnessAccounts,
  supportsSeveralAccounts, type Command, type HarnessAccountsView, type PlanSubscription, type Session, type Snapshot,
} from "../packages/sdk/src/index.ts";
import { waitFor } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { GeneratedIntakeClock } from "./fixtures/intake-clock.ts";
import { profileFixture } from "./fixtures/profiles.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const HOUR = 60 * 60_000;
/** One entry per agent that supports several accounts. Everything is generated: the stand-in programs never sign in or call a provider. */
const kinds = {
  "claude stream-json": { harness: "claude-agent", fake: "claude", login: ["auth", "login"], usual: ".claude", logKey: "configDir", defaultPlan: "max",
    plan: "generated claude plan", write: "generated claude write", limit: (seconds: number) => `generated claude limit ${seconds}`,
    environment: { FAKE_CLAUDE_AUTH: "claude.ai" } as Record<string, string>, signIn: { FAKE_CLAUDE_PLAN: "pro" } as Record<string, string> },
  codex: { harness: "codex-agent", fake: "codex", login: ["login"], usual: ".codex", logKey: "codexHome", defaultPlan: "plus",
    plan: "generated codex plan", write: "generated codex write", limit: (seconds: number) => `generated codex limit ${seconds}`,
    environment: {} as Record<string, string>, signIn: { FAKE_CODEX_PLAN: "pro", FAKE_CODEX_USED: "20" } as Record<string, string> },
} as const;
type Kind = keyof typeof kinds;
/** Every file under a folder with a digest of its bytes, so "untouched" means byte for byte. */
function tree(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const path = join(prefix, entry.name);
    return entry.isDirectory() ? [`${path}/`, ...tree(root, path)] : [`${path} ${createHash("sha256").update(readFileSync(join(root, path))).digest("hex")}`];
  });
}
async function accountFixture(name: Kind, clock?: GeneratedIntakeClock) {
  const kind = kinds[name], fixture = await harnessFixture(name, clock ? { intakeClock: clock } : {}, kind.environment), { controller } = fixture.service;
  const options = (kind.fake === "claude" ? fixture.platform.claudeAgent : fixture.platform.codexAgent)!, home = options.environment!.HOME!, usual = join(home, kind.usual);
  // The agent's usual location, which is the default account. Moguri must never write here.
  mkdirSync(usual); writeFileSync(join(usual, "generated-default.txt"), "generated default account\n");
  const usualBefore = tree(usual), root = join(fixture.directory, "state", "harness-accounts", kind.harness), variable = HARNESS_ACCOUNT_SUPPORT[kind.harness].variable;
  const view = (): HarnessAccountsView => controller.snapshot().harnessAccounts!;
  const group = () => view().harnesses.find((entry) => entry.harness === kind.harness)!;
  const account = (id: string) => group().accounts.find((entry) => entry.id === id)!;
  const run = (command: Command) => controller.dispatch(envelope(command));
  const add = async (label: string) => (await run({ type: "harness.account.add", harness: kind.harness, label, expectedRevision: view().revision })).id!;
  const select = (accountId: string) => run({ type: "harness.account.select", harness: kind.harness, accountId, expectedRevision: view().revision });
  const remove = (accountId: string, confirmAccountId = accountId) => run({ type: "harness.account.remove", harness: kind.harness, accountId, confirmAccountId, expectedRevision: view().revision });
  const refresh = () => run({ type: "harness.account.refresh", harness: kind.harness });
  /** The stand-in's own sign-in, started the way the account's `signIn` tells the user to: the agent's command with its variable set. */
  const signIn = async (id: string) => {
    const hint = account(id).signIn!;
    assert.deepEqual(hint, { command: HARNESS_ACCOUNT_SUPPORT[kind.harness].signIn, variable, directory: join(root, id) });
    execFileSync(options.executable!, [...kind.login], { env: { ...process.env, ...kind.signIn, [hint.variable]: hint.directory }, stdio: "ignore", windowsHide: true });
    await refresh();
    await waitFor(() => account(id).signedIn === "signed_in", 15_000);
  };
  const usage = (id: string) => accountPlanUsage(controller.snapshot(), kind.harness, id);
  const prompts = async () => (await fixture.log()).filter((entry) => typeof entry.prompt === "string");
  const completed = () => waitFor(() => !fixture.session().turnId && fixture.session().status === "completed", 30_000);
  return { ...fixture, kind, controller, home, usual, usualBefore, root, view, group, account, run, add, select, remove, refresh, signIn, usage, prompts, completed };
}

for (const name of Object.keys(kinds) as Kind[]) {
  test(`${name}: accounts are added, signed in by the agent itself, selected, shown with their own usage, and removed without touching the default`, { timeout: ciTime(180_000) }, async () => {
    const fixture = await accountFixture(name), { kind, controller } = fixture;
    try {
      assert.ok(supportsSeveralAccounts(kind.harness));
      await waitFor(() => fixture.account(DEFAULT_ACCOUNT_ID).signedIn === "signed_in", 15_000);
      assert.deepEqual(fixture.group().accounts.map((entry) => [entry.id, entry.kind, entry.active, entry.createdAt]), [[DEFAULT_ACCOUNT_ID, "default", true, null]]);
      const homeBefore = readdirSync(fixture.home).sort();

      const work = await fixture.add("Work"), directory = join(fixture.root, work);
      await waitFor(() => fixture.account(work).signedIn === "signed_out", 15_000);
      assert.deepEqual([fixture.account(work).kind, fixture.account(work).label, fixture.account(work).active, fixture.account(work).identity], ["managed", "Work", false, null]);
      assert.ok(Number.isFinite(Date.parse(fixture.account(work).createdAt!)));
      assert.deepEqual(readdirSync(directory), [], "Moguri creates an empty folder and puts nothing in it");
      if (process.platform !== "win32") assert.equal(statSync(directory).mode & 0o777, 0o700);
      await assert.rejects(fixture.add("work"), /already has this name/);
      await assert.rejects(fixture.select(work), /Not signed in.*Nothing was selected/s);
      await assert.rejects(fixture.remove(DEFAULT_ACCOUNT_ID), /never removes it/);
      await assert.rejects(fixture.run({ type: "harness.account.add", harness: "gemini-agent", label: "Generated", expectedRevision: fixture.view().revision }), /it has one account/);
      await assert.rejects(fixture.run({ type: "harness.account.add", harness: kind.harness, label: "Stale", expectedRevision: 0 }), /accounts changed/);

      await fixture.signIn(work);
      assert.deepEqual([fixture.account(work).identity, fixture.account(work).signIn], ["pro", undefined]);
      assert.deepEqual(readdirSync(directory), ["generated-sign-in.json"], "only the agent's own sign-in wrote to the account folder");

      // The default account's usage, reported while it is the selected account.
      await fixture.send(kind.plan); await fixture.completed();
      await waitFor(() => fixture.usage(DEFAULT_ACCOUNT_ID)?.windows.length, 15_000);
      const defaultUsage = fixture.usage(DEFAULT_ACCOUNT_ID)!;
      assert.deepEqual([defaultUsage.accountId, defaultUsage.accountLabel, defaultUsage.plan], [DEFAULT_ACCOUNT_ID, "Default", kind.defaultPlan]);
      assert.ok(defaultUsage.checkedAt && defaultUsage.readBy && defaultUsage.source);
      await controller.dispatch(envelope({ type: "plan.usage.refresh" }));
      const used = (id: string) => fixture.usage(id)!.windows.map((window) => [window.id, window.usedPercent]), defaultUsed = used(DEFAULT_ACCOUNT_ID);
      const workBefore = fixture.usage(work)!;
      assert.equal(workBefore.accountId, work);
      // Claude reports limits only during a turn, so the new account has none yet; Codex read its own (20% used, not the default's).
      assert.deepEqual(workBefore.windows.map((window) => window.usedPercent), kind.fake === "claude" ? [] : [20, 10, 95]);
      if (kind.fake === "codex") assert.notEqual(fixture.usage(DEFAULT_ACCOUNT_ID)!.windows[0]!.usedPercent, 20, "the default account shows its own value");
      assert.equal(workBefore.readBy, kind.fake === "claude" ? null : "refresh");

      // A running turn keeps the account it started with.
      await fixture.send(kind.write);
      await waitFor(() => fixture.session().pendingApproval, 20_000);
      await fixture.select(work);
      assert.equal(fixture.group().activeAccountId, work);
      await fixture.approve(); await fixture.completed();
      assert.equal(fixture.session().agentSession?.accountId, undefined);
      assert.ok((await fixture.prompts()).every((entry) => entry[kind.logKey] === undefined), "no turn so far ran on the managed account");

      // New turns use the selected account, and its usage is its own.
      await fixture.send(kind.plan); await fixture.completed();
      assert.equal((await fixture.prompts()).at(-1)![kind.logKey], directory);
      assert.equal(fixture.session().agentSession?.accountId, work);
      assert.deepEqual(controller.events(0).flatMap((event) => event.event_type === "agent.session_bound" ? [event.payload.binding.accountId ?? DEFAULT_ACCOUNT_ID] : []),
        [DEFAULT_ACCOUNT_ID, DEFAULT_ACCOUNT_ID, work], "each turn records the account it ran on");
      await waitFor(() => fixture.usage(work)?.readBy === "turn", 15_000);
      const workUsage = fixture.usage(work)!;
      assert.deepEqual([workUsage.accountId, workUsage.accountLabel, workUsage.plan, workUsage.readBy], [work, "Work", "pro", "turn"]);
      assert.ok(workUsage.windows.length && workUsage.checkedAt);
      assert.deepEqual(used(DEFAULT_ACCOUNT_ID), defaultUsed, "the default account keeps its own values");
      const snapshot = controller.snapshot();
      assert.equal(snapshot.planUsage!.find((entry) => entry.id === kind.harness)!.accountId, work, "the existing field is the selected account");
      assert.deepEqual(snapshot.planUsageAccounts!.filter((entry) => entry.id === kind.harness).map((entry) => entry.accountId).sort(), [work, DEFAULT_ACCOUNT_ID].sort());
      const rows = accountUsageRows(snapshot).filter((row) => row.harness === kind.harness);
      assert.deepEqual(rows.map((row) => [row.label, row.account.active, row.usage?.accountId]), [[`Default (${kind.defaultPlan})`, false, DEFAULT_ACCOUNT_ID], ["Work (pro)", true, work]]);
      assert.ok(rows.every((row) => row.source && row.checkedAt && /limit: \d+% used/.test(row.summary)), JSON.stringify(rows.map((row) => row.summary)));
      assert.match(accountsText(snapshot, Date.now()), new RegExp(`\\* ${work} +Work \\(pro\\): signed in`));

      // Removal is refused while a running turn uses the account, and deletes only that account's folder.
      await fixture.send(kind.write);
      await waitFor(() => fixture.session().pendingApproval, 20_000);
      await assert.rejects(fixture.remove(work), /is selected/);
      await fixture.select(DEFAULT_ACCOUNT_ID);
      await assert.rejects(fixture.remove(work), /running chat is using this account/);
      await fixture.approve(); await fixture.completed();
      assert.equal(fixture.session().agentSession?.accountId, work, "the turn finished on the account it started with");
      await assert.rejects(fixture.remove(work, "acct-other"), /Repeat the exact account ID/);
      const spare = await fixture.add("Spare");
      await fixture.remove(work);
      assert.equal(existsSync(directory), false);
      assert.deepEqual(readdirSync(fixture.root), [spare], "the other account's folder stays");
      assert.equal(fixture.usage(work)?.accountId === work, false);
      await fixture.run({ type: "harness.account.rename", harness: kind.harness, accountId: spare, label: "Side", expectedRevision: fixture.view().revision });
      await fixture.run({ type: "harness.account.rename", harness: kind.harness, accountId: DEFAULT_ACCOUNT_ID, label: "Personal", expectedRevision: fixture.view().revision });
      assert.deepEqual(fixture.group().accounts.map((entry) => [entry.id, entry.label]), [[DEFAULT_ACCOUNT_ID, "Personal"], [spare, "Side"]]);
      await assert.rejects(fixture.select(work), /not in the connected profile/);

      assert.deepEqual(tree(fixture.usual), fixture.usualBefore, "the agent's usual location is untouched");
      assert.deepEqual(readdirSync(fixture.home).filter((entry) => entry !== "harness.log").sort(), homeBefore.filter((entry) => entry !== "harness.log"), "nothing new appeared in the home folder");
    } finally { await fixture.close(); }
  });

  test(`${name}: a limit lists alternatives with reasons, never picks one by itself, and continues on the one the user picks`, { timeout: ciTime(180_000) }, async () => {
    const clock = new GeneratedIntakeClock(), fixture = await accountFixture(name, clock), { kind, controller } = fixture;
    const sdk = await new MoguriSdk(fixture.service.connection).ready();
    const limited = async () => {
      const resetsAt = clock.now() + 2 * HOUR;
      await fixture.send(kind.limit(Math.round(resetsAt / 1000)));
      await waitFor(() => !fixture.session().turnId && fixture.session().interruption, 20_000);
      return resetsAt;
    };
    const alternatives = () => limitAlternatives(controller.snapshot(), fixture.session(), clock.now())!;
    try {
      assert.equal(limitAlternatives(controller.snapshot(), fixture.session(), clock.now()), null, "a chat that is not stopped has no alternatives");
      const work = await fixture.add("Work"), idle = await fixture.add("Idle");
      await fixture.signIn(work);
      const resetsAt = await limited();
      assert.equal(limitResetFor(controller.snapshot(), fixture.session(), clock.now()), new Date(resetsAt).toISOString());
      const first = alternatives();
      assert.deepEqual([first.harness, first.accountId, first.accountsNote], [kind.harness, DEFAULT_ACCOUNT_ID, null]);
      assert.deepEqual(first.accounts.map((entry) => [entry.accountId, entry.offered]), [[DEFAULT_ACCOUNT_ID, false], [work, true], [idle, false]]);
      assert.match(first.accounts[0]!.reason!, /account that reached its limit/);
      assert.match(first.accounts[2]!.reason!, /not signed in/);
      assert.equal(first.accounts[1]!.usage?.accountId ?? work, work, "an offered account carries its own usage, never another account's");
      const own = first.models.filter((model) => model.modelId.startsWith(`${kind.harness}.`));
      assert.ok(own.length && own.every((model) => !model.offered && /same .* account/.test(model.reason!)), JSON.stringify(own));
      assert.match(limitAlternativesText(first), new RegExp(`${work} +Work \\(pro\\): available`));
      await sdk.refresh();
      assert.match(await executeInterruptedCommand(sdk, `alternatives ${fixture.sessionId.slice(0, 8)}`), /Nothing is chosen for you/);
      const refuse = (alternative: Extract<Command, { type: "session.limit.switch" }>["alternative"]) => fixture.run({ type: "session.limit.switch", sessionId: fixture.sessionId, alternative });
      await assert.rejects(refuse({ kind: "account", accountId: DEFAULT_ACCOUNT_ID }), /cannot continue this chat.*Nothing was changed/s);
      await assert.rejects(refuse({ kind: "account", accountId: idle }), /not signed in/);
      await assert.rejects(refuse({ kind: "account", accountId: "acct-missing" }), /not among the chat's alternatives/);
      await assert.rejects(refuse({ kind: "model", modelId: own[0]!.modelId }), /same .* account/);

      // Continue at reset, and "continue all at reset", stay on the account the chat used: nothing is selected for the user.
      await sdk.sessions.continueAllAtReset();
      assert.equal(fixture.group().activeAccountId, DEFAULT_ACCOUNT_ID);
      clock.advanceBy(2 * HOUR + LIMIT_RESUME_MARGIN_MS);
      await waitFor(async () => (await fixture.prompts()).length === 2, 20_000);
      await fixture.completed();
      assert.equal((await fixture.prompts())[1]![kind.logKey], undefined, "the automatic continuation ran on the default account");
      assert.equal(fixture.group().activeAccountId, DEFAULT_ACCOUNT_ID);
      assert.equal(fixture.session().agentSession?.accountId, undefined);

      // The user picks the other account: it is selected, as their own selection would, and the chat continues on it.
      await limited(); await sdk.refresh();
      assert.match(await executeInterruptedCommand(sdk, `switch ${fixture.sessionId.slice(0, 8)} account ${work}`), /Continuing on account/);
      await waitFor(async () => (await fixture.prompts()).length === 4, 20_000);
      await fixture.completed();
      const last = (await fixture.prompts())[3]!;
      assert.equal(last[kind.logKey], join(fixture.root, work));
      assert.match(String(last.prompt), /name="continue"/);
      assert.deepEqual([fixture.group().activeAccountId, fixture.session().agentSession?.accountId, fixture.session().interruption], [work, work, undefined]);
      await assert.rejects(refuse({ kind: "account", accountId: DEFAULT_ACCOUNT_ID }), /not waiting on a usage limit/);

      // The user picks another model: only this chat's model changes, and no account is selected.
      await limited(); await sdk.refresh();
      const model = alternatives().models.find((entry) => entry.offered)!, revision = fixture.view().revision;
      assert.ok(model && !model.modelId.startsWith(`${kind.harness}.`), JSON.stringify(alternatives().models));
      assert.match(await executeInterruptedCommand(sdk, `switch ${fixture.sessionId.slice(0, 8)} model ${model.modelId}`), /Continuing on/);
      await waitFor(() => !fixture.session().turnId && !fixture.session().interruption && fixture.session().status !== "running", 30_000);
      assert.equal(fixture.session().controls.modelId, model.modelId);
      assert.deepEqual([fixture.group().activeAccountId, fixture.view().revision], [work, revision]);
      assert.equal((await fixture.prompts()).length, 5, "the agent that reached its limit was not asked again");
      assert.deepEqual(tree(fixture.usual), fixture.usualBefore, "the agent's usual location is untouched");
    } finally { sdk.disconnect(); await fixture.close(); }
  });

  test(`${name}: another profile cannot see, select, remove or use an account`, { timeout: ciTime(180_000) }, async () => {
    const kind = kinds[name], programs = await mkdtemp(join(tmpdir(), "moguri-generated-account-profiles-"));
    const executable = generatedProgram(join(programs, "harness"), { node: fileURLToPath(new URL(`./fixtures/fake-${kind.fake}.mjs`, import.meta.url)), env: kind.environment });
    const options = { executable, environment: { PATH: process.env.PATH, HOME: programs } };
    const fixture = await profileFixture(() => kind.fake === "claude" ? { claudeAgent: options } : { codexAgent: options });
    try {
      const { profile, client: beta } = await fixture.create("Generated Beta");
      const enable = async (client: MoguriSdk) => {
        const settings = client.settings.get()!;
        await client.settings.update({ ...settings.values, ...(kind.fake === "claude" ? { claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true } } : { codexAgent: { ...defaultCodexAgentSettings(), enabled: true } }) }, settings.revision);
        await waitFor(async () => { await client.refresh(); return client.accounts.view()?.harnesses.find((group) => group.harness === kind.harness)?.accounts[0]?.signedIn === "signed_in"; }, 20_000);
      };
      await enable(fixture.sdk); await enable(beta);
      const added = await fixture.sdk.accounts.add(kind.harness, "Work"), id = added.id!;
      await fixture.sdk.refresh(); await beta.refresh();
      const ids = (client: MoguriSdk) => client.accounts.view()!.harnesses.find((group) => group.harness === kind.harness)!.accounts.map((account) => account.id);
      assert.deepEqual([ids(fixture.sdk), ids(beta)], [[DEFAULT_ACCOUNT_ID, id], [DEFAULT_ACCOUNT_ID]]);
      assert.equal(beta.getState().snapshot!.planUsageAccounts?.some((entry) => entry.accountId === id) ?? false, false);
      await assert.rejects(beta.accounts.select(kind.harness, id), /not in the connected profile/);
      await assert.rejects(beta.accounts.rename(kind.harness, id, "Taken"), /not in the connected profile/);
      await assert.rejects(beta.accounts.remove(kind.harness, id, id), /not in the connected profile/);
      const session = await beta.sessions.create(null, "Generated Beta chat");
      await beta.refresh();
      await assert.rejects(beta.sessions.switchLimit(session.id!, { kind: "account", accountId: id }), /not waiting on a usage limit/);
      const own = join(fixture.stateDir, "harness-accounts", kind.harness), other = join(fixture.stateDir, "profiles", profile.id, "harness-accounts");
      assert.deepEqual(readdirSync(own), [id]);
      assert.equal(existsSync(other), false, "the other profile's state holds no account folder");
      // The other profile's own account lives in its own state folder, and the first profile does not see it.
      const betaAccount = (await beta.accounts.add(kind.harness, "Work")).id!;
      await fixture.sdk.refresh();
      assert.deepEqual(readdirSync(join(other, kind.harness)), [betaAccount]);
      assert.deepEqual(ids(fixture.sdk), [DEFAULT_ACCOUNT_ID, id]);
      assert.deepEqual(readdirSync(own), [id]);
      const control = await fixture.service.profiles.control(profile.id);
      assert.ok(control.events(0).every((event) => event.profile_id === profile.id));
      assert.equal(JSON.stringify(control.events(0)).includes(id), false, "the other profile's history never names the account");
    } finally { await fixture.close(); await removeGenerated(programs); }
  });
}

const iso = (at: number) => new Date(at).toISOString();
const now = Date.parse("2030-01-01T10:00:00.000Z");
function generatedSnapshot(overrides: { second?: Partial<HarnessAccountsView["harnesses"][number]["accounts"][number]>; usage?: PlanSubscription[] } = {}) {
  const account = (id: string, label: string, active: boolean) => ({ id, harness: "claude-agent" as const, label, kind: id === DEFAULT_ACCOUNT_ID ? "default" as const : "managed" as const,
    signedIn: "signed_in" as const, identity: "max", createdAt: id === DEFAULT_ACCOUNT_ID ? null : iso(now), active, checkedAt: iso(now), diagnostic: null });
  const model = (id: string, name: string) => ({ id, name, contextWindow: 1000, imageInput: false, environments: ["Local" as const] });
  return {
    harnessAccounts: { revision: 2, harnesses: [
      { harness: "claude-agent" as const, ...HARNESS_ACCOUNT_SUPPORT["claude-agent"], activeAccountId: DEFAULT_ACCOUNT_ID,
        accounts: [account(DEFAULT_ACCOUNT_ID, "Default", true), { ...account("acct-generated", "Work", false), ...overrides.second }] },
      { harness: "gemini-agent" as const, ...HARNESS_ACCOUNT_SUPPORT["gemini-agent"], activeAccountId: DEFAULT_ACCOUNT_ID,
        accounts: [{ ...account(DEFAULT_ACCOUNT_ID, "Default", true), harness: "gemini-agent" as const }] }] },
    planUsageAccounts: overrides.usage ?? [],
    provider: { models: [model("claude-agent.sonnet", "Claude Agent / Sonnet"), model("claude-agent.opus", "Claude Agent / Opus"), model("generated-model", "Generated model"),
      { ...model("generated-remote", "Generated remote"), environments: ["Remote" as const] }, { ...model("kupo", "Kupo"), synthetic: true }] },
  } satisfies Pick<Snapshot, "harnessAccounts" | "planUsageAccounts"> & { provider: { models: unknown[] } };
}
const usageOf = (accountId: string, windows: Partial<PlanSubscription["windows"][number]>[]): PlanSubscription => ({ id: "claude-agent", name: "Claude", plan: "max", source: "Generated source.", refreshable: false, error: null,
  accountId, accountLabel: accountId, checkedAt: iso(now), readBy: "turn",
  windows: windows.map((window, index) => ({ id: `generated-${index}`, model: null, minutes: 300, status: "rejected" as const, usedPercent: 100, resetsAt: iso(now + HOUR), observedAt: iso(now), ...window })) });
const limitedSession = (harness: "claude-agent" | "gemini-agent" = "claude-agent", accountId?: string) => ({
  controls: { env: "Local", modelId: `${harness}.sonnet`, autonomy: "Manual", budget: { kind: "unlimited" } },
  agentSession: { harness, accountId },
  interruption: { cause: "limit", turnId: "generated-turn", queuedItemIds: [], at: iso(now), limit: { harness, resetsAt: iso(now + HOUR), resumeAt: iso(now + HOUR + 60_000) } },
}) as unknown as Session;

test("limit alternatives give a reason for everything they do not offer and never offer another account's usage", () => {
  const plain = limitAlternatives(generatedSnapshot(), limitedSession(), now)!;
  assert.deepEqual(plain.accounts.map((entry) => [entry.accountId, entry.offered, entry.reason]), [[DEFAULT_ACCOUNT_ID, false, "This is the account that reached its limit."], ["acct-generated", true, null]]);
  assert.deepEqual(plain.models.map((entry) => [entry.modelId, entry.offered]), [["claude-agent.opus", false], ["generated-model", true], ["generated-remote", false]], "the chat's own model and Kupo are not listed");
  assert.match(plain.models[2]!.reason!, /does not run in Local/);
  assert.equal(limitAlternativeFor(plain, { kind: "model", modelId: "generated-model" }).offered, true);
  assert.throws(() => limitAlternativeFor(null, { kind: "model", modelId: "generated-model" }), /not waiting on a usage limit/);

  const limitedToo = limitAlternatives(generatedSnapshot({ usage: [usageOf(DEFAULT_ACCOUNT_ID, [{}]), usageOf("acct-generated", [{ resetsAt: iso(now + 3 * HOUR) }])] }), limitedSession(), now)!;
  assert.match(limitedToo.accounts[1]!.reason!, /reached its own limit, which resets at/);
  assert.deepEqual([limitedToo.accounts[1]!.offered, limitedToo.accounts[1]!.usage?.accountId], [false, "acct-generated"]);
  const past = limitAlternatives(generatedSnapshot({ usage: [usageOf("acct-generated", [{ resetsAt: iso(now - 1) }])] }), limitedSession(), now)!;
  assert.equal(past.accounts[1]!.offered, true, "a limit that has reset no longer blocks the account");
  for (const [signedIn, reason] of [["signed_out", /not signed in/], ["unknown", /not known yet/], ["checking", /not known yet/]] as const) {
    assert.match(limitAlternatives(generatedSnapshot({ second: { signedIn } }), limitedSession(), now)!.accounts[1]!.reason!, reason);
  }
  // The stopped turn ran on the managed account, so that is the one not offered.
  assert.deepEqual(limitAlternatives(generatedSnapshot(), limitedSession("claude-agent", "acct-generated"), now)!.accounts.map((entry) => entry.offered), [true, false]);
  // A limit Claude Code reported for one model group leaves the account's other models usable.
  const modelOnly = limitAlternatives(generatedSnapshot({ usage: [usageOf(DEFAULT_ACCOUNT_ID, [{ model: "Sonnet" }])] }), limitedSession(), now)!;
  assert.equal(modelOnly.models.find((entry) => entry.modelId === "claude-agent.opus")!.offered, true);
  const single = limitAlternatives(generatedSnapshot(), limitedSession("gemini-agent"), now)!;
  assert.deepEqual([single.accounts.map((entry) => entry.offered), single.accountsNote], [[false], HARNESS_ACCOUNT_SUPPORT["gemini-agent"].reason]);
  // The reset a chat waits for comes from the account its turn ran on.
  const elsewhere = generatedSnapshot({ usage: [usageOf("acct-generated", [{ resetsAt: iso(now + 5 * HOUR) }])] });
  assert.equal(limitResetFor(elsewhere, limitedSession(), now), iso(now + HOUR));
  assert.equal(limitResetFor(elsewhere, limitedSession("claude-agent", "acct-generated"), now), iso(now + 5 * HOUR));
});

test("each agent says whether it supports several accounts, and a recorded account list is checked against the one before it", () => {
  assert.deepEqual(Object.entries(HARNESS_ACCOUNT_SUPPORT).map(([harness, support]) => [harness, support.multiple, support.variable]),
    [["claude-agent", true, "CLAUDE_CONFIG_DIR"], ["codex-agent", true, "CODEX_HOME"], ["antigravity-agent", false, null], ["gemini-agent", false, null], ["github-copilot", false, null]]);
  const account = { id: "acct-generated", harness: "claude-agent", label: "Work", createdAt: iso(now) }, change = { kind: "added", harness: "claude-agent", accountId: "acct-generated" };
  const state = projectHarnessAccounts(undefined, { revision: 1, accounts: [account], active: {}, defaultLabels: {} }, change);
  const refused = (next: unknown, previous = state) => assert.throws(() => projectHarnessAccounts(previous, next, change), /lost its exact revision/);
  refused({ ...state, revision: 1 });
  refused({ ...state, revision: 2, accounts: [account, account] });
  refused({ ...state, revision: 2, accounts: [{ ...account, id: DEFAULT_ACCOUNT_ID }] });
  assert.throws(() => projectHarnessAccounts(undefined, { ...state, accounts: [{ ...account, harness: "gemini-agent" }] }, { ...change, harness: "gemini-agent" }), /lost its exact revision/);
  refused({ ...state, revision: 2, active: { "claude-agent": "acct-missing" } });
  refused({ ...state, revision: 2, accounts: [], active: {} });
  assert.equal(projectHarnessAccounts(state, { ...state, revision: 2, active: { "claude-agent": "acct-generated" } }, { ...change, kind: "selected" }).active["claude-agent"], "acct-generated");
});

test("a phone may pick an offered alternative for a stopped chat, but never adds, removes, renames, selects or refreshes an account", () => {
  for (const alternative of [{ kind: "account", accountId: "acct-generated" }, { kind: "model", modelId: "generated-model" }]) {
    assert.equal(phoneScopeViolation({ type: "session.limit.switch", sessionId: "generated-session", alternative }), null);
  }
  assert.match(phoneScopeViolation({ type: "session.limit.switch", sessionId: "generated-session", alternative: { kind: "account", accountId: "acct-generated" }, harness: "claude-agent" })!, /cannot add other fields/);
  for (const refused of [{ type: "harness.account.add", harness: "claude-agent", label: "Generated", expectedRevision: 0 },
    { type: "harness.account.remove", harness: "claude-agent", accountId: "acct-generated", confirmAccountId: "acct-generated", expectedRevision: 1 },
    { type: "harness.account.rename", harness: "claude-agent", accountId: "acct-generated", label: "Generated", expectedRevision: 1 },
    { type: "harness.account.select", harness: "claude-agent", accountId: "acct-generated", expectedRevision: 1 }, { type: "harness.account.refresh" }]) {
    assert.match(phoneScopeViolation(refused)!, /A paired phone cannot send/);
  }
});

test("other accounts are read on an explicit refresh or the bounded schedule, each into its own entry", async () => {
  let time = now;
  const reads: string[] = [];
  const report = (usedPercent: number) => codexPlanReport({ rateLimits: { limitId: "codex", planType: "plus", primary: { usedPercent, windowDurationMins: 300, resetsAt: (now + HOUR) / 1000 } } });
  const usage = new PlanUsage({ providers: () => [{ id: "codex-agent", enabled: true, status: "connected" }], claude: { readiness: null },
    codex: { readiness: { authMethod: "chatgpt" }, planUsage: async () => { reads.push(DEFAULT_ACCOUNT_ID); return report(70); } }, acp: {},
    accounts: { active: () => DEFAULT_ACCOUNT_ID, list: () => [{ id: DEFAULT_ACCOUNT_ID, label: "Default", plan: null }, { id: "acct-generated", label: "Work", plan: "pro" }, { id: "acct-out", label: "Idle", plan: null }],
      subscription: (_harness: string, id: string) => id === "acct-generated", codexUsage: async (id: string) => { reads.push(id); return report(15); } },
    now: () => time, changed: () => {} } as unknown as PlanUsageHost);
  try {
    await usage.refresh();
    assert.deepEqual(reads.sort(), ["acct-generated", DEFAULT_ACCOUNT_ID], "a signed-out account is never read");
    assert.deepEqual(usage.snapshot().map((entry) => [entry.accountId, entry.windows[0]!.usedPercent]), [[DEFAULT_ACCOUNT_ID, 70]]);
    assert.deepEqual(usage.accountSnapshot().map((entry) => [entry.accountId, entry.accountLabel, entry.windows[0]!.usedPercent, entry.readBy, entry.checkedAt]),
      [[DEFAULT_ACCOUNT_ID, "Default", 70, "refresh", iso(now)], ["acct-generated", "Work", 15, "refresh", iso(now)]]);
    usage.record("codex-agent", report(80), false, "acct-generated");
    assert.deepEqual(usage.accountSnapshot().map((entry) => [entry.windows[0]!.usedPercent, entry.readBy]), [[70, "refresh"], [80, "turn"]]);
    reads.length = 0; time += PLAN_REFRESH_INTERVAL_MS - 1; await usage.refresh();
    assert.equal(reads.length, 0, "a second refresh within a minute reads nothing");
    usage.schedule(40);
    await waitFor(() => reads.includes("acct-generated"), 5000);
    assert.equal(reads.includes(DEFAULT_ACCOUNT_ID), false, "the schedule reads only the accounts that are not selected");
  } finally { await usage.close(); }
});

test("/usage lists accounts and their own usage", { timeout: ciTime(120_000) }, async () => {
  const fixture = await accountFixture("codex"), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    assert.match(await executeUsageCommand(sdk, "account add codex Work"), /^Added Work \(acct-[0-9a-f]{8}\)\. Moguri never signs in for you\.\nSign in from your own terminal: CODEX_HOME='.*' codex login/);
    const id = fixture.group().accounts[1]!.id;
    await fixture.signIn(id);
    const listed = await executeUsageCommand(sdk, "accounts");
    assert.match(listed, /^Codex\n {2}\* default +Default \(plus\): signed in\. 5-hour limit: 50% used\. Near its limit: .*95% used.* \(read .*\)\n {4}acct-[0-9a-f]{8} +Work \(pro\): signed in\. 5-hour limit: 20% used/);
    assert.match(await executeUsageCommand(sdk, ""), /Codex · Default \(plus\)\n {2}5-hour limit: 50% used[\s\S]*Codex · Work \(pro\)\n {2}5-hour limit: 20% used[\s\S]*Last read /);
    assert.match(await executeUsageCommand(sdk, `account use codex ${id}`), /New turns use/);
    assert.equal(fixture.group().activeAccountId, id);
    await sdk.refresh();
    assert.match(await executeUsageCommand(sdk, `account rename codex ${id} Client work`), /Renamed/);
    await sdk.refresh();
    await assert.rejects(executeUsageCommand(sdk, `account remove codex ${id}`), /Repeat the account ID/);
    await assert.rejects(executeUsageCommand(sdk, `account remove codex ${id} ${id}`), /is selected/);
    await executeUsageCommand(sdk, "account use codex default"); await sdk.refresh();
    assert.match(await executeUsageCommand(sdk, `account remove codex ${id} ${id}`), /default sign-in was not touched/);
    for (const input of ["account", "account add codex", "account add gemini-cli Work", "account use codex"]) await assert.rejects(executeUsageCommand(sdk, input), /Use \/usage accounts/);
    assert.deepEqual(tree(fixture.usual), fixture.usualBefore);
  } finally { sdk.disconnect(); await fixture.close(); }
});
