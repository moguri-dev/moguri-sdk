import assert from "node:assert/strict";
import test from "node:test";
import { envelope } from "../apps/service/src/controller.ts";
import { claudePlanWindow, codexPlanReport } from "../apps/service/src/harness-limits.ts";
import { PLAN_REFRESH_INTERVAL_MS, PlanUsage, type PlanUsageHost } from "../apps/service/src/plan-usage.ts";
import { readAcpUsage } from "../apps/service/src/acp-agent.ts";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinSlashClash, describePlanSummary, describePlanWindow, executeUsageCommand, harnessPlanLimits, MoguriSdk, planRelevantWindow, planUsageSummary, planUsageText, planWarnings,
  planWindowLabel, type PlanSubscription, type PlanSubscriptionId, type PlanWindow } from "../packages/sdk/src/index.ts";
import { waitFor } from "./fixture.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const now = Date.parse("2030-01-01T10:00:00.000Z"), later = "2030-01-01T12:00:00.000Z", observedAt = "2030-01-01T09:00:00.000Z";
const window = (usedPercent: number | null, change: Partial<PlanWindow> = {}): PlanWindow =>
  ({ id: "generated", model: null, minutes: 300, status: null, usedPercent, resetsAt: later, observedAt, ...change });
const plan = (windows: PlanWindow[], id: PlanSubscriptionId = "codex-agent"): PlanSubscription =>
  ({ id, name: "Generated", plan: null, source: "Generated source.", windows, refreshable: false, error: null });
const left = (...plans: PlanSubscription[]) => planUsageSummary(plans, now).leftPercent;

test("the circle weighs subscriptions equally and follows the tightest limit of each", () => {
  assert.equal(left(plan([window(0)]), plan([window(0)])), 100);
  assert.equal(left(plan([window(50)]), plan([window(0)])), 75, "half of one of two plans moves it by a quarter");
  assert.equal(left(plan([window(20), window(70, { id: "weekly", minutes: 10080 })])), 30, "one plan shows its most used limit");
  const pair = planUsageSummary([plan([window(50)]), plan([window(0)])], now);
  assert.deepEqual([pair.estimate, describePlanSummary(pair)], [true, "About 75% left (estimate)"]);
  assert.equal(describePlanSummary(planUsageSummary([plan([window(38)])], now)), "62% left");
});

test("an unknown subscription is neither free nor used", () => {
  const unknown = plan([], "github-copilot"), noPercent = plan([window(null, { status: "allowed" })], "claude-agent");
  const mixed = planUsageSummary([plan([window(50)]), unknown, noPercent], now);
  assert.deepEqual([mixed.leftPercent, mixed.known, mixed.total, describePlanSummary(mixed)], [50, 1, 3, "50% left, 1 of 3 plans reported"]);
  const none = planUsageSummary([unknown, noPercent], now);
  assert.deepEqual([none.leftPercent, describePlanSummary(none)], [null, "Plan usage unknown"]);
  assert.equal(describePlanWindow(noPercent.windows[0]!, now), "Available, no percentage reported");
  const expired = window(90, { resetsAt: "2030-01-01T09:30:00.000Z", status: "rejected" });
  assert.equal(left(plan([expired])), null, "a window that has reset is unknown, not empty");
  assert.equal(describePlanWindow(expired, now), "Reset since the last report");
  assert.deepEqual(planWarnings(plan([expired]), now), []);
});

test("a limit for one model warns but does not stand for the whole plan", () => {
  const model = window(95, { id: "fable", model: "Fable", minutes: 10080 }), subscription = plan([window(10), model]);
  assert.equal(planRelevantWindow(subscription, now)!.used, 10);
  assert.deepEqual(planWarnings(subscription, now), [model]);
  assert.equal(planUsageSummary([subscription], now, 96).warning, false);
  assert.equal(planUsageSummary([plan([window(null, { status: "warning" })])], now).warning, true, "the provider's own warning counts without a percentage");
  assert.deepEqual([model, window(0), window(0, { minutes: 43200 }), window(0, { minutes: null })].map(planWindowLabel), ["Fable weekly limit", "5-hour limit", "30-day limit", "Limit"]);
  assert.equal(harnessPlanLimits([subscription])[0]!.windows.length, 1);
});

test("harness reports keep only values the harness sent", () => {
  const seconds = Date.parse(later) / 1000;
  assert.deepEqual(claudePlanWindow({ status: "allowed_warning", rateLimitType: "seven_day_overage_included", utilization: 0.8, resetsAt: seconds }),
    { id: "seven_day_overage_included", model: "Fable", minutes: 10080, status: "warning", usedPercent: 80, resetsAt: Date.parse(later) });
  assert.equal(claudePlanWindow({ status: "allowed", rateLimitType: "five_hour" })!.usedPercent, null);
  for (const type of ["overage", "toString", undefined]) assert.equal(claudePlanWindow({ status: "allowed", rateLimitType: type }), null);
  assert.deepEqual(codexPlanReport(null), { plan: null, windows: [] });
  assert.deepEqual(codexPlanReport({ rateLimits: { planType: "unknown", primary: { usedPercent: "20" }, secondary: null } }), { plan: null, windows: [] });
  // An older Codex without limit IDs still reports the plan's own windows.
  assert.deepEqual(codexPlanReport({ rateLimits: { planType: "plus", primary: { usedPercent: 120, windowDurationMins: 300, resetsAt: seconds } } }),
    { plan: "plus", windows: [{ id: "codex:primary", model: null, minutes: 300, status: null, usedPercent: 100, resetsAt: Date.parse(later) }] });
});

test("Codex limits show once it is ready, follow its turns and are read again only on request", { timeout: ciTime(90_000) }, async () => {
  const fixture = await harnessFixture("codex"), { controller, connection } = fixture.service;
  const sdk = await new MoguriSdk(connection).ready();
  const codex = () => controller.snapshot().planUsage?.find((value) => value.id === "codex-agent"), reads = async () => (await fixture.log()).filter((entry) => entry.method === "account/rateLimits/read").length;
  const used = () => Object.fromEntries(codex()!.windows.map((value) => [value.id, value.usedPercent]));
  try {
    await waitFor(() => codex()?.windows.length, 20_000);
    assert.equal(codex()!.plan, "plus");
    assert.deepEqual(used(), { "codex:primary": 50, "codex:secondary": 10, "generated_mini:primary": 95 });
    assert.equal(codex()!.windows.find((value) => value.id === "generated_mini:primary")!.model, "GPT Generated Mini");
    assert.ok(!JSON.stringify(controller.snapshot()).includes("generated@example.invalid"), "the account address is never kept");
    const before = await reads();
    await fixture.send("generated codex plan");
    await waitFor(() => fixture.session().status === "completed", 20_000);
    assert.deepEqual(used(), { "codex:primary": 60, "codex:secondary": 10, "generated_mini:primary": 95 }, "a sparse update keeps the other windows");
    assert.equal(await reads(), before, "a turn starts no extra read");
    await Promise.all([1, 2, 3].map(() => controller.dispatch(envelope({ type: "plan.usage.refresh" }))));
    await controller.dispatch(envelope({ type: "plan.usage.refresh" }));
    assert.equal(await reads(), before + 1, "repeated requests share one read");
    assert.equal(used()["codex:primary"], 50);
    assert.match(await executeUsageCommand(sdk, ""), /^Plan usage: 50% left, 1 of 2 plans reported\.\n\nCodex \(plus\)\n {2}5-hour limit: 50% used, resets .*\n {2}Weekly limit: 10% used.*\n {2}! GPT Generated Mini weekly limit: 95% used/);
    assert.equal(controller.events(0).filter((event) => JSON.stringify(event).includes("usedPercent")).length, 0, "plan usage is never stored");
    await sdk.refresh();
    assert.match(await executeUsageCommand(sdk, "warn 97"), /97% used/);
    assert.equal(controller.snapshot().settings.values.interactions.planWarningPercent, 97);
    for (const input of ["warn", "warn 0", "warn 101", "warn 5 6", "warn 1e1", "reset"]) await assert.rejects(executeUsageCommand(sdk, input), /Use \/usage/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("Claude's plan name and model limits appear without any session being started for them", { timeout: ciTime(60_000) }, async () => {
  const fixture = await harnessFixture("claude stream-json", {}, { FAKE_CLAUDE_AUTH: "claude.ai" }), { controller } = fixture.service;
  try {
    const claude = () => controller.snapshot().planUsage!.find((value) => value.id === "claude-agent")!;
    assert.deepEqual([claude().plan, claude().windows, claude().refreshable], ["max", [], false]);
    await fixture.send("generated claude plan");
    await waitFor(() => fixture.session().status === "completed", 20_000);
    assert.deepEqual(claude().windows.map((value) => [planWindowLabel(value), value.usedPercent]), [["5-hour limit", 42], ["Weekly limit", 18], ["Opus weekly limit", 90]]);
  } finally { await fixture.close(); }
});

test("an API key has no plan to show", { timeout: ciTime(60_000) }, async () => {
  const fixture = await harnessFixture("claude stream-json");
  try { // The generated Copilot sign-in is a subscription, but reports nothing.
    assert.deepEqual(fixture.service.controller.snapshot().planUsage?.map((value) => [value.id, value.windows]), [["github-copilot", []]]);
  } finally { await fixture.close(); }
});

test("sparse updates keep known fields, failed reads keep earlier values and Antigravity's text is never turned into a percentage", async () => {
  let time = now, codexFails = false, changes = 0, reads = 0;
  const codex = { readiness: { authMethod: "chatgpt" }, planUsage: async () => {
    reads++; if (codexFails) throw new Error("Generated read failure.");
    return codexPlanReport({ rateLimits: { limitId: "codex", planType: "plus", primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Date.parse(later) / 1000 } } });
  } };
  const antigravity = { readiness: {}, planReport: async () => "Generated models 62% left" };
  const usage = new PlanUsage({ providers: () => [{ id: "codex-agent", enabled: true, status: "connected" }, { id: "antigravity-agent", enabled: true, status: "connected" },
    { id: "gemini-agent", enabled: true, status: "disconnected" }], claude: { readiness: null }, codex, acp: { "antigravity-agent": antigravity }, now: () => time, changed: () => { changes++; } } as unknown as PlanUsageHost);
  await usage.refresh();
  assert.deepEqual(usage.snapshot().map((value) => [value.id, value.plan, value.windows.length, value.report?.text]),
    [["codex-agent", "plus", 1, undefined], ["antigravity-agent", null, 0, "Generated models 62% left"]]);
  assert.equal(describePlanSummary(planUsageSummary(usage.snapshot(), now)), "80% left, 1 of 2 plans reported");
  usage.record("codex-agent", codexPlanReport({ rateLimits: { limitId: "codex", primary: { usedPercent: 30, windowDurationMins: null, resetsAt: null } } }));
  assert.deepEqual((({ usedPercent, minutes, resetsAt }) => [usedPercent, minutes, resetsAt])(usage.snapshot()[0]!.windows[0]!), [30, 300, later]);
  codexFails = true; time += PLAN_REFRESH_INTERVAL_MS - 1;
  await usage.refresh(); assert.equal(reads, 1, "a second read within a minute is skipped");
  time += 1; await usage.refresh();
  assert.deepEqual([usage.snapshot()[0]!.windows[0]!.usedPercent, usage.snapshot()[0]!.error], [30, "Generated read failure."]);
  const settled = changes; await usage.close();
  codex.readiness = { authMethod: "chatgpt" }; usage.providerChanged(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(changes, settled, "nothing is reported after close");
});

test("an agent's own usage report is sent for only when it offers the command, and stays plain text", { timeout: ciTime(60_000) }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-usage-")), fake = fileURLToPath(new URL("./fixtures/fake-acp.mjs", import.meta.url));
  const executable = async (name: string, usage: string) => {
    const path = join(directory, name);
    await writeFile(path, `#!/bin/sh\nFAKE_ACP_USAGE='${usage}' FAKE_ACP_LOG='${join(directory, `${name}.log`)}' exec '${process.execPath}' '${fake}' "$@"\n`); await chmod(path, 0o755);
    return path;
  };
  const environment = { PATH: process.env.PATH!, HOME: directory }, signal = new AbortController().signal;
  try {
    assert.equal(await readAcpUsage("antigravity-agent", await executable("new", "yes"), environment, signal), "Generated models  weekly  62% left  resets in 3 days\nAccount [account]");
    await assert.rejects(readAcpUsage("antigravity-agent", await executable("old", "none"), environment, signal), /doesn't offer its usage report/);
    assert.ok(!(await readFile(join(directory, "old.log"), "utf8")).includes("session/prompt"), "nothing is sent to an agent that would treat it as a prompt");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("the report separates unknown plans and /usage is a built-in name", () => {
  const text = planUsageText([{ ...plan([], "github-copilot"), name: "GitHub Copilot", error: "Generated failure." }], now);
  assert.match(text, /Plan usage unknown\.\n\nGitHub Copilot\n {2}Unknown\n {2}The last read failed: Generated failure\.\n {2}Generated source\./);
  assert.match(planUsageText([], now), /No signed-in subscription/);
  assert.equal(builtinSlashClash("Usage"), "usage");
});
