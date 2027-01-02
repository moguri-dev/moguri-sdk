import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskMoguri } from "../apps/service/src/ask-moguri.ts";
import { envelope, type ControlPlane } from "../apps/service/src/controller.ts";
import { harnessTurnTools } from "../apps/service/src/harness-session-tools.ts";
import { MOGURI_ISSUE_URL_LIMIT, isAskMoguriSession, moguriIssueUrl, moguriReportDraft, type Snapshot, type StoredEvent } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { harnesses, harnessFixture, type Harness } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

// Every value is invented. None may reach a diagnostics result or a report.
const planted = {
  name: "Zelda Quillfeather", login: "zquillfeather", email: "zelda@quillfeather.example", home: "/Users/zquillfeather/Secret Plans", repository: "quillfeather/nightjar-ledger", project: "nightjar-ledger",
  token: `ghp_${"q7".repeat(18)}`, key: `sk-${"z9".repeat(20)}`, prompt: "Rewrite the moonbeam invoice for Zelda", file: "moonbeam-salary-table", host: "vault.quillfeather.example", endpoint: "Quillfeather basement GPU", code: "nightjar_ledger",
} as const;
const everything = Object.values(planted).join(" | ");
const fragments = [...Object.values(planted), "Quillfeather", "nightjar", "moonbeam", "Zelda"];
const clean = (text: string, where: string) => { for (const value of fragments) assert.ok(!text.toLowerCase().includes(value.toLowerCase()), `${where} contains ${value}:\n${text}`); };
// A report also carries the model's own words. It can't know this file name: no tool gives it one, and only the user could have typed it.
const { file: _file, ...typed } = planted;
const input = { repository: "moguri-sdk" as const, title: `Queue stops in ${planted.project}`, happened: `The queue in ${planted.home}/app stopped. ${Object.values(typed).join(" | ")}`, expected: "It continues.", steps: [`Open ${planted.repository}`, `Sign in as ${planted.login}`] };

async function send(controller: ControlPlane, sessionId: string, text: string) {
  const revision = () => controller.snapshot().sessions.find((session) => session.id === sessionId)!.draft.revision;
  await controller.dispatch(envelope({ type: "draft.save", sessionId, expectedRevision: revision(), text, attachments: [] }));
  await controller.dispatch(envelope({ type: "message.send", sessionId, expectedRevision: revision(), delivery: "queue" }));
}
async function reference(directory: string) {
  const root = join(directory, "reference");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "VERSION"), "0.40.0+0123456789ab\n"); await writeFile(join(root, "README.md"), "Generated Moguri docs.\n");
  return root;
}
/** The fixture's real snapshot with private values in every free text field it has, plus the records a busy installation keeps. */
function plantedSnapshot(snapshot: Snapshot): Snapshot {
  const value = structuredClone(snapshot), [session] = value.sessions, at = new Date().toISOString();
  Object.assign(session!, { title: planted.prompt, lastError: `fetch failed for ${everything}`, status: "failed", updatedAt: at, prUrl: `https://github.com/${planted.repository}/pull/7`,
    messages: [{ id: "generated-message", role: "user", text: everything }], draft: { revision: 1, text: everything, attachments: [] }, queue: [{ id: "generated-queued", text: everything, attachments: [], delivery: "queue" }] });
  value.projects = [{ id: value.projects[0]!.id, name: planted.project, path: `${planted.home}/${planted.project}` }];
  value.jobs = [{ id: "generated-job", kind: planted.code, sessionId: null, projectId: null, parentTurnId: null, status: "failed", progress: everything, resultDigest: null, error: everything }];
  value.modelFailures = [{ status: "exhausted", updatedAt: at, diagnostic: `429 for ${everything}` }] as unknown as Snapshot["modelFailures"];
  value.githubOperations = [{ repository: planted.repository, account: planted.login, accountId: `${planted.login}:42`, body: everything }] as unknown as Snapshot["githubOperations"];
  const endpoint = { id: planted.login, name: planted.endpoint, scope: "local" as const, source: "local" as const, endpointId: planted.login, enabled: true, status: "error" as const, diagnostic: `ECONNREFUSED ${planted.host}` };
  value.provider.catalogue = { models: [], providers: [endpoint, { id: "claude-agent", name: planted.name, scope: "agent", source: "claude-agent", endpointId: null, enabled: true, status: "connected", diagnostic: everything }] };
  value.settings.values.instructions = everything;
  value.settings.values.localModels = [{ id: planted.login, name: planted.endpoint, baseUrl: `http://${planted.host}:8080/v1`, enabled: true }] as unknown as Snapshot["settings"]["values"]["localModels"];
  value.capabilities = value.capabilities.map((capability) => ({ ...capability, reason: everything }));
  value.profile = { id: value.profileId, name: planted.name, color: null, revision: 1, createdAt: at, status: "ready", diagnostic: everything };
  return value;
}
const plantedEvents = (at: string) => [
  { event_type: "tool.completed", timestamp: at, payload: { call: { id: "1", name: "run_command", arguments: { command: everything } }, text: everything, isError: true, outcome: "failed", errorCode: planted.code } },
  { event_type: "tool.completed", timestamp: at, payload: { call: { id: "2", name: "run_command", arguments: {} }, text: `Permission denied: ${planted.home}`, isError: true, outcome: "failed" } },
  { event_type: "tool.completed", timestamp: at, payload: { call: { id: "3", name: "read_file", arguments: {} }, text: everything, isError: true, outcome: "failed", errorCode: "revision_conflict" } },
  { event_type: "turn.finished", timestamp: at, payload: { outcome: "failed", diagnostic: `Request timed out. ${everything}` } },
  { event_type: "job.finished", timestamp: at, payload: { jobId: "generated-job", status: "failed", resultDigest: null, error: everything } },
] as unknown as StoredEvent[];

test("no name, email, path, token, repository or prompt reaches the diagnostics or a report", async () => {
  const fixture = await setupFixture(), { controller } = fixture.service, state = await mkdtemp(join(tmpdir(), "moguri-generated-ask-"));
  try {
    const signal = AbortSignal.timeout(30_000), at = new Date().toISOString(), snapshot = plantedSnapshot(controller.snapshot()), values = controller.platform.sessions.projects.values(snapshot.projects[0]!.id);
    await writeFile(join(state, "service.log"), [`${at} Moguri service ready on loopback (protocol 134).`, `${at} session.create failed: revision_conflict ${everything}`, `${at} ${planted.code} ${everything}`, ""].join("\n"));
    const ask = new AskMoguri({ store: controller.store, stateDir: state, reference: await reference(state), snapshot: () => snapshot, events: () => plantedEvents(at), projectValues: () => values, harnessVersion: () => `2.1.7 (${planted.name})` });
    const diagnostics = await ask.diagnostics(), report = await ask.report(input);
    clean(JSON.stringify(diagnostics), "Diagnostics"); clean(await ask.run("moguri_diagnostics", {}, signal), "The diagnostics tool"); clean(await ask.run("moguri_report", input, signal), "The report tool"); clean(`${report.title}\n${report.body}`, "The report");
    clean(decodeURIComponent(moguriIssueUrl(report)!), "The issue link");
    assert.deepEqual(diagnostics.failures!.tools.map(({ code, reason, count }) => `${code} ${reason ?? "-"} ${count}`).sort(), ["other - 1", "other permission 1", "revision_conflict - 1"]);
    assert.deepEqual(diagnostics.failures!.turns.map(({ code, reason }) => [code, reason]), [["failed", "timeout"]]);
    assert.deepEqual(diagnostics.failures!.models.map(({ code, reason }) => [code, reason]), [["exhausted", "rate_limit"]]);
    assert.deepEqual(diagnostics.failures!.jobs.map(({ code }) => code), ["other"]);
    assert.deepEqual(diagnostics.failures!.log.map(({ code }) => code), ["revision_conflict"]);
    assert.deepEqual(diagnostics.providers, [{ id: "local-1", kind: "local", enabled: true, status: "error", models: 0, reason: "network" }, { id: "claude-agent", kind: "agent", enabled: true, status: "connected", models: 0, version: "2.1.7" }]);
    assert.deepEqual([diagnostics.versions!.moguri, diagnostics.service!.startsInLog, diagnostics.sessions!.queuedPrompts, diagnostics.sessions!.attention[0]!.reason], ["0.40.0+0123456789ab", 1, 1, "network"]);
    assert.ok(Buffer.byteLength(JSON.stringify(diagnostics)) < 16 * 1024);
    assert.match(report.body, /revision_conflict/); assert.match(report.body, /Moguri 0\.40\.0/); assert.match(report.body, /1\. Open \[private\]/);
    assert.ok(report.redacted > 5);
  } finally { await fixture.close(); await rm(state, { recursive: true, force: true }); }
});

test("a report link fills in GitHub's form and refuses text that is too long", () => {
  const report = { repository: "moguri" as const, title: "Generated title & more", body: "## What happened\n\nGenerated." };
  const url = new URL(moguriIssueUrl(report)!);
  assert.deepEqual([url.origin + url.pathname, url.searchParams.get("title"), url.searchParams.get("body")], ["https://github.com/moguri-dev/moguri/issues/new", report.title, report.body]);
  assert.equal(moguriIssueUrl({ ...report, body: "x".repeat(MOGURI_ISSUE_URL_LIMIT) }), null);
  const draft = { ...report, redacted: 0 }, result = JSON.stringify({ draft, next: "Generated." });
  for (const name of ["moguri_report", "mcp__moguri_session__moguri_report"]) assert.deepEqual(moguriReportDraft(name, result), draft);
  for (const [name, text] of [["run_command", result], ["moguri_report", "not json"], ["moguri_report", JSON.stringify({ draft: { ...draft, repository: "other" } })]]) assert.equal(moguriReportDraft(name!, text!), null);
});

test("only Ask Moguri chats get the tools, also when a harness turn is read-only", () => {
  const moguri = ["moguri_diagnostics", "moguri_report", "moguri_github"], project = ["start_project_session", "wait_session", "session_context", "session_watch", "session_control"];
  assert.deepEqual(harnessTurnTools({ readOnly: true, askMoguri: true }), moguri);
  assert.deepEqual(harnessTurnTools({ readOnly: false }), [...project, "create_repository"]); assert.deepEqual(harnessTurnTools({ readOnly: true }), []);
  assert.deepEqual(harnessTurnTools({ readOnly: false, askMoguri: true }), [...moguri, ...project]);
});

test("an Ask Moguri chat reads the facts and drafts a report without write access or an approval", { timeout: ciTime(60_000) }, async () => {
  const root = await mkdtemp(join(tmpdir(), "moguri-generated-ask-"));
  const fixture = await setupFixture({ platform: { reference: await reference(root) }, toolCalls: [{ name: "moguri_diagnostics", args: { sections: ["versions", "sessions"] } }, { name: "moguri_report", args: { ...input, title: "Generated report" } }] });
  const sdk = await new MoguriSdk(fixture.service.connection).ready(), { controller } = fixture.service;
  try {
    await fixture.configure();
    const before = controller.snapshot().seq, draft = (await sdk.moguri.report(input)).draft;
    assert.ok(draft.redacted > 0); assert.equal((await sdk.moguri.diagnostics(["setup"])).diagnostics.setup!.pushMethod, "ssh");
    assert.equal(controller.snapshot().seq, before, "reading facts changes nothing");
    const created = await sdk.sessions.askMoguri(undefined, { modelId: fixture.modelId }), session = () => controller.snapshot().sessions.find((value) => value.id === created.id)!;
    assert.equal(isAskMoguriSession(session()), true); assert.equal(session().mode, "read-only");
    await send(controller, created.id!, "Generated question.");
    await waitFor(() => !session().turnId && session().messages.some((message) => message.role === "tool" && message.toolCalls?.[0]?.name === "moguri_report"), 30_000);
    const results = session().messages.filter((message) => message.role === "tool");
    assert.deepEqual(results.map((message) => message.outcome), ["completed", "completed"]);
    assert.equal(JSON.parse(results[0]!.text).versions.moguri, "0.40.0+0123456789ab"); assert.equal(moguriReportDraft("moguri_report", results[1]!.text)?.title, "Generated report");
    const names = (request: Record<string, unknown>) => (request.tools as { function: { name: string } }[] | undefined ?? []).map((tool) => tool.function.name);
    assert.ok(names(fixture.requests.at(-1)!).includes("moguri_diagnostics"));
    const sent = fixture.requests.length;
    await fixture.send("Generated ordinary question.");
    await waitFor(() => !fixture.session().turnId && fixture.requests.length > sent, 30_000);
    assert.ok(!JSON.stringify(fixture.requests[sent]).includes("moguri_"), "an ordinary chat's prompt carries nothing about these tools");
    assert.ok(fixture.session().messages.filter((message) => message.role === "tool").every((message) => message.outcome !== "completed"), "and calling them anyway fails");
  } finally { sdk.disconnect(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

for (const harness of Object.keys(harnesses) as Harness[]) {
  test(`${harness}: an Ask Moguri chat reads the facts in read-only mode`, { timeout: ciTime(90_000) }, async () => {
    const root = await mkdtemp(join(tmpdir(), "moguri-generated-ask-")), fixture = await harnessFixture(harness, { reference: await reference(root) }), { controller } = fixture.service;
    try {
      const id = (await controller.dispatch(envelope({ type: "session.create", projectId: null, reference: "moguri", overrides: { modelId: fixture.modelId } }))).id!;
      const session = () => controller.snapshot().sessions.find((value) => value.id === id)!;
      await send(controller, id, `generated ${fixture.kind} ask-moguri`);
      const reply = await waitFor(() => !session().turnId && session().messages.findLast((message) => message.text.startsWith("Generated diagnostics: ")), 30_000);
      const [, names, facts] = reply.text.match(/^Generated diagnostics: (\S+) (.*)$/s)!;
      assert.equal(names, "moguri_diagnostics,moguri_report,moguri_github"); assert.equal(JSON.parse(facts!).versions.moguri, "0.40.0+0123456789ab");
      assert.equal(session().status, "completed", session().lastError ?? "");
    } finally { await fixture.close(); await rm(root, { recursive: true, force: true }); }
  });
}
