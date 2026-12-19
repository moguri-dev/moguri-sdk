import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SessionWatchRuntime, watchLink } from "../apps/service/src/session-watches.ts";
import { startService } from "../apps/service/src/server.ts";
import {
  MoguriError, projectSessionWatch, watchGuidance, watchNotice, watchState, watchVerdict, type EventInput, type SessionWatch, type Snapshot, type WatchRequest,
} from "../packages/protocol/src/index.ts";
import { executeAutomationsCommand, executeSlash, MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor, generatedNodeSupervision } from "./fixture.ts";
import { initializeGeneratedRepository } from "./fixtures/git-project.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { GeneratedIntakeClock } from "./fixtures/intake-clock.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const MINUTE = 60_000, HEAD = "a".repeat(40), REPOSITORY = "generated/project";
const check = (name: string, conclusion: string | null, runId = 1) => ({ name, status: conclusion ? "completed" : "in_progress", conclusion, head_sha: HEAD,
  html_url: `https://github.com/${REPOSITORY}/actions/runs/${runId}/job/7`, details_url: `https://github.com/${REPOSITORY}/actions/runs/${runId}/job/7` });
const workflow = (id: number, status: string, conclusion: string | null, extra: Record<string, unknown> = {}) =>
  ({ id, workflow_id: id, event: "pull_request", name: `generated workflow ${id}`, status, conclusion, head_sha: HEAD, html_url: `https://github.com/${REPOSITORY}/actions/runs/${id}`, ...extra });
interface GitHub { checks: unknown[]; runs: unknown[]; pull: Record<string, unknown>; run: unknown; jobs: unknown[]; releases: unknown[]; failing: MoguriError | null; reads: string[] }
/** GitHub's endpoints with generated data. `failing` makes every read fail. */
function generatedGitHub() {
  const github: GitHub = { checks: [], runs: [], pull: { state: "open", merged: false, title: "Generated change" }, run: null, jobs: [], releases: [], failing: null, reads: [] };
  const answer = (endpoint: string): unknown => {
    github.reads.push(endpoint);
    if (github.failing) throw github.failing;
    if (/\/check-runs/.test(endpoint)) return { total_count: github.checks.length, check_runs: github.checks };
    if (/\/status(\?|$)/.test(endpoint)) return { total_count: 0, statuses: [] };
    if (/\/pulls\/\d+$/.test(endpoint)) return { number: 7, html_url: `https://github.com/${REPOSITORY}/pull/7`, head: { sha: HEAD }, ...github.pull };
    if (/\/actions\/runs\?/.test(endpoint)) return { total_count: github.runs.length, workflow_runs: github.runs };
    if (/\/jobs\?/.test(endpoint)) return { total_count: github.jobs.length, jobs: github.jobs };
    if (/\/actions\/runs\/\d+$/.test(endpoint)) return github.run;
    if (/\/releases\?/.test(endpoint)) return github.releases;
    throw new Error(`unexpected generated endpoint ${endpoint}`);
  };
  return { github, answer };
}
async function settleReads() { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); }
/** The runtime alone, over a clock the test moves. */
function runtimeFixture(options: { access?: "public" | "gh-cli" } = {}) {
  const { github, answer } = generatedGitHub();
  let now = Date.parse("2030-01-01T10:00:00.000Z"), available = true;
  const session = { id: "generated-session", projectId: "generated-project", workspaceId: null, kind: "agent", status: "idle", mode: "agent", readOnly: false, turnId: null, controls: { env: "Local" } };
  const snapshot = { profileId: "generated-profile", sessions: [session], watches: [] as SessionWatch[], issues: [], managedWorkspaces: [], changeSets: [] };
  const delivered: SessionWatch[] = [], scripts: string[] = [], commits: number[] = [];
  let scriptError: MoguriError | null = null;
  const make = () => new SessionWatchRuntime({
    snapshot: () => snapshot as unknown as Snapshot, now: () => now, timeZone: () => "Europe/Rome", hours: () => "12h",
    commit: (events: EventInput[]) => {
      commits.push(events.length);
      for (const event of events) if (event.event_type === "watch.recorded") {
        const next = event.payload.watch, previous = snapshot.watches.find((value) => value.id === next.id);
        const value = projectSessionWatch(previous, next, { profile_id: event.profile_id!, project_id: event.project_id ?? null, session_id: event.session_id ?? null });
        snapshot.watches = [...snapshot.watches.filter((watch) => watch.id !== value.id), value];
      }
    },
    reader: { githubRequest: async (endpoint: string) => answer(endpoint), headChecks: async (base: string, sha: string) => {
      const value = answer(`${base}/commits/${sha}/check-runs`) as { check_runs: ReturnType<typeof check>[] };
      return value.check_runs.map((item) => ({ name: item.name, status: item.status, conclusion: item.conclusion, url: item.html_url, runId: Number(/runs\/(\d+)/.exec(item.html_url)![1]) }));
    } } as never,
    scopes: async () => [{ repository: REPOSITORY, head: HEAD, root: "/generated/root", access: options.access ?? "gh-cli" }],
    followUp: (_session, watch) => {
      if (!available) return null;
      delivered.push(structuredClone(snapshot.watches.find((value) => value.id === watch.id)!));
      return { itemId: `queued-${delivered.length}`, event: { event_type: "queue.enqueued", session_id: session.id, payload: {} } as unknown as EventInput };
    },
    startScript: async (_session, watch) => { scripts.push(watch.id); if (scriptError) throw scriptError; return `job-${scripts.length}`; },
    wake: () => {}, closed: () => false,
  });
  let runtime = make();
  const tick = async () => { const due = runtime.due(); if (due.length && Math.min(...due) <= now) runtime.fire(); await settleReads(); };
  return {
    github, session, snapshot, delivered, scripts, commits,
    get runtime() { return runtime; }, restart: () => { runtime = make(); }, now: () => now,
    available: (value: boolean) => { available = value; }, failScript: (value: MoguriError | null) => { scriptError = value; },
    create: (request: WatchRequest) => runtime.create(session.id, request, "agent", "generated-turn", AbortSignal.timeout(5000)),
    watch: () => snapshot.watches[0]!,
    tick,
    /** One jump, as when the Mac sleeps. */
    sleep: async (milliseconds: number) => { now += milliseconds; await tick(); },
    /** Moves time in steps no longer than the shortest interval, as the service's timer would. */
    advance: async (milliseconds: number) => {
      const end = now + milliseconds;
      while (now < end) { now = Math.min(end, Math.max(now + 1000, Math.min(...runtime.due(), end))); await tick(); }
    },
  };
}

test("every conclusion keeps its own verdict and nothing unknown counts as a pass", () => {
  const verdict = (...values: string[]) => watchVerdict(values.map((conclusion) => ({ conclusion: conclusion as never })));
  assert.equal(verdict(), "none"); assert.equal(verdict("success", "skipped"), "passed"); assert.equal(verdict("skipped"), "skipped");
  assert.equal(verdict("success", "cancelled"), "cancelled"); assert.equal(verdict("cancelled", "timed_out"), "timed_out");
  assert.equal(verdict("timed_out", "failure", "cancelled"), "failed"); assert.equal(verdict("success", "unknown"), "unknown"); assert.equal(verdict("success", "stale"), "unknown");
  assert.deepEqual(watchLink(`https://github.com/${REPOSITORY}/pull/7/checks`), { repository: REPOSITORY, number: 7 });
  assert.deepEqual(watchLink(`https://github.com/${REPOSITORY}/commit/${HEAD}`), { repository: REPOSITORY, sha: HEAD });
  assert.deepEqual(watchLink(`https://github.com/${REPOSITORY}/actions/runs/42/job/3`), { repository: REPOSITORY, runId: 42 });
  assert.deepEqual(watchLink(`https://github.com/${REPOSITORY}/releases/tag/v1.2.0`), { repository: REPOSITORY, tag: "v1.2.0" });
  for (const value of ["https://example.com/generated/project/pull/7", `https://github.com/${REPOSITORY}/commit/abc`, `https://github.com/${REPOSITORY}/issues/7`]) assert.throws(() => watchLink(value), { code: "watch_link" });
});

test("a PR's checks resume the session with every check by name, conclusion and link, after two equal reads", async () => {
  const f = runtimeFixture();
  f.github.checks = [check("generated build", null), check("generated lint", "success")]; f.github.runs = [workflow(1, "in_progress", null)];
  await f.create({ kind: "checks", number: 7, note: "Then publish the notes." }); await f.tick();
  assert.equal(watchState(f.watch()), "Running, 1 of 2 finished");
  const commits = f.commits.length;
  await f.advance(2 * MINUTE);
  assert.equal(f.commits.length, commits, "polling without a change writes nothing");
  // The last job ended, but another workflow on the commit still runs: more checks may come.
  f.github.checks = [check("generated build", "failure"), check("generated lint", "success")]; f.github.runs = [workflow(1, "completed", "failure"), workflow(2, "queued", null)];
  await f.advance(2 * MINUTE); assert.equal(f.delivered.length, 0);
  f.github.checks.push(check("generated deploy", "skipped", 2)); f.github.runs = [workflow(1, "completed", "failure"), workflow(2, "completed", "skipped")];
  await f.advance(MINUTE);
  assert.equal(f.delivered.length, 1);
  const { result } = f.delivered[0]!, guidance = watchGuidance(f.delivered[0]!);
  assert.equal(result!.verdict, "failed"); assert.equal(result!.sha, HEAD); assert.equal(result!.total, 3);
  assert.deepEqual(new Map(result!.items.map((item) => [item.name, item.conclusion])), new Map([["generated build", "failure"], ["generated lint", "success"], ["generated deploy", "skipped"]]));
  assert.ok(result!.items.every((item) => item.url?.startsWith("https://github.com/")));
  assert.match(guidance, /generated build/); assert.match(guidance, /Then publish the notes/); assert.doesNotMatch(guidance, /stop/i);
  assert.match(watchNotice(f.delivered[0]!), /failed \(1 failure, 1 skipped, 1 success\)/);
  assert.equal(f.watch().deliveredId, "queued-1"); assert.deepEqual(f.runtime.due(), []);
  await f.advance(10 * MINUTE); assert.equal(f.delivered.length, 1, "a result is delivered once");
});

test("failed reads back off, stay visible and never become a result", async () => {
  const f = runtimeFixture();
  f.github.failing = new MoguriError("github_unavailable", "Generated outage.", 502);
  await f.create({ kind: "checks", sha: HEAD, timeoutMinutes: 600 }); await f.tick();
  assert.equal(watchState(f.watch()), "Can't read GitHub, retrying"); assert.equal(f.watch().observation!.diagnostic, "Generated outage.");
  const reads = f.github.reads.length;
  await f.advance(30 * MINUTE);
  assert.ok(f.github.reads.length - reads <= 12, `bounded backoff, not ${f.github.reads.length - reads} reads`);
  assert.equal(f.watch().status, "active"); assert.equal(f.delivered.length, 0);
  f.github.failing = null; f.github.checks = [check("generated build", "success")]; f.github.runs = [workflow(1, "completed", "success")];
  await f.advance(40 * MINUTE);
  assert.equal(f.delivered[0]!.result!.verdict, "passed");
});

test("no checks, closed pull requests, unstarted workflows and expired waits are told apart from a pass", async () => {
  const none = runtimeFixture();
  await none.create({ kind: "checks", sha: HEAD }); await none.advance(9 * MINUTE); assert.equal(none.delivered.length, 0, "checks may still appear");
  await none.advance(3 * MINUTE); assert.equal(none.delivered[0]!.result!.verdict, "none"); assert.match(watchGuidance(none.delivered[0]!), /not a pass/);

  const closed = runtimeFixture(); closed.github.pull = { state: "closed", merged: false, title: "Generated change" };
  await closed.create({ kind: "checks", number: 7 }); await closed.tick(); assert.equal(closed.delivered[0]!.result!.verdict, "closed");

  const unstarted = runtimeFixture(); unstarted.github.checks = [check("generated lint", "success")];
  unstarted.github.runs = [workflow(1, "completed", "success"), workflow(9, "completed", "startup_failure")];
  await unstarted.create({ kind: "checks", sha: HEAD }); await unstarted.advance(MINUTE);
  assert.equal(unstarted.delivered[0]!.result!.verdict, "failed"); assert.ok(unstarted.delivered[0]!.result!.items.some((item) => item.name === "generated workflow 9 (run)"));

  const expired = runtimeFixture(); expired.github.checks = [check("generated build", null)]; expired.github.runs = [workflow(1, "in_progress", null)];
  await expired.create({ kind: "checks", sha: HEAD, timeoutMinutes: 5 }); await expired.advance(6 * MINUTE);
  assert.equal(expired.delivered[0]!.result!.verdict, "expired"); assert.match(watchGuidance(expired.delivered[0]!), /Nothing is known to have passed/);

  const unreadable = runtimeFixture(); unreadable.github.failing = new MoguriError("github_unavailable", "Generated outage.", 502);
  await unreadable.create({ kind: "checks", sha: HEAD, timeoutMinutes: 5 }); await unreadable.advance(60 * MINUTE);
  assert.equal(unreadable.delivered[0]!.result!.verdict, "expired", "an unreadable wait ends as unknown, never as a pass");
});

test("a workflow run and a release report what GitHub recorded", async () => {
  const run = runtimeFixture(), base = { id: 42, name: "generated release", display_title: "Generated release", head_sha: HEAD, html_url: `https://github.com/${REPOSITORY}/actions/runs/42` };
  run.github.run = { ...base, status: "in_progress", conclusion: null }; run.github.jobs = [{ name: "generated build", status: "completed", conclusion: "success", html_url: `${base.html_url}/job/1` }, { name: "generated publish", status: "in_progress" }];
  await run.create({ kind: "run", url: `${base.html_url}/job/1` }); await run.tick(); assert.equal(watchState(run.watch()), "Running, 1 of 2 finished");
  run.github.run = { ...base, status: "completed", conclusion: "cancelled" }; run.github.jobs = [run.github.jobs[0], { name: "generated publish", status: "completed", conclusion: "cancelled", html_url: `${base.html_url}/job/2` }];
  await run.advance(MINUTE);
  assert.equal(run.delivered[0]!.result!.verdict, "cancelled"); assert.deepEqual(run.delivered[0]!.result!.items.map((item) => item.conclusion).sort(), ["cancelled", "success"]);

  const release = runtimeFixture(), entry = (tag: string, at: string, draft = false) => ({ tag_name: tag, name: tag, draft, published_at: draft ? null : at, html_url: `https://github.com/${REPOSITORY}/releases/tag/${tag}` });
  release.github.releases = [entry("v1.0.0", "2029-12-01T00:00:00Z"), entry("v1.1.0", "", true)];
  await release.create({ kind: "release" }); await release.advance(5 * MINUTE); assert.equal(release.delivered.length, 0, "older releases and drafts do not count");
  release.github.releases.unshift(entry("v1.1.0", "2030-01-01T10:06:00Z")); await release.advance(5 * MINUTE);
  assert.equal(release.delivered[0]!.result!.verdict, "published"); assert.match(watchNotice(release.delivered[0]!), /v1\.1\.0 was published/);
});

test("waits survive a restart, wait for a busy session, and end with Stop or cancel", async () => {
  const f = runtimeFixture();
  f.github.checks = [check("generated build", null)]; f.github.runs = [workflow(1, "in_progress", null)];
  const watch = await f.create({ kind: "checks" });
  assert.equal(watch.target.kind === "checks" && watch.target.sha, HEAD, "the session's own branch head is the default");
  assert.equal((await f.create({ kind: "checks" })).id, watch.id, "the same wait is not registered twice");
  await f.tick(); f.restart(); f.available(false);
  f.github.checks = [check("generated build", "success")]; f.github.runs = [workflow(1, "completed", "success")];
  await f.advance(MINUTE);
  assert.equal(f.watch().status, "finished"); assert.equal(f.watch().deliveredId, null); assert.match(watchState(f.watch()), /waiting for the session/);
  f.restart(); f.available(true); await f.advance(2 * MINUTE);
  assert.equal(f.delivered.length, 1); assert.equal(f.watch().deliveredId, "queued-1");

  await f.create({ kind: "timer", delayMinutes: 10 }); await f.create({ kind: "release", tag: "v2.0.0" });
  f.runtime.stopSession(f.session.id, "You stopped the chat.");
  assert.deepEqual(f.snapshot.watches.filter((value) => value.id !== watch.id).map((value) => value.status), ["cancelled", "cancelled"]);
  await f.advance(20 * MINUTE); assert.equal(f.delivered.length, 1, "a cancelled wait never resumes the chat");
});

test("timers keep local wall time across DST, report missed times once and refuse what the session may not do", async () => {
  const f = runtimeFixture();
  const gap = await f.create({ kind: "timer", at: "2030-03-31T02:30", timeZone: "Europe/Rome" });
  assert.equal(gap.target.kind === "timer" && gap.target.localTime, "2030-03-31T03:30", "a skipped time runs after the change, and the reply says so");
  const tomorrow = await f.create({ kind: "timer", at: "2030-01-02T09:00", note: "Check the deploy." });
  assert.equal(tomorrow.target.kind === "timer" && tomorrow.target.at, "2030-01-02T08:00:00.000Z");
  await assert.rejects(() => f.create({ kind: "timer", at: "2029-01-01T09:00" }), MoguriError);
  await assert.rejects(() => f.create({ kind: "timer" }), { code: "timer_time" });
  await f.runtime.tool(f.session as never, { action: "cancel", watchId: gap.id }, null, AbortSignal.timeout(1000));
  // The Mac slept for two days: one late delivery, said to be late.
  const clock = await f.runtime.tool(f.session as never, { action: "now" }, null, AbortSignal.timeout(1000)) as { now: string };
  assert.equal(clock.now, "Tue 1 Jan 2030 11:00 AM, Europe/Rome (UTC+1)");
  const slept = runtimeFixture(); await slept.create({ kind: "timer", delayMinutes: 5, note: "Check the deploy." });
  await slept.sleep(2 * 1440 * MINUTE); await slept.advance(60 * MINUTE);
  assert.equal(slept.delivered.length, 1); assert.match(slept.delivered[0]!.result!.title!, /^Due Tue 1 Jan 2030 11:05 AM, Europe\/Rome \(UTC\+1\)\. .*late/);

  const script = { path: "scripts/generated.sh", interpreter: "sh" as const };
  f.session.mode = "read-only"; await assert.rejects(() => f.create({ kind: "timer", delayMinutes: 5, script }), { code: "watch_script" }); f.session.mode = "agent";
  f.session.controls.env = "Sandbox";
  await assert.rejects(() => f.create({ kind: "timer", delayMinutes: 5, script }), { code: "watch_script_env" });
  await assert.rejects(() => f.create({ kind: "checks" }), { code: "watch_env" }, "a Sandbox chat never borrows this Mac's GitHub access");
  f.session.controls.env = "Local";
  const busy = runtimeFixture(); busy.failScript(new MoguriError("session_busy", "Generated busy.", 409));
  await busy.create({ kind: "timer", delayMinutes: 5, script }); await busy.advance(6 * MINUTE); assert.equal(busy.watch().status, "active"); assert.ok(busy.scripts.length >= 1);
  busy.failScript(new MoguriError("script_untrusted", "Trust this script first.", 403)); await busy.advance(2 * MINUTE);
  assert.equal(busy.watch().status, "blocked"); assert.equal(busy.watch().diagnostic, "Trust this script first."); assert.deepEqual(busy.runtime.due(), []);
});

const GIT_REMOTE = `https://github.com/${REPOSITORY}.git`;
test("an agent's wait on its own commit resumes the chat after a restart with GitHub's results", { timeout: ciTime(60_000) }, async () => {
  const clock = new GeneratedIntakeClock(), { github, answer } = generatedGitHub();
  const platform = { intakeClock: clock, integrations: { githubCliRead: async (endpoint: string) => answer(endpoint), fetch: async () => { throw new Error("Generated fixture forbids network reads."); } } };
  const fixture = await setupFixture({ platform, toolBatches: [[{ name: "session_watch", args: { action: "checks", note: "Report the result." } }]] });
  let restarted: Awaited<ReturnType<typeof startService>> | undefined, peer: MoguriSdk | undefined, restoreSupervision = () => {};
  try {
    const git = initializeGeneratedRepository(fixture.project); git(["remote", "add", "origin", GIT_REMOTE]);
    const head = execFileSync("git", ["-C", fixture.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    github.checks = [{ ...check("generated build", null), head_sha: head }]; github.runs = [workflow(1, "in_progress", null, { head_sha: head })];
    await fixture.configure(); await fixture.send("Generated request that waits for CI."); await fixture.terminal();
    const watch = fixture.service.controller.snapshot().watches![0]!;
    assert.equal(watch.createdBy, "agent"); assert.equal(watch.target.kind === "checks" && watch.target.sha, head);
    const sent = fixture.requests.length;
    await fixture.service.close();
    restarted = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey, platform: { ...platform, terminal: { defaultRoot: fixture.home, vault: fixture.terminalVault } } });
    restoreSupervision = generatedNodeSupervision(restarted);
    peer = await new MoguriSdk(restarted.connection).ready();
    assert.match(await executeAutomationsCommand(peer, "list"), /Waiting\nCI on generated\/project@/);
    github.checks = [{ ...check("generated build", "timed_out"), head_sha: head }]; github.runs = [workflow(1, "completed", "timed_out", { head_sha: head })];
    await waitFor(() => { clock.advanceBy(20_000); return peer!.watches.list().find((value) => value.id === watch.id)?.deliveredId; });
    await waitFor(() => fixture.requests.length > sent && !restarted!.controller.snapshot().sessions.find((value) => value.id === fixture.sessionId)!.turnId);
    const prompt = JSON.stringify(fixture.requests[sent]);
    assert.match(prompt, /generated build/); assert.match(prompt, /timed_out/); assert.match(prompt, /Report the result/);
    // The scripted model waits again in the resumed turn, so only the first wait has ended.
    assert.ok(!peer.watches.active().some((value) => value.id === watch.id));
  } finally { peer?.disconnect(); restoreSupervision(); await restarted?.close(); await fixture.close(); }
});

test("prompts carry their own local clock and rebuild to the same text; slash commands share it", { timeout: ciTime(60_000) }, async () => {
  const clock = new GeneratedIntakeClock(), fixture = await setupFixture({ responseMode: "text", platform: { intakeClock: clock } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure(); await fixture.send("Generated first prompt."); await fixture.terminal();
    await assert.rejects(() => sdk.watches.create(fixture.sessionId, { kind: "checks" }), /name the repository/, "a project outside Git has no checkout to take from");
    const set = await executeSlash(sdk, fixture.sessionId, "/clock 24h", "tui"); assert.equal(set.kind, "ok");
    assert.equal(sdk.settings.get()!.values.interactions.clock, "24h");
    await fixture.send("Generated second prompt."); await fixture.terminal();
    const users = (request: Record<string, unknown>) => (request.messages as { role: string; content: unknown }[]).filter((message) => message.role === "user").map((message) => JSON.stringify(message.content));
    const first = fixture.requests.findLast((request) => !JSON.stringify(request).includes("second prompt"))!, second = fixture.requests.at(-1)!;
    const line = users(first).find((text) => text.includes("Generated first prompt."))!;
    assert.match(line, /\[\w{3} \d{1,2} \w{3} \d{4} \d{1,2}:\d{2} (AM|PM), /);
    assert.ok(users(second).includes(line), "an earlier prompt keeps its exact text, so the cached prefix still matches");
    assert.match(users(second).at(-1)!, /\d{4} \d{2}:\d{2}, /);
    assert.doesNotMatch(JSON.stringify((second.messages as { role: string }[]).filter((message) => message.role === "system")), /\d{4} \d{1,2}:\d{2}/, "the static prompt carries no time");
    assert.equal(fixture.session().messages.find((message) => message.role === "user")!.text, "Generated first prompt.", "the chat shows what the user wrote");
    const timer = await executeSlash(sdk, fixture.sessionId, "/timer 2h Check the generated deploy", "tui");
    assert.match(timer.kind === "ok" ? timer.message : "", /^Timer: due /);
    const sent = fixture.requests.length; clock.advanceBy(2 * 60 * MINUTE + 1000);
    await waitFor(() => fixture.requests.length > sent && !fixture.session().turnId);
    assert.match(JSON.stringify(fixture.requests.at(-1)), /Check the generated deploy/);
    const pending = await sdk.watches.create(fixture.sessionId, { kind: "timer", delayMinutes: 30 });
    assert.match(String((await executeSlash(sdk, fixture.sessionId, "/waits", "cli") as { text: string }).text), /Timer \[/);
    assert.equal((await executeSlash(sdk, fixture.sessionId, `/waits cancel ${pending.id!.slice(0, 8)}`, "cli")).kind, "ok");
    assert.equal(sdk.watches.active(fixture.sessionId).length, 0);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a timer's script runs under the approval rules of that moment", { skip: process.platform !== "darwin", timeout: ciTime(60_000) }, async () => {
  const clock = new GeneratedIntakeClock(), fixture = await setupFixture({ responseMode: "text", platform: { intakeClock: clock } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready(), output = join(fixture.project, "generated-timer.txt");
  try {
    await mkdir(join(fixture.project, "scripts")); await writeFile(join(fixture.project, "scripts/generated.sh"), "printf '%s' \"$1\" > generated-timer.txt\n");
    initializeGeneratedRepository(fixture.project, ["fixture.txt", "scripts/generated.sh"]);
    await fixture.configure(); await sdk.refresh();
    const script = { path: "scripts/generated.sh", interpreter: "sh" as const, args: ["generated"] };
    await sdk.watches.create(fixture.sessionId, { kind: "timer", delayMinutes: 1, script });
    clock.advanceBy(MINUTE); const refused = await waitFor(() => fixture.session().pendingApproval);
    await sdk.approvals.respond(fixture.sessionId, refused.id, false); await waitFor(() => !fixture.session().turnId && !fixture.session().pendingApproval);
    await assert.rejects(() => readFile(output), { code: "ENOENT" }, "a declined script never runs");
    await sdk.repositoryTrust.trust((await sdk.repositoryTrust.preview(fixture.session().projectId!)).preview);
    const id = (await sdk.watches.create(fixture.sessionId, { kind: "timer", delayMinutes: 1, script })).id!;
    clock.advanceBy(MINUTE);
    const approval = await waitFor(() => fixture.session().pendingApproval);
    await assert.rejects(() => readFile(output), { code: "ENOENT" }, "Manual autonomy still asks");
    await sdk.approvals.respond(fixture.sessionId, approval.id, true);
    await waitFor(() => sdk.watches.get(id).deliveredId);
    await waitFor(() => !fixture.session().turnId && !fixture.session().pendingApproval);
    assert.equal(await readFile(output, "utf8"), "generated");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("Claude Code reads the clock with each prompt, gets a wait's results and learns who ended an interrupted turn", { timeout: ciTime(60_000) }, async () => {
  const clock = new GeneratedIntakeClock(), fixture = await harnessFixture("claude stream-json", { intakeClock: clock });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const prompts = async () => (await fixture.log()).flatMap((entry) => typeof entry.prompt === "string" ? [entry.prompt] : []);
  try {
    await fixture.send("generated first harness request"); await waitFor(() => !fixture.session().turnId && fixture.session().messages.some((message) => message.role === "assistant"));
    assert.match((await prompts())[0]!, /^\[\w{3} \d{1,2} \w{3} \d{4} /);
    await sdk.watches.create(fixture.session().id, { kind: "timer", delayMinutes: 5, note: "Continue the generated work." });
    const count = (await prompts()).length; clock.advanceBy(5 * MINUTE + 1000);
    while ((await prompts()).length === count) await new Promise((resolve) => setTimeout(resolve, 25));
    await waitFor(() => !fixture.session().turnId);
    const resumed = (await prompts()).at(-1)!;
    assert.match(resumed, /trigger="watch"/); assert.match(resumed, /Continue the generated work/); assert.doesNotMatch(resumed, /your previous turn/);
    const next = async (text: string, delivery: "queue" | "interrupt" = "queue") => {
      const before = (await prompts()).length;
      await fixture.send(text, delivery);
      while ((await prompts()).length === before) await new Promise((resolve) => setTimeout(resolve, 25));
      return (await prompts()).at(-1)!;
    };
    await next("generated claude hang");     assert.match(await next("generated steering", "interrupt"), /Moguri interrupted your previous turn to deliver this message\. The user did not refuse a tool/);
    await waitFor(() => !fixture.session().turnId);
    await sdk.watches.create(fixture.session().id, { kind: "timer", delayMinutes: 5 });
    await next("generated claude hang"); await sdk.command({ type: "session.stop", sessionId: fixture.session().id }); await waitFor(() => !fixture.session().turnId);
    assert.equal(sdk.watches.active().length, 0, "Stop ends the chat's waits");
    assert.match(await next("generated request after a stop"), /The user stopped your previous turn\. That ended only that turn/);
    await waitFor(() => !fixture.session().turnId);
    assert.doesNotMatch(await next("generated later request"), /your previous turn/, "the note is said once");
    await waitFor(() => !fixture.session().turnId);
  } finally { sdk.disconnect(); await fixture.close(); }
});
