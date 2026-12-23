import assert from "node:assert/strict";
import test from "node:test";
import { singleChatFeed, type Session, type SingleChatFeed, type SingleChatRouteRecord, type SingleChatSources } from "../packages/protocol/src/index.ts";

const at = "2026-01-01T00:00:00.000Z", pr = "https://github.com/example/generated-api/pull/7";
type Message = Session["messages"][number];
const message = (id: string, turnId: string, role: Message["role"], text: string) => ({ id, turnId, role, text, timestamp: at }) as Message;
const session = (id: string, values: Partial<Session> = {}) => ({ id, projectId: null, workspaceId: null, title: id, status: "completed", turnId: null, queue: [], messages: [],
  pendingApproval: null, pendingQuestionId: null, lastError: null, prUrl: null, workItemId: null, kind: "agent", mode: "agent", createdAt: at, updatedAt: at, ...values }) as unknown as Session;
const shown = (value: SingleChatFeed) => value.entries.map((entry) => entry.kind === "message" ? entry.text : entry.kind === "task" ? entry.taskId : entry.files.join());
const route = (turnId: string, taskId: string, action: "start" | "continue" = "start") => ({ turnId, taskId, action, at });
const feed = (routes: SingleChatRouteRecord[], messages: Message[] = []) => session("feed", { singleChat: { role: "feed", routes }, messages });
const task = (id: string, values: Partial<Session> = {}) => session(id, { projectId: "api", singleChat: { role: "task", feedId: "feed" }, ...values });
const sources = (sessions: Session[], values: Partial<SingleChatSources> = {}): SingleChatSources => ({ profileId: "default", sessions, projects: [{ id: "api", name: "generated-api" }], issues: [],
  managedWorkspaces: [], changeSets: [], watches: [], projectConfigurations: [], ...values }) as unknown as SingleChatSources;

test("the feed shows what the user typed and each task's last reply word for word, never the work in between", () => {
  const value = singleChatFeed(sources([
    feed([route("t1", "a")], [message("m1", "t1", "user", "Fix the crash"), message("m2", "t1", "assistant", "Handing this over.")]),
    task("a", { messages: [message("a1", "x", "user", "Fix the crash"), message("a2", "x", "assistant", "Looking at the logs."), message("a3", "x", "tool", "secret tool output"), message("a4", "x", "assistant", "Fixed.\n\n**Why:** a null check.")] }),
  ]))!;
  assert.deepEqual(shown(value), ["Fix the crash", "a"]);
  assert.equal(value.tasks[0]!.reply?.text, "Fixed.\n\n**Why:** a null check.");
  assert.equal(value.tasks[0]!.project, "generated-api");
  assert.doesNotMatch(JSON.stringify(value), /Looking at the logs|secret tool output/);
});

test("the router's own words appear only when it handed nothing over", () => {
  const value = singleChatFeed(sources([feed([], [message("m1", "t1", "user", "Fix the bug"), message("m2", "t1", "assistant", "Which project?")])]))!;
  assert.deepEqual(value.entries.map((entry) => entry.kind === "message" && entry.text), ["Fix the bug", "Which project?"]);
});

test("a task is done only when nothing is running, queued, waiting for CI or waiting for the user", () => {
  const watch = (status: string, deliveredId: string | null = null) => ({ watches: [{ sessionId: "a", status, deliveredId, result: null }] }) as unknown as Partial<SingleChatSources>;
  const state = (values: Partial<Session>, extra: Partial<SingleChatSources> = {}) => singleChatFeed(sources([feed([route("t1", "a")]), task("a", values)], extra))!.tasks[0]!.state;
  assert.equal(state({}), "done");
  assert.equal(state({ status: "running", turnId: "x" }), "working");
  assert.equal(state({ queue: [{ id: "q" }] as Session["queue"] }), "working");
  assert.equal(state({}, watch("active")), "waiting");
  assert.equal(state({}, watch("finished")), "waiting", "a finished check still has to reach the agent");
  assert.equal(state({}, watch("finished", "delivered")), "done");
  assert.equal(state({ turnId: "x", pendingApproval: { id: "p" } as Session["pendingApproval"] }), "needs-you");
  assert.equal(state({ turnId: "x", pendingQuestionId: "q" }), "needs-you");
  assert.equal(state({ status: "failed" }), "failed");
  assert.equal(state({ status: "partial" }), "failed");
  assert.equal(state({ status: "stopped" }), "stopped");
});

test("a follow-up moves its task to the newest request instead of adding a second card", () => {
  const value = singleChatFeed(sources([
    feed([route("t1", "a"), route("t2", "b"), route("t3", "a", "continue")], [message("m1", "t1", "user", "One"), message("m2", "t2", "user", "Two"), message("m3", "t3", "user", "More on one")]),
    task("a"), task("b"),
  ]))!;
  assert.deepEqual(shown(value), ["One", "Two", "b", "More on one", "a"]);
});

test("the pane lists each open pull request of the tasks once, and no merged one or one of another chat", () => {
  const link = (number: number, state = "open") => ({ url: `https://github.com/example/generated-api/pull/${number}`, repo: "example/generated-api", number, state, checkedAt: at, diagnostic: null, checks: { total: 2, failed: 0, running: 1, truncated: false } });
  const observed = (id: string, number: number, state?: string) => ({ profileId: "default", sessionId: id, scope: { url: link(number).url, projectId: null, workspaceId: null, root: null, workspaceRevision: null, access: "public", configurationRevision: null }, pullRequest: link(number, state) });
  const withPr = (id: string, number: number, state?: string, values: Partial<Session> = {}) => task(id, { projectId: null, prUrl: link(number).url, prObservation: observed(id, number, state) as unknown as Session["prObservation"], ...values });
  const value = singleChatFeed(sources([feed([route("t1", "a"), route("t2", "b"), route("t3", "c")]), withPr("a", 7), withPr("b", 7), withPr("c", 8, "merged"), withPr("other", 9, "open", { singleChat: undefined })]))!;
  assert.deepEqual(value.pullRequests.map((entry) => [entry.pullRequest.url, entry.taskIds, entry.pullRequest.checks?.running]), [[pr, ["a", "b"], 1]]);
});

test("an unfinished reply stays hidden, and a reply typed on a card appears as the user's message", () => {
  const messages = [message("a1", "x", "assistant", "First result."), message("a2", "y", "assistant", "Thinking out loud.")];
  const value = singleChatFeed(sources([feed([route("t1", "a"), { ...route("r1", "a", "continue"), reply: "Also add a test" }], [message("m1", "t1", "user", "One")]), task("a", { turnId: "y", status: "running", messages })]))!;
  assert.equal(value.tasks[0]!.reply?.text, "First result.");
  assert.deepEqual(shown(value), ["One", "Also add a test", "a"]);
});

test("without a single chat there is no feed, and a deleted task leaves the messages intact", () => {
  assert.equal(singleChatFeed(sources([session("ordinary")])), null);
  const value = singleChatFeed(sources([feed([route("t1", "gone")], [message("m1", "t1", "user", "One")])]))!;
  assert.deepEqual([value.entries.length, value.tasks.length], [1, 0]);
});
