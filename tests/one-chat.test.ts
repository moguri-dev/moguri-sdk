import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { KUPO_MODEL_ID, oneChatCommandProblem, oneChatCommands, oneChatView, parseSlash, phoneQueryViolation, phoneScopeViolation, projectOneChat, type OneChatState, type OneChatTask } from "../packages/sdk/src/index.ts";
import { findOverlaps, OneChatOverlaps, projectDescription, routerPrompt, taskMustWait } from "../apps/service/src/one-chat.ts";
import { effectiveTools } from "../apps/service/src/tools.ts";
import { changedPaths } from "../apps/service/src/project-git.ts";
import { waitFor } from "./fixture.ts";
import { routedFixture } from "./fixtures/single-routing.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const at = (minute: number) => `2030-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
const task = (sessionId: string, projectId = "one", minute = 0, itemIds = ["generated-item"]): OneChatTask => ({ sessionId, projectId, feedSessionId: "feed", itemIds, createdAt: at(0), routedAt: at(minute) });
const empty: OneChatState = { sessionId: null, tasks: [], overlaps: [] };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
function repository(root: string, name: string, description: string) {
  const path = join(root, name); mkdirSync(path, { recursive: true }); execFileSync("git", ["init", "-q", "-b", "main", path]);
  writeFileSync(join(path, "package.json"), JSON.stringify({ name, description })); writeFileSync(join(path, "shared.txt"), "Generated\n"); git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated");
  return path;
}

test("a task keeps its project and gains one prompt per route, and a pair of tasks is reported once", () => {
  const routed = (state: OneChatState, value: OneChatTask) => projectOneChat(state, { event_type: "one_chat.routed", payload: { task: value } });
  const first = routed(empty, task("a")), second = routed(first, task("a", "one", 1, ["generated-item", "next"]));
  assert.deepEqual(second.tasks.map((value) => value.itemIds.length), [2]);
  assert.throws(() => routed(first, task("a", "two", 1, ["generated-item", "next"])), /single chat/);
  assert.throws(() => routed(empty, task("a", "one", 0, ["x", "y"])), /single chat/);
  const overlap = { projectId: "one", earlierSessionId: "a", laterSessionId: "b", files: ["shared.txt"], count: 1, at: at(2) };
  const reported = projectOneChat(second, { event_type: "one_chat.overlapped", payload: { overlap } });
  assert.throws(() => projectOneChat(reported, { event_type: "one_chat.overlapped", payload: { overlap: { ...overlap, earlierSessionId: "b", laterSessionId: "a" } } }), /single chat/);
});

test("overlaps compare only tasks of one project and ignore lockfiles", () => {
  const snapshot = { oneChat: { ...empty, tasks: [task("late", "one"), task("other", "two"), { ...task("early", "one"), createdAt: "2030-01-01T09:00:00.000Z" }] } } as never;
  const changed = new Map([["early", ["src/app.ts", "package-lock.json"]], ["late", ["src/app.ts", "package-lock.json", "own.ts"]], ["other", ["src/app.ts"]]]);
  assert.deepEqual(findOverlaps(snapshot, changed, at(3)), [{ projectId: "one", earlierSessionId: "early", laterSessionId: "late", files: ["src/app.ts"], count: 1, at: at(3) }]);
  assert.deepEqual(findOverlaps(snapshot, new Map([["early", ["go.sum"]], ["late", ["go.sum"]]]), at(3)), []);
});

test("the mode is off by default, routes a message to the right project, and leaves ordinary chats when it is turned off", { timeout: ciTime(90_000) }, async () => {
  const fixture = await routedFixture({ configured: false, legacy: false, toolInput: true }), { sdk } = fixture;
  try {
    await assert.rejects(sdk.command({ type: "one_chat.open" }), /Turn on the single chat/);
    assert.deepEqual([sdk.oneChat.enabled(), sdk.oneChat.view().cards], [false, []]);
    const app = (await sdk.projects.add(repository(fixture.directory, "generated-app", "A generated mobile app"))).id!, tools = (await sdk.projects.add(repository(fixture.directory, "generated-tools", "Generated build tools"))).id!;
    await sdk.oneChat.setEnabled(true); await sdk.refresh();
    const feed = await sdk.oneChat.open(); await sdk.refresh();
    assert.equal(await sdk.oneChat.open(), feed, "there is one");
    const state = () => sdk.getState().snapshot!, session = (id: string) => state().sessions.find((value) => value.id === id)!;
    assert.deepEqual([session(feed).controls.modelId, session(feed).controls.kupoMode, session(feed).projectId], [KUPO_MODEL_ID, "dynamic", null]);
    assert.deepEqual(effectiveTools(state().settings.values, false, "agent", undefined, { project: false, feed: true }).map((tool) => tool.name), ["route_work"]);
    assert.equal(effectiveTools(state().settings.values, false).some((tool) => tool.name === "route_work"), false, "no other chat can route");
    const prompt = routerPrompt(state()); assert.match(prompt, /A generated mobile app/); assert.match(prompt, /Generated build tools/); assert.ok(Buffer.byteLength(prompt) <= 16 * 1024);
    // The generated models answer Kupo's plan, then the router's turn, then the task's own.
    let route: Record<string, unknown>[] | null = [{ action: "start", project: "generated-app", title: "Add a menu", task: "Add a menu to the app." }, { action: "start", project: "generated-missing", title: "Nowhere", task: "Nothing." }];
    const answer = (request: Record<string, any>) => {
      const text = JSON.stringify(request.messages), last = request.messages.at(-1);
      if (request.tools?.some((tool: any) => tool.function?.name === "route_work") && last.role !== "tool" && route) { const routes = route; route = null; return { tool: { name: "route_work", args: { routes } } }; }
      return { text: /complexity/.test(text) && !request.tools ? JSON.stringify({ pattern: "single", modelId: fixture.modelId, complexity: "simple", confidence: 0.95, reason: "Generated" }) : text.includes("moguri-single-chat") ? "Generated: the menu is there." : "Handed over." };
    };
    fixture.options.respond = answer as never; fixture.solverOptions.respond = answer as never;
    await sdk.oneChat.send("Please add a menu to my mobile app");
    await waitFor(() => {
      const now = fixture.service.controller.snapshot(), started = now.oneChat.tasks[0], find = (id: string) => now.sessions.find((value) => value.id === id);
      return Boolean(started && find(started.sessionId)?.status === "completed" && !find(feed)?.turnId);
    }, ciTime(60_000));
    await sdk.refresh();
    const view = sdk.oneChat.view(), card = view.cards[0]!;
    assert.deepEqual([card.projectId, card.title, card.state, card.reply], [app, "Add a menu", "done", "Generated: the menu is there."]);
    assert.deepEqual(view.projects.map((project) => project.name), ["generated-app"]); assert.notEqual(card.projectId, tools);
    assert.deepEqual(view.entries.map((entry) => entry.kind), ["user", "tasks"], "the router's own words are not shown after a handover");
    const first = session(card.sessionId).messages.find((message) => message.role === "user")!.text;
    assert.match(first, /Add a menu to the app\./); assert.match(first, /Please add a menu to my mobile app/);
    assert.equal(session(card.sessionId).parentSessionId, undefined, "stopping the chat does not stop its tasks");
    assert.ok(session(card.sessionId).workspaceId, "it works in its own worktree");
    await assert.rejects(async () => sdk.oneChat.reply(feed, "x"), /Choose a task/);

    const now = () => fixture.service.controller.snapshot(), live = (id: string) => now().sessions.find((value) => value.id === id)!;
    route = [{ action: "continue", taskId: card.sessionId, task: "Make the menu blue." }];
    await sdk.oneChat.send("Make it blue");
    await waitFor(() => now().oneChat.tasks[0]!.itemIds.length === 2 && live(card.sessionId).messages.filter((message) => message.role === "assistant").length === 2 && !live(card.sessionId).turnId && !live(feed).turnId, ciTime(60_000));
    assert.equal(now().oneChat.tasks.length, 1, "the same task goes on");
    assert.match(live(card.sessionId).messages.findLast((message) => message.role === "user")!.text, /Make the menu blue\.[\s\S]*Make it blue/);

    // Turning the mode on is permission to start work, but the user's own tool rules still win.
    const rule = async (decision: "ask" | "deny") => { await sdk.refresh(); const settings = sdk.settings.get()!; await sdk.settings.update({ ...settings.values, permissions: { ...settings.values.permissions, tools: [{ id: "generated-rule", tool: "route_work", decision, pathPrefix: "" }] } }, settings.revision); };
    await rule("deny"); route = [{ action: "start", project: "generated-tools", title: "Denied", task: "Nothing." }];
    await sdk.oneChat.send("Work on the tools"); await waitFor(() => route === null && !live(feed).turnId && !live(feed).queue.length, ciTime(60_000));
    assert.equal(now().oneChat.tasks.length, 1, "a deny rule stops routing");
    await rule("ask"); route = [{ action: "start", project: "generated-tools", title: "Asked", task: "Nothing." }];
    await sdk.oneChat.send("Work on the tools"); await waitFor(() => live(feed).pendingApproval, ciTime(60_000));
    assert.equal(now().oneChat.tasks.length, 1, "an ask rule waits for the user");
    await sdk.sessions.stop(feed); await waitFor(() => !live(feed).turnId, ciTime(60_000));
    assert.equal(now().oneChat.tasks.length, 1);
    await sdk.oneChat.setEnabled(false); await sdk.refresh();
    assert.deepEqual([session(card.sessionId).status, session(feed).messages.length > 0, state().oneChat.sessionId], ["completed", true, feed], "nothing is lost");
    await sdk.oneChat.setEnabled(true); await sdk.refresh(); assert.equal(await sdk.oneChat.open(), feed);
    assert.deepEqual(sdk.oneChat.suggestions(2).length, 2);
  } finally { await fixture.close(); }
});

test("a fifth task waits for one of four running ones", { timeout: ciTime(60_000) }, async () => {
  const fixture = await routedFixture({ configured: false, legacy: false, toolInput: true }), { sdk } = fixture;
  try {
    const base = sdk.getState().snapshot!, own = base.sessions[0]!, sessions = ["a", "b", "c", "d", "e"].map((id, index) => ({ ...own, id, messages: [], turnId: index < 4 ? `turn-${id}` : null }));
    const snapshot = { ...base, sessions, settings: { ...base.settings, values: { ...base.settings.values, experiments: { oneChat: true } } }, oneChat: { ...empty, tasks: sessions.map((value) => task(value.id)) } };
    assert.equal(taskMustWait(snapshot, sessions[4]!), true);
    assert.equal(taskMustWait({ ...snapshot, sessions: sessions.map((value) => value.id === "a" ? { ...value, turnId: null } : value) }, sessions[4]!), false);
    assert.equal(taskMustWait({ ...snapshot, oneChat: { ...snapshot.oneChat, tasks: snapshot.oneChat.tasks.slice(0, 4) } }, sessions[4]!), false, "other chats never wait");
    assert.equal(oneChatView({ ...snapshot, sessions: sessions.map((value) => ({ ...value, lastError: "Generated failure", turnId: null, status: "failed" as const, queue: [] })) }).cards[0]!.reason, "Generated failure");
  } finally { await fixture.close(); }
});

test("two running tasks that change the same file are both told once, and the later one adapts", async () => {
  const fixture = await routedFixture({ configured: false, legacy: false }), { sdk } = fixture;
  try {
    const base = sdk.getState().snapshot!, own = base.sessions[0]!, told: [string, string][] = [], reported: OneChatState["overlaps"] = [];
    const sessions = ["early", "late"].map((id) => ({ ...own, id, title: `Generated ${id}`, projectId: "one", workspaceId: `workspace-${id}`, turnId: `turn-${id}` }));
    const snapshot = () => ({ ...base, sessions, settings: { ...base.settings, values: { ...base.settings.values, experiments: { oneChat: true } } },
      oneChat: { ...empty, overlaps: reported, tasks: [{ ...task("early"), createdAt: "2030-01-01T09:00:00.000Z" }, task("late")] } });
    const overlaps = new OneChatOverlaps({ snapshot, closed: () => false, changed: async () => ["src/app.ts"], branch: (session) => `generated/${session.id}`, steer: (id, text) => { told.push([id, text]); },
      commit: (events) => { for (const event of events) if (event.event_type === "one_chat.overlapped") reported.push(event.payload.overlap); } });
    await overlaps.check(); await overlaps.check(); await overlaps.close();
    assert.deepEqual(told.map(([id]) => id), ["late", "early"], "each is told once");
    assert.match(told[0]![1], /Generated early[\s\S]*generated\/early[\s\S]*src\/app\.ts[\s\S]*adapt/); assert.match(told[1]![1], /continue as planned/);
    assert.equal(reported.length, 1);
  } finally { await fixture.close(); }
});

test("a task's changed files are its commits, edits and new files, not what main gained", async () => {
  const fixture = await routedFixture({ configured: false, legacy: false });
  try {
    const path = repository(fixture.directory, "generated-overlap", "Generated"); assert.equal(projectDescription({ path }), "Generated");
    git(path, "checkout", "-q", "-b", "generated-task"); writeFileSync(join(path, "committed.txt"), "x"); git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated");
    git(path, "checkout", "-q", "main"); writeFileSync(join(path, "main-only.txt"), "x"); git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated main"); git(path, "checkout", "-q", "generated-task");
    writeFileSync(join(path, "shared.txt"), "edited\n"); writeFileSync(join(path, "new.txt"), "x");
    assert.deepEqual((await changedPaths(path, ["main"], AbortSignal.timeout(10_000))).sort(), ["committed.txt", "new.txt", "shared.txt"]);
  } finally { await fixture.close(); }
});

test("files and work commands travel with the message to new and continued tasks, and the router sees only their names", { timeout: ciTime(90_000) }, async () => {
  const fixture = await routedFixture({ configured: false, legacy: false, toolInput: true, imageInput: true }), { sdk } = fixture;
  try {
    const app = (await sdk.projects.add(repository(fixture.directory, "generated-app", "A generated mobile app"))).id!;
    await sdk.oneChat.setEnabled(true); await sdk.refresh();
    const feed = await sdk.oneChat.open(); await sdk.refresh();
    const now = () => fixture.service.controller.snapshot(), live = (id: string) => now().sessions.find((value) => value.id === id)!, routed: string[] = [];
    let route: Record<string, unknown>[] | null = null;
    const answer = (request: Record<string, any>) => {
      const text = JSON.stringify(request.messages), last = request.messages.at(-1);
      if (request.tools?.some((tool: any) => tool.function?.name === "route_work")) {
        routed.push(text);
        if (last.role !== "tool" && route) { const routes = route; route = null; return { tool: { name: "route_work", args: { routes } } }; }
      }
      return { text: /complexity/.test(text) && !request.tools ? JSON.stringify({ pattern: "single", modelId: fixture.modelId, complexity: "simple", confidence: 0.95, reason: "Generated" }) : "Generated answer." };
    };
    fixture.options.respond = answer as never; fixture.solverOptions.respond = answer as never;
    const send = async (text: string, content: string, name: string, routes: Record<string, unknown>[]) => {
      await sdk.refresh(); await sdk.attachments.upload(feed, Buffer.from(content).toString("base64"), name); await sdk.refresh();
      const draft = live(feed).draft; await sdk.command({ type: "draft.save", sessionId: feed, text, attachments: draft.attachments, expectedRevision: draft.revision }); await sdk.refresh();
      route = routes; await sdk.command({ type: "message.send", sessionId: feed, expectedRevision: live(feed).draft.revision, delivery: "auto" });
    };
    await send("/review the layout in this note", "Generated secret layout", "layout.txt", [{ action: "start", project: "generated-app", title: "Review layout", task: "Review the layout." }]);
    await waitFor(() => { const task = now().oneChat.tasks[0]; return Boolean(task && live(task.sessionId).status === "completed" && !live(feed).turnId); }, ciTime(60_000));
    const taskId = now().oneChat.tasks[0]!.sessionId, users = () => live(taskId).messages.filter((message) => message.role === "user");
    assert.equal(now().oneChat.tasks[0]!.projectId, app);
    assert.deepEqual(users()[0]!.attachments?.map((value) => value.path), ["layout.txt"]);
    await sdk.refresh(); const shown = sdk.oneChat.view().entries[0]!;
    assert.deepEqual(shown.kind === "user" && [shown.text, shown.attachments.map((value) => value.path)], ["/review the layout in this note", ["layout.txt"]]);
    await send("Use this one too", "Generated second secret", "second.txt", [{ action: "continue", taskId, task: "Use the second note." }]);
    await waitFor(() => users().length === 2 && !live(taskId).turnId && !live(feed).turnId, ciTime(60_000));
    assert.deepEqual(users()[1]!.attachments?.map((value) => value.path), ["second.txt"], "a continued task gets its file");
    const workflows = fixture.service.controller.events(0).flatMap((event) => event.event_type === "turn.started" && event.session_id === taskId ? [event.payload.item.workflow?.kind ?? null] : []);
    assert.deepEqual(workflows, ["review", null]);
    assert.ok(routed.length && routed.every((text) => !/secret/.test(text)), "the router never gets a file's content");
    assert.ok(routed.some((text) => text.includes("layout.txt") && text.includes("/review")));

    const before = live(feed).queue.length + live(feed).messages.length;
    await assert.rejects(sdk.oneChat.send("/terminal"), /does not work in one chat/); await assert.rejects(sdk.oneChat.send("/generated-typo x"), /does not work in one chat/);
    await assert.rejects(sdk.oneChat.send("/critique"), /Write what it is about/);
    assert.equal(live(feed).queue.length + live(feed).messages.length, before, "nothing was sent");
    await sdk.refresh(); const held = (await sdk.command({ type: "queue.add", sessionId: feed, text: "Generated held", held: true, expectedRevision: live(feed).queueRevision })).id!; await sdk.refresh();
    const edit = (text: string) => sdk.command({ type: "queue.edit", sessionId: feed, messageId: held, text, expectedRevision: live(feed).queueRevision });
    await assert.rejects(edit("/terminal"), /does not work in one chat/); await edit("/review later");
    assert.deepEqual(live(feed).queue.map((item) => [item.text, item.command]), [["/review later", undefined]]);
    await sdk.command({ type: "queue.remove", sessionId: feed, messageId: held, expectedRevision: live(feed).queueRevision });
    await sdk.refresh(); await assert.rejects(async () => sdk.oneChat.reply(taskId, "/model"), /does not work in one chat/);
    await sdk.oneChat.reply(taskId, "/review again");
    await waitFor(() => users().length === 3 && !live(taskId).turnId, ciTime(60_000));
    await sdk.oneChat.send("/stop"); await sdk.refresh(); await sdk.oneChat.reply(taskId, "/stop");
  } finally { await fixture.close(); }
});

test("every offered command exists, and a phone may open the chat and read its inbox but not turn it on", () => {
  for (const reply of [false, true]) for (const { name, description } of oneChatCommands(reply)) {
    assert.ok(description); assert.ok(parseSlash(`/${name}`)); assert.equal(oneChatCommandProblem(`/${name} x`, reply), null);
    assert.equal(phoneScopeViolation({ type: "queue.add", sessionId: "s", text: `/${name} x`, expectedRevision: 0 }), null);
  }
  assert.match(oneChatCommandProblem("/continue")!, /does not work/); assert.equal(oneChatCommandProblem("plain /review"), null); assert.match(oneChatCommandProblem("/")!, /does not work/);
  assert.equal(phoneScopeViolation({ type: "one_chat.open" }), null); assert.equal(phoneQueryViolation({ type: "github.feed", projectIds: ["one"] }), null);
  assert.notEqual(phoneScopeViolation({ type: "settings.update", settings: {} }), null);
});
