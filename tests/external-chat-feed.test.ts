import assert from "node:assert/strict";
import test from "node:test";
import { ExternalChatFeed, type ExternalChat, type ExternalChatPage, type ExternalChatTurn } from "../packages/sdk/src/index.ts";

const turn = (number: number, text = `Answer ${number}`): ExternalChatTurn => ({ id: `t${number}`, prompt: { text: `Prompt ${number}`, images: 0, at: "2030-01-01T10:00:00.000Z", automatic: number === 3 },
  parts: [{ kind: "text", id: `p${number}`, text, at: null }], models: ["claude-generated-1"], usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 5, calls: 1 }, startedAt: "2030-01-01T10:00:00.000Z", finishedAt: "2030-01-01T10:00:05.000Z" });
const chat = (version: string, turns: ExternalChatTurn[], nextBefore: number | null): ExternalChat => ({ version, turns, nextBefore, tasks: null, branch: "main", contextTokens: 100, pullRequests: [] });
type Query = ExternalChatPage;
function feedWith(answer: (query: Query) => ExternalChat | null) {
  const queries: Query[] = [];
  return { feed: new ExternalChatFeed("generated", async (query) => { queries.push(query); return answer(query); }), queries };
}
const ids = (feed: ExternalChatFeed) => feed.getState().chat?.turns.map((entry) => entry.id);

test("a refresh keeps the shown start, earlier pages and unchanged turns", async () => {
  let live = chat("1", [turn(4), turn(5)], 400);
  const { feed, queries } = feedWith((query) => query.before === 400 ? chat("x", [turn(3)], 300) : query.known === live.version ? null : live);
  await feed.refresh(); await feed.loadEarlier();
  assert.deepEqual(ids(feed), ["t3", "t4", "t5"]);
  const [, kept] = feed.getState().chat!.turns;
  live = chat("2", [turn(4), turn(5, "Longer answer"), turn(6)], 400);
  await feed.refresh();
  assert.deepEqual(queries.at(-1), { known: "1", from: 400 });
  assert.deepEqual(ids(feed), ["t3", "t4", "t5", "t6"]);
  assert.equal(feed.getState().chat!.turns[1], kept, "an unchanged turn is the same object");
  assert.equal(feed.getState().chat!.nextBefore, 300);
  const state = feed.getState(); await feed.refresh();
  assert.equal(feed.getState(), state, "nothing changed, nothing is drawn");
});

test("more than one page of new messages leaves no hole", async () => {
  let live = chat("1", [turn(1)], null);
  const { feed } = feedWith((query) => query.before === 900 ? chat("x", [turn(2)], 500) : query.before === 500 ? chat("x", [turn(1)], null) : live);
  await feed.refresh();
  live = chat("2", [turn(4)], 900); await feed.refresh();
  assert.deepEqual(ids(feed), ["t1", "t2", "t4"]);
  assert.equal(feed.getState().chat!.nextBefore, null);
});

test("a failed read is shown, keeps the chat and clears with the next good one", async () => {
  let fail = false;
  const { feed } = feedWith(() => { if (fail) throw new Error("Generated read failure."); return chat(String(Math.random()), [turn(1)], null); });
  await feed.refresh(); fail = true;
  const log = console.error; console.error = () => {};
  try { await feed.refresh(); } finally { console.error = log; }
  assert.deepEqual([feed.getState().error, ids(feed)], ["Generated read failure.", ["t1"]]);
  fail = false; await feed.refresh();
  assert.equal(feed.getState().error, "");
});
