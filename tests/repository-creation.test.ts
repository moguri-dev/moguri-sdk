import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authorizeTool } from "../apps/service/src/permissions.ts";
import { ProgramFailure, runProgram } from "../apps/service/src/program.ts";
import { harnessTurnTools } from "../apps/service/src/harness-session-tools.ts";
import { EventStore } from "../apps/service/src/store.ts";
import { envelope } from "../apps/service/src/controller.ts";
import { startService } from "../apps/service/src/server.ts";
import { effectiveTools } from "../apps/service/src/tools.ts";
import { asksForPublicRepository, describeActivityCall, isRepositoryCreationCall, phoneScopeViolation, repositoryCreationOpen, type RepositoryCreation, type StoredEvent } from "../packages/protocol/src/index.ts";
import { MoguriSdk, PROTOCOL_VERSION, sessionRepositoryCreation } from "../packages/sdk/src/index.ts";
import { GENERATED_RETENTION_KEY as key, setupFixture, waitFor } from "./fixture.ts";
import { damageProtocol137Markers, removeProtocol137FixtureMarkers, retainedCiphertextRows } from "./fixtures/legacy-state.ts";
import { harnessFixture } from "./fixtures/harness.ts";
import { ciTime } from "./fixtures/time-scale.ts";

type Call = { name: string; args: Record<string, unknown> };
const darwin = { skip: process.platform !== "darwin" };
const owner = "generated-owner", login = "generated-owner", organization = "generated-org";
const create = (name: string, more: Record<string, unknown> = {}): Call => ({ name: "create_repository", args: { owner, name, visibility: "private", ...more } });
function scripted(plan: Record<string, Call[]>) {
  return (request: Record<string, unknown>) => {
    const messages = (request.messages as Record<string, unknown>[]);
    const user = messages.findLastIndex((message) => message.role === "user");
    const prompt = String(messages[user]?.content ?? ""), done = messages.slice(user + 1).filter((message) => message.role === "tool").length;
    const calls = Object.entries(plan).find(([text]) => prompt.includes(text))?.[1] ?? [];
    return done < calls.length ? { tool: calls[done] } : { text: "Generated scripted turn complete." };
  };
}
/** A GitHub that exists only in this process: no request ever leaves the machine, and Git runs without the user's configuration. */
function generatedGithub() {
  const repositories = new Map<string, { private: boolean; created_at: string }>(), requests: { method: string; path: string; fields: Record<string, string> }[] = [];
  const control = { create: "ok" as "ok" | "lost" | "hang" | 403 | 422 | 500, lostCreates: true, git: null as string | null, protocol: "https" };
  const answer = (status: number, body: unknown) => `HTTP/2.0 ${status} Generated\ncontent-type: application/json\n\n${JSON.stringify(body)}`;
  const failed = (status: number) => new ProgramFailure(1, `GitHub repository request exited with 1. gh: Generated refusal (HTTP ${status})`);
  const record = (fullName: string) => {
    const stored = repositories.get(fullName.toLowerCase())!;
    return { full_name: fullName, private: stored.private, created_at: stored.created_at, html_url: `https://github.com/${fullName}`,
      clone_url: `https://github.com/${fullName}.git`, ssh_url: `git@github.com:${fullName}.git` };
  };
  const program: typeof runProgram = async (executable, args, request) => {
    if (executable !== "gh") {
      if (control.git && args.join(" ").startsWith(control.git)) throw new ProgramFailure(1, `Git setup exited with 1. generated ${control.git} failure`);
      return runProgram(executable, args, { ...request, env: { ...request.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    }
    if (args[0] === "config") return `${control.protocol}\n`;
    const at = args.indexOf("--method"), method = args[at + 1]!, path = args[at + 2]!;
    const fields = Object.fromEntries(args.flatMap((value, index) => ["--raw-field", "--field"].includes(args[index - 1] ?? "") ? [value.split(/=(.*)/s).slice(0, 2) as [string, string]] : []));
    requests.push({ method, path, fields });
    if (path === "user") return answer(200, { login, id: 1 });
    if (method === "GET") {
      const fullName = path.slice("repos/".length);
      if (!repositories.has(fullName.toLowerCase())) throw failed(404);
      return answer(200, record(fullName));
    }
    const fullName = `${path === "user/repos" ? login : path.split("/")[1]}/${fields.name}`;
    if (typeof control.create === "number") throw failed(control.create);
    // Like a service that dies mid-request: this call never returns, not even when it is cancelled.
    if (control.create === "hang") return new Promise<string>(() => {});
    if (control.create === "ok" || control.lostCreates) repositories.set(fullName.toLowerCase(), { private: fields.private === "true", created_at: new Date().toISOString() });
    if (control.create === "lost") throw new Error("Generated connection loss after the request was sent.");
    return answer(201, record(fullName));
  };
  return { program, repositories, requests, control, creates: () => requests.filter((request) => request.method === "POST") };
}
const origin = (path: string) => execFileSync("git", ["-C", path, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
async function project(fixtureOptions: Parameters<typeof setupFixture>[0] = {}) {
  const github = generatedGithub();
  const fixture = await setupFixture({ ...fixtureOptions, platform: { ...fixtureOptions.platform, github: { runProgram: github.program } } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const session = (id = fixture.sessionId) => fixture.service.controller.snapshot().sessions.find((value) => value.id === id)!;
  // Automatic approvals are on in every scenario, so each one also shows that they never skip this review.
  const automatic = (id: string) => sdk.command({ type: "session.autonomy", sessionId: id, expectedRevision: session(id).revision, autonomy: "Autopilot" });
  try { await fixture.configure(); await automatic(fixture.sessionId); }
  catch (error) { sdk.disconnect(); await fixture.close(); throw error; }
  const events = () => fixture.service.controller.events(0);
  const approve = async (id = fixture.sessionId, allow = true) => {
    const approval = await waitFor(() => session(id).pendingApproval);
    await sdk.command({ type: "approval.respond", sessionId: id, approvalId: approval.id, allow });
    return approval;
  };
  const settled = (id = fixture.sessionId) => waitFor(() => { const value = session(id); return !value.turnId && !value.queue.length && ["completed", "failed", "partial", "stopped"].includes(value.status) ? value : false; }, ciTime(30_000));
  const creation = (status: RepositoryCreation["status"], id = fixture.sessionId) => waitFor(() => session(id).repositoryCreation?.status === status ? session(id).repositoryCreation : false, ciTime(30_000));
  const retry = (id = fixture.sessionId) => sdk.sessions.retryRepositoryCreation(id, session(id).repositoryCreation!);
  return { fixture, sdk, github, session, events, approve, settled, creation, automatic, retry, close: async () => { sdk.disconnect(); await fixture.close(); } };
}

test("create_repository always asks and never turns public by itself", () => {
  const settings = { permissions: { defaultDecision: "ask", tools: [{ id: "generated-allow", tool: "create_repository", decision: "allow", pathPrefix: "" }], commands: [], remembered: [] } } as unknown as Parameters<typeof authorizeTool>[0];
  const context = { sessionId: "generated", projectId: null, env: "Local" as const, autonomy: "Autopilot Max" as const, automaticApprovals: true };
  const decide = (visibility: string, more: object = {}, policy = settings) => authorizeTool(policy, { id: "generated", name: "create_repository", arguments: { owner, name: "generated-repo", visibility } }, null, { ...context, ...more });
  const asked = decide("private");
  assert.equal(asked.decision, "ask", "an allow rule and automatic approvals never skip the review");
  assert.match(asked.reason, /private GitHub repository generated-owner\/generated-repo/);
  assert.deepEqual([decide("public").decision, decide("public").ruleId], ["deny", "native:repository-visibility"]);
  assert.equal(decide("public", { publicRepositoryAsked: true }).decision, "ask");
  assert.match(decide("public", { publicRepositoryAsked: true }).reason, /PUBLIC GitHub repository/);
  const denied = structuredClone(settings); denied.permissions.tools.push({ id: "generated-deny", tool: "create_repository", decision: "deny", pathPrefix: "" });
  assert.equal(decide("private", {}, denied).decision, "deny");
  const closed = structuredClone(settings); closed.permissions.defaultDecision = "deny";
  assert.equal(decide("private", {}, closed).decision, "deny");
  for (const text of ["Create a public repo named generated-repo", "make it PUBLIC please", "visibility: public"]) assert.equal(asksForPublicRepository(text), true, text);
  for (const text of ["Create a repo named generated-repo", "publicly documented API", "republic-tools", "public-api is the name", "it must not be public", "a non-public repo"]) assert.equal(asksForPublicRepository(text), false, text);
});

test("the tool is offered to writable Local single-project and Home chats only, and a phone gains nothing", () => {
  const names = (scope: Parameters<typeof effectiveTools>[4], mode: "agent" | "read-only" = "agent") =>
    effectiveTools({ memory: { enabled: false }, subagents: { enabled: false }, evolution: { enabled: false } } as Parameters<typeof effectiveTools>[0], false, mode, undefined, scope).map((tool) => tool.name);
  assert.ok(names({ project: true, env: "Local" }).includes("create_repository"));
  assert.ok(names({ project: false, workspace: true, env: "Local" }).includes("create_repository"));
  for (const scope of [{ project: true, env: "Sandbox" as const }, { project: true, env: "Remote" as const }, { project: true, env: "Local" as const, multiRepository: true },
    { project: false, env: "Local" as const, metachat: true }, { project: false, env: "Local" as const, askMoguri: true }]) assert.equal(names(scope).includes("create_repository"), false, JSON.stringify(scope));
  assert.equal(names({ project: true, env: "Local" }, "read-only").includes("create_repository"), false);
  assert.ok(harnessTurnTools({ readOnly: false }).includes("create_repository"));
  for (const turn of [{ readOnly: true }, { readOnly: false, group: true as const }, { readOnly: false, askMoguri: true as const }]) assert.equal(harnessTurnTools(turn).includes("create_repository"), false);
  assert.match(phoneScopeViolation({ type: "session.repository.creation", sessionId: "generated", creationId: "generated", expectedRevision: 0, action: "retry" }) ?? "", /cannot send/);
  assert.equal(isRepositoryCreationCall({ name: "mcp__moguri_session__create_repository" }), true);
  assert.equal(isRepositoryCreationCall({ name: "run_command" }), false);
});

test("a chat under project X creates a private repository after one stated approval, then moves under the new project and X stays as it was", async () => {
  const { fixture, sdk, github, session, events, approve, settled, creation, close } = await project({ respond: scripted({ "generated new repository": [create("generated-repo", { description: "Generated description." })] }) });
  try {
    const before = fixture.service.controller.snapshot(), from = session().projectId!, source = before.projects.find((value) => value.id === from)!;
    await fixture.send("Please make a generated new repository for the tool.");
    await sdk.command({ type: "queue.add", sessionId: fixture.sessionId, expectedRevision: session().queueRevision, text: "Generated queued follow-up." });
    const approval = await waitFor(() => session().pendingApproval);
    assert.deepEqual([approval.call.name, approval.call.arguments.owner, approval.call.arguments.name, approval.call.arguments.visibility], ["create_repository", owner, "generated-repo", "private"]);
    assert.deepEqual(describeActivityCall(approval.call, fixture.service.controller.snapshot()), { kind: "tool", label: "Create private GitHub repository", subject: "generated-owner/generated-repo" });
    assert.equal(github.requests.length, 0, "nothing reaches GitHub before the user approved");
    await assert.rejects(() => sdk.command({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: approval.id, allow: true, remember: { scope: "session", match: "tool" } }), /can't be remembered/);
    await approve();
    const moved = await creation("moved"), target = await realpath(join(fixture.directory, "generated-repo"));
    await settled();
    assert.deepEqual(github.creates().map((request) => [request.path, request.fields.name, request.fields.private, request.fields.description]), [["user/repos", "generated-repo", "true", "Generated description."]]);
    const created = fixture.service.controller.snapshot().projects.find((value) => value.id === moved.projectId)!;
    assert.deepEqual([created.path, created.name, moved.fromProjectId, moved.repository?.private, moved.prepared], [target, "generated-repo", from, true, true]);
    assert.equal(origin(target), "https://github.com/generated-owner/generated-repo.git");
    assert.deepEqual([session().projectId, session().workspaceId, session().workspaceOrigin], [created.id, null, "explicit-checkout"]);
    const bound = events().filter((event) => event.event_type === "session.project_bound");
    assert.deepEqual(bound.map((event) => [event.session_id, event.project_id, event.payload.actor, event.payload.previousProjectId, event.payload.creationId]), [[fixture.sessionId, created.id, "service", from, moved.id]]);
    assert.ok(bound[0]!.seq > events().findLast((event) => event.event_type === "turn.finished" && event.turn_id === moved.turnId)!.seq, "the running turn finishes before the chat moves");
    const messages = session().messages;
    assert.ok(messages.some((message) => message.role === "user" && message.text.includes("generated new repository")), "history is kept");
    assert.ok(messages.some((message) => message.role === "notice" && message.text === `Moved to project generated-repo. Project ${source.name}, its branch and its worktree were left as they are.`));
    const followUp = events().find((event) => event.event_type === "turn.started" && event.payload.item.text === "Generated queued follow-up.")!;
    assert.deepEqual([followUp.project_id, followUp.seq > bound[0]!.seq], [created.id, true], "the queued prompt runs after the move, in the new project");
    assert.ok(session().usage.length >= 2, "usage and budget stay with the chat");
    const after = fixture.service.controller.snapshot();
    assert.deepEqual(after.projects.find((value) => value.id === from), source);
    assert.deepEqual(after.projectConfigurations.find((value) => value.projectId === from), before.projectConfigurations.find((value) => value.projectId === from));
    assert.equal(sessionRepositoryCreation(session(), after)?.needsUser, false);
    assert.deepEqual(sessionRepositoryCreation(session(), after)?.facts.slice(0, 1), ["GitHub: the private repository generated-owner/generated-repo exists (https://github.com/generated-owner/generated-repo)."]);
    // Removing the new project takes the chat that lives in it along; X stays, also after a restart.
    await sdk.projects.remove(created.id, true, (await sdk.projects.configuration(created.id)).configuration.revision);
    assert.deepEqual([fixture.service.controller.snapshot().sessions.some((value) => value.id === fixture.sessionId), fixture.service.controller.snapshot().projects.map((value) => value.id)], [false, [from]]);
    const options = { stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      platform: { terminal: { defaultRoot: fixture.home, vault: fixture.terminalVault }, github: { runProgram: github.program } } };
    sdk.disconnect(); await fixture.service.close();
    const service = await startService(options);
    try { assert.deepEqual(service.controller.snapshot().projects.map((value) => value.id), [from]); assert.equal(existsSync(target), true, "the folder is never deleted"); }
    finally { await service.close(); }
  } finally { await close(); }
});

test("public needs the user's own word, an organization is created through its own endpoint, and a refused request costs no approval", async () => {
  const { fixture, github, session, events, approve, settled, creation, close } = await project({ respond: scripted({
    "generated quiet": [create("generated-quiet", { visibility: "public" })],
    "generated public": [{ name: "create_repository", args: { owner: organization, name: "generated-open", visibility: "public" } }],
  }) });
  try {
    await fixture.send("Create a generated quiet repository."); await settled();
    assert.equal(github.requests.length, 0);
    assert.equal(session().repositoryCreation, undefined);
    assert.ok(events().some((event) => event.event_type === "tool.completed" && event.payload.isError && /does not say public, so a new repository is private/.test(event.payload.text)));
    assert.equal(events().some((event) => event.event_type === "tool.decided" && event.payload.allow), false, "the user was never asked");
    await fixture.send("Create a generated public repository in the org.");
    const approval = await approve();
    assert.deepEqual([approval.call.arguments.owner, approval.call.arguments.visibility], [organization, "public"]);
    assert.deepEqual(describeActivityCall(approval.call, fixture.service.controller.snapshot()), { kind: "tool", label: "Create PUBLIC GitHub repository", subject: "generated-org/generated-open" });
    const moved = await creation("moved");
    assert.deepEqual(github.creates().map((request) => [request.path, request.fields.private]), [[`orgs/${organization}/repos`, "false"]]);
    assert.equal(moved.repository?.private, false);
  } finally { await close(); }
});

test("a chat in X with its own worktree leaves the worktree and branch in X when it moves", async () => {
  const { fixture, sdk, github, session, approve, creation, close } = await project({ respond: scripted({ "generated worktree repository": [create("generated-from-worktree")] }) });
  try {
    const root = join(fixture.directory, "generated-source"); await mkdir(root); await writeFile(join(root, "generated.txt"), "Generated source.\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    git("init", "-q", "-b", "main"); git("add", "."); git("commit", "-q", "-m", "Generated base");
    const from = (await sdk.command({ type: "project.add", path: root })).id!, configuration = (await sdk.projects.configuration(from)).configuration;
    await sdk.projects.configure(from, { ...configuration.values, defaults: { ...configuration.values.defaults, modelId: fixture.modelId }, repo: { ...configuration.values.repo, workspaceMode: "worktree" } }, configuration.revision);
    const id = (await sdk.sessions.create(from, "Generated worktree chat", { modelId: fixture.modelId })).id!;
    const workspace = await waitFor(() => { const value = fixture.service.controller.snapshot().managedWorkspaces.find((entry) => entry.id === session(id).workspaceId); return value?.status === "ready" ? value : false; }, ciTime(30_000));
    const child = (await sdk.command({ type: "session.create", projectId: fixture.session().projectId, title: "Generated chat elsewhere" })).id!;
    await sdk.command({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text: "Start a generated worktree repository.", attachments: [] });
    await sdk.command({ type: "message.send", sessionId: id, expectedRevision: session(id).draft.revision, delivery: "queue" });
    await approve(id);
    const moved = await creation("moved", id);
    assert.deepEqual([session(id).projectId, session(id).workspaceId], [moved.projectId, null]);
    const kept = fixture.service.controller.snapshot().managedWorkspaces.find((entry) => entry.id === workspace.id)!;
    assert.deepEqual([kept.status, kept.projectId, existsSync(kept.path)], ["ready", from, true]);
    assert.match(git("branch", "--list", workspace.branch).toString(), new RegExp(workspace.branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(fixture.service.controller.events(0).find((event) => event.event_type === "session.project_bound")!.payload.previousWorkspaceId, workspace.id);
    assert.equal(session(child).projectId, fixture.session().projectId, "other chats do not move");
    assert.equal(github.creates().length, 1);
    // The chat's earlier history is X's, so X cannot be removed (and that history forgotten) while the chat still exists.
    await sdk.command({ type: "workspace.remove", workspaceId: kept.id, expectedRevision: kept.revision, confirm: true });
    await waitFor(() => fixture.service.controller.snapshot().managedWorkspaces.find((entry) => entry.id === kept.id)?.status === "removed", ciTime(30_000));
    const removal = async () => sdk.projects.remove(from, true, (await sdk.projects.configuration(from)).configuration.revision);
    await assert.rejects(removal, /Generated worktree chat\. Delete that chat first; the project was not removed/);
    const options = { stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      platform: { terminal: { defaultRoot: fixture.home, vault: fixture.terminalVault }, github: { runProgram: github.program } } };
    sdk.disconnect(); await fixture.service.close();
    const service = await startService(options);
    try {
      const restored = service.controller.snapshot().sessions.find((value) => value.id === id)!;
      assert.equal(restored.projectId, moved.projectId);
      assert.ok(restored.messages.some((message) => message.role === "user" && message.text.includes("generated worktree repository")));
      assert.equal(service.controller.snapshot().projects.some((value) => value.id === from), true);
      const again = await new MoguriSdk(service.connection).ready();
      try {
        await again.sessions.delete(id, true, restored.revision);
        await again.projects.remove(from, true, (await again.projects.configuration(from)).configuration.revision);
        assert.equal(service.controller.snapshot().projects.some((value) => value.id === from), false);
      } finally { again.disconnect(); }
    } finally { await service.close(); }
  } finally { await close(); }
});

test("when a later step fails the user is told exactly what exists, retry finishes without a second repository, and nothing is deleted", async () => {
  const { fixture, sdk, github, session, events, approve, settled, creation, retry, close } = await project({ respond: scripted({ "generated failing repository": [create("generated-partial")], "generated second repository": [create("generated-other")] }) });
  try {
    github.control.git = "remote add";
    await fixture.send("Make the generated failing repository."); await approve();
    const failed = await creation("failed"), target = join(await realpath(fixture.directory), "generated-partial"), from = session().projectId;
    await settled();
    assert.deepEqual([failed.step, failed.repository?.fullName, failed.prepared, failed.projectId], ["prepare", "generated-owner/generated-partial", false, null]);
    assert.match(failed.diagnostic ?? "", /remote add/);
    const result = events().flatMap((event) => event.event_type === "tool.completed" && event.payload.call.name === "create_repository" ? [event.payload] : []).at(-1)!;
    assert.equal(result.isError, true);
    assert.match(result.text, /GitHub: the private repository generated-owner\/generated-partial exists/);
    assert.match(result.text, /is not set up yet/);
    assert.match(result.text, /Project: not added to Moguri yet/);
    const shown = sessionRepositoryCreation(session(), fixture.service.controller.snapshot())!;
    assert.deepEqual([shown.needsUser, shown.canRetry, shown.project, shown.facts.at(-1)], [true, true, null, "Chat: not moved."]);
    assert.equal(session().projectId, from);
    assert.equal(repositoryCreationOpen(failed), true);
    // The chat cannot start a second repository while the first one is unfinished.
    await fixture.send("Now a generated second repository."); await settled();
    assert.equal(github.creates().length, 1);
    await assert.rejects(() => sdk.command({ type: "session.repository.creation", sessionId: fixture.sessionId, creationId: failed.id, expectedRevision: failed.revision - 1, action: "retry" }), /revision|changed|stale/i);
    await retry();
    assert.equal(session().repositoryCreation?.status, "failed", "the same failure is reported again, not hidden");
    github.control.git = null;
    await retry();
    const moved = await creation("moved");
    assert.deepEqual([github.creates().length, origin(target), session().projectId], [1, "https://github.com/generated-owner/generated-partial.git", moved.projectId]);
    await assert.rejects(() => retry(), /running or already finished/);
    assert.equal(github.requests.some((request) => request.method === "DELETE"), false);
    assert.equal(github.repositories.has("generated-owner/generated-partial"), true);
  } finally { await close(); }
});

test("a request GitHub refused creates nothing, and a dismissed request leaves what exists", async () => {
  const { fixture, sdk, github, session, approve, settled, creation, retry, close } = await project({ respond: scripted({ "generated taken name": [create("generated-taken")], "generated dismissed": [create("generated-dismissed")] }) });
  try {
    github.control.create = 422;
    await fixture.send("Create the generated taken name."); await approve();
    const refused = await creation("failed"); await settled();
    assert.deepEqual([refused.step, refused.repository, repositoryCreationOpen(refused)], ["create", null, false]);
    assert.match(refused.diagnostic ?? "", /HTTP 422/);
    assert.equal(existsSync(join(fixture.directory, "generated-taken")), false, "no folder is made for a repository that was not created");
    const shown = sessionRepositoryCreation(session(), fixture.service.controller.snapshot())!;
    assert.deepEqual([shown.needsUser, shown.canRetry, shown.facts[0]], [true, false, "GitHub: generated-owner/generated-taken was not created."]);
    await assert.rejects(() => retry(), /nothing left to retry/);
    assert.deepEqual([session().repositoryCreation?.status, github.requests.length], ["failed", 2], "a refused request is never sent or looked up again");
    github.control.create = "ok"; github.control.git = "init";
    await fixture.send("Create the generated dismissed one."); await approve();
    // The refused request is still the chat's record until the new one is written, so wait for this one by name.
    const failed = await waitFor(() => { const value = session().repositoryCreation; return value?.name === "generated-dismissed" && value.status === "failed" ? value : false; }, ciTime(30_000));
    await settled();
    assert.equal(failed.step, "prepare");
    await sdk.sessions.dismissRepositoryCreation(fixture.sessionId, session().repositoryCreation!);
    assert.equal(session().repositoryCreation?.status, "dismissed");
    assert.equal(sessionRepositoryCreation(session(), fixture.service.controller.snapshot()), null);
    assert.equal(github.repositories.has("generated-owner/generated-dismissed"), true);
    assert.equal(session().projectId, fixture.session().projectId);
  } finally { await close(); }
});

test("an unanswered create request is looked up on retry and never sent twice, also across a restart", async () => {
  const { fixture, sdk, github, session, approve, settled, creation, retry, close } = await project({ respond: scripted({ "generated lost answer": [create("generated-lost")], "generated absent": [create("generated-absent")], "generated hanging": [create("generated-hanging")] }) });
  let service: Awaited<ReturnType<typeof startService>> | undefined, restarted: MoguriSdk | undefined;
  try {
    github.control.create = "lost";
    await fixture.send("Create with a generated lost answer."); await approve();
    const lost = await creation("unconfirmed"); await settled();
    assert.deepEqual([lost.step, lost.repository], ["create", null]);
    assert.match(sessionRepositoryCreation(session(), fixture.service.controller.snapshot())!.facts[0]!, /no confirmed result\. It may exist\./);
    await retry();
    const first = await creation("moved");
    assert.deepEqual([github.creates().length, first.repository?.fullName], [1, "generated-owner/generated-lost"]);
    github.control.lostCreates = false;
    await fixture.send("Create the generated absent one."); await approve();
    await creation("unconfirmed"); await settled();
    await retry();
    assert.deepEqual([session().repositoryCreation?.status, session().repositoryCreation?.step, github.creates().length], ["failed", "create", 2]);
    assert.match(session().repositoryCreation?.diagnostic ?? "", /did not create one/);
    github.control.create = "hang";
    await fixture.send("Create the generated hanging one."); await approve();
    await creation("creating");
    await waitFor(() => github.creates().length === 3);
    const options = { stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey,
      platform: { terminal: { defaultRoot: fixture.home, vault: fixture.terminalVault }, github: { runProgram: github.program } } };
    sdk.disconnect(); await fixture.service.close();
    service = await startService(options); restarted = await new MoguriSdk(service.connection).ready();
    const recovered = service.controller.snapshot().sessions.find((value) => value.id === fixture.sessionId)!.repositoryCreation!;
    assert.deepEqual([recovered.status, recovered.step, github.creates().length], ["unconfirmed", "create", 3], "a restart never repeats the request");
    assert.match(recovered.diagnostic ?? "", /never created a second time/);
  } finally { restarted?.disconnect(); await service?.close(); await close(); }
});

test("cloning, git init and commands never start a move, and unsuitable chats and folders are refused before the user is asked", async () => {
  const { fixture, sdk, github, session, events, settled, close } = await project({ respond: scripted({
    "generated scratch": [{ name: "run_command", args: { command: "git init -q generated-scratch && git clone -q ../generated-bare.git generated-clone", timeoutMs: 20_000 } }],
    "generated overlap": [create("generated-inside", { folder: "project/generated-inside" })],
    "generated cloned folder": [create("generated-cloned", { folder: "generated-existing" })],
    "generated child": [create("generated-child")],
  }) });
  try {
    execFileSync("git", ["init", "-q", "--bare", join(fixture.directory, "generated-bare.git")]);
    await fixture.send("Set up a generated scratch folder."); await settled();
    assert.equal(existsSync(join(fixture.directory, "project", "generated-scratch", ".git")), true);
    assert.equal(existsSync(join(fixture.directory, "project", "generated-clone", ".git")), true);
    const existing = join(fixture.directory, "generated-existing");
    execFileSync("git", ["clone", "-q", join(fixture.directory, "generated-bare.git"), existing]);
    await fixture.send("Create it in a generated overlap."); await settled();
    await fixture.send("Create it in the generated cloned folder."); await settled();
    const child = (await sdk.sessions.create(fixture.session().projectId, "Generated child", { modelId: fixture.modelId }, undefined, "checkout")).id!;
    await sdk.sessions.organize(child, { parentSessionId: fixture.sessionId }, session(child).revision);
    await sdk.command({ type: "draft.save", sessionId: child, expectedRevision: session(child).draft.revision, text: "Create a generated child repository.", attachments: [] });
    await sdk.command({ type: "message.send", sessionId: child, expectedRevision: session(child).draft.revision, delivery: "queue" });
    await settled(child);
    const refusals = events().flatMap((event) => event.event_type === "tool.completed" && event.payload.call.name === "create_repository" ? [event.payload.text] : []);
    assert.equal(refusals.length, 3);
    assert.match(refusals[0]!, /is or overlaps the project/); assert.match(refusals[1]!, /already has an origin remote/); assert.match(refusals[2]!, /top-level Local chat/);
    assert.equal(github.requests.length, 0);
    assert.equal(events().some((event) => ["repository.creation_recorded", "session.project_bound"].includes(event.event_type)), false);
    assert.equal(fixture.service.controller.snapshot().projects.length, 1);
    assert.equal(session().projectId, fixture.session().projectId);
  } finally { await close(); }
});

test("a free chat in Home becomes a chat of its new project", darwin, async () => {
  const { fixture, sdk, github, session, events, approve, creation, automatic, close } = await project({ respond: scripted({ "generated home repository": [create("generated-home-repo")], "generated escape": [create("generated-escape", { folder: "../generated-escape" })] }) });
  try {
    const id = (await sdk.sessions.create(null, "Generated free chat", { modelId: fixture.modelId })).id!;
    await automatic(id);
    const send = async (text: string) => {
      await sdk.command({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text, attachments: [] });
      await sdk.command({ type: "message.send", sessionId: id, expectedRevision: session(id).draft.revision, delivery: "queue" });
    };
    assert.ok(session(id).homeRoot);
    await send("Create outside Home, a generated escape.");
    await waitFor(() => events().some((event) => event.event_type === "tool.completed" && event.session_id === id && /inside Home/.test(event.payload.text)), ciTime(30_000));
    assert.equal(github.requests.length, 0);
    await waitFor(() => !session(id).turnId && session(id).status === "completed");
    await send("Create a generated home repository."); await approve(id);
    const moved = await creation("moved", id), target = join(await realpath(fixture.home), "generated-home-repo");
    await sdk.command({ type: "draft.save", sessionId: id, expectedRevision: session(id).draft.revision, text: "Generated retained draft.", attachments: [] });
    const created = fixture.service.controller.snapshot().projects.find((value) => value.id === moved.projectId)!;
    assert.deepEqual([created.path, session(id).projectId, session(id).homeRoot, session(id).draft.text, moved.fromProjectId], [target, created.id, undefined, "Generated retained draft.", null]);
    assert.equal(origin(target), "https://github.com/generated-owner/generated-home-repo.git");
    const bound = events().filter((event) => event.event_type === "session.project_bound");
    assert.deepEqual(bound.map((event) => [event.session_id, event.payload.actor, event.payload.previousProjectId, event.payload.creationId]), [[id, "service", undefined, moved.id]]);
    assert.ok(session(id).messages.some((message) => message.role === "notice" && message.text === "Moved to project generated-home-repo."));
    assert.equal(github.creates().length, 1);
  } finally { await close(); }
});

test("an agent harness creates a repository through the same review, and its next turn runs in the new project", { timeout: ciTime(90_000) }, async () => {
  const github = generatedGithub(), fixture = await harnessFixture("claude stream-json", { github: { runProgram: github.program } });
  const session = () => fixture.service.controller.snapshot().sessions.find((value) => value.id === fixture.sessionId)!;
  try {
    const from = session().projectId;
    // Automatic approvals answer a harness's other tool calls; this one still waits for the user.
    await fixture.service.controller.dispatch(envelope({ type: "session.autonomy", sessionId: fixture.sessionId, expectedRevision: session().revision, autonomy: "Autopilot" }));
    await fixture.send("generated claude create-repository");
    const pending = await waitFor(() => session().pendingApproval, ciTime(20_000));
    assert.deepEqual([pending.call.name, pending.call.arguments], ["mcp__moguri_session__create_repository", { owner, name: "generated-harness-repo", visibility: "private" }]);
    assert.equal(describeActivityCall(pending.call, fixture.service.controller.snapshot()).label, "Create private GitHub repository");
    assert.equal(github.requests.length, 0);
    assert.equal(fixture.service.controller.events(0).some((event) => event.event_type === "tool.decided"), false);
    await fixture.approve();
    const moved = await waitFor(() => session().repositoryCreation?.status === "moved" ? session().repositoryCreation : false, ciTime(30_000));
    const target = join(await realpath(fixture.directory), "generated-harness-repo");
    assert.deepEqual([moved.path, moved.fromProjectId, session().projectId, github.creates().length], [target, from, moved.projectId, 1]);
    assert.ok(session().messages.some((message) => message.role === "assistant" && /Generated repository result: .*moves under the new project when this turn ends/.test(message.text)));
    await waitFor(() => !session().turnId && session().status === "completed", ciTime(30_000));
    await fixture.send("generated claude follow-up");
    await waitFor(() => !session().turnId && !session().queue.length && session().agentSession?.root === target, ciTime(30_000));
  } finally { await fixture.close(); }
});

test("a paired phone can deny but not approve creating a repository, and cannot retry one", { skip: process.platform !== "darwin" }, async () => {
  const { fixture, sdk, github, session, settled, close } = await project({ respond: scripted({ "generated phone repository": [create("generated-phone")] }) });
  try {
    const status = (await sdk.application.phone.status()).gateway, login = "owner@generated.invalid";
    await sdk.application.phone.configure({ enabled: true, allowedLogins: [login] }, status.revision);
    const address = `http://127.0.0.1:${(await sdk.application.phone.status()).gateway.listening!.port}`, { code } = await sdk.application.phone.pair();
    const headers = { "Tailscale-User-Login": login, "Content-Type": "application/json" };
    const device = await (await fetch(`${address}/phone/v1/pair`, { method: "POST", headers, body: JSON.stringify({ code: code.toLowerCase(), deviceName: "Generated phone", protocolVersion: PROTOCOL_VERSION }) })).json() as { token: string };
    const command = (value: Record<string, unknown>) => fetch(`${address}/phone/v1/commands`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${device.token}`, "X-Moguri-Profile": "default" },
      body: JSON.stringify({ id: crypto.randomUUID(), profileId: "default", command: value }) });
    await fixture.send("Create a generated phone repository.");
    const approval = await waitFor(() => session().pendingApproval);
    const refused = await command({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: approval.id, allow: true });
    assert.deepEqual([refused.status, ((await refused.json()) as { error: { code: string } }).error.code], [403, "phone_scope"]);
    for (const text of ["/approve", "/approve project tool"]) {
      assert.equal((await command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: session().draft.revision, text, attachments: [] })).status, 200);
      const typed = await command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: session().draft.revision, delivery: "auto" });
      assert.deepEqual([typed.status, ((await typed.json()) as { error: { code: string } }).error.code], [403, "phone_scope"], `${text} would approve what the phone may only deny`);
    }
    assert.equal(session().pendingApproval?.id, approval.id);
    assert.equal((await command({ type: "session.repository.creation", sessionId: fixture.sessionId, creationId: "generated", expectedRevision: 0, action: "retry" })).status, 403);
    assert.equal((await command({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: approval.id, allow: false })).status, 200);
    await settled();
    assert.equal(github.requests.length, 0);
    assert.equal(session().repositoryCreation, undefined);
  } finally { await close(); }
});

test("genuine 136 state gains the repository creation schema unchanged, and later history cannot be relabelled as older", async () => {
  const version = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;
  const marker = (db: DatabaseSync) => db.prepare("SELECT value FROM retention_metadata WHERE id=?").get("repository_creation_schema")?.value;
  for (const variant of ["upgrade", "premature", "missing", "history"] as const) {
    const { fixture, sdk, approve, creation } = await project({ respond: scripted({ "generated history": [create("generated-history")] }) });
    try {
      if (variant === "history") { await fixture.send("Create generated history."); await approve(); await creation("moved"); }
      const { path } = fixture.service.store, events: StoredEvent[] = fixture.service.controller.events(0);
      sdk.disconnect(); await fixture.service.close();
      const raw = new DatabaseSync(path);
      if (variant === "upgrade") {
        removeProtocol137FixtureMarkers(raw, events); raw.exec("PRAGMA user_version=136");
        const original = retainedCiphertextRows(raw); raw.close();
        const store = new EventStore(path, key);
        try {
          assert.deepEqual([version(store.db), marker(store.db), retainedCiphertextRows(store.db)], [PROTOCOL_VERSION, "1", original]);
        } finally { store.close(); }
        continue;
      }
      if (variant === "history") assert.throws(() => removeProtocol137FixtureMarkers(raw, events), /cannot be relabelled/);
      damageProtocol137Markers(raw, "repository_creation_schema", variant);
      const original = retainedCiphertextRows(raw); raw.close();
      assert.throws(() => new EventStore(path, key), variant === "history" ? /cannot become a pre-137 lineage/ : /repository creation/i);
      const preserved = new DatabaseSync(path);
      try { assert.deepEqual(retainedCiphertextRows(preserved), original); } finally { preserved.close(); }
    } finally { await fixture.close(); }
  }
});
