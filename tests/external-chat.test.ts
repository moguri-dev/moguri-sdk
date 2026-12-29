import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { externalSessionActions, joinExternalChat, type ExternalChat, type ExternalChatTool } from "../packages/protocol/src/index.ts";
import { foldTranscript, readTranscriptPage, spokenText } from "../apps/service/src/external-chat.ts";
import { externalFixture, NATIVE } from "./fixtures/external-sessions.ts";

const at = (second: number) => new Date(Date.UTC(2030, 0, 1, 10, 0, second)).toISOString();
const user = (uuid: string, content: unknown, second: number, rest = {}) => ({ type: "user", uuid, timestamp: at(second), message: { role: "user", content }, ...rest });
const assistant = (uuid: string, content: unknown[], second: number, rest = {}) => ({ type: "assistant", uuid, timestamp: at(second), gitBranch: "feat/generated", message: { id: `msg-${uuid}`, role: "assistant", model: "claude-generated-1", content,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, ...rest } });
const call = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: unknown, second: number, failed = false) => user(`r-${id}`, [{ type: "tool_result", tool_use_id: id, content, ...(failed ? { is_error: true } : {}) }], second);
const lines = (entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const CWD = "/generated/work/app";
const session = [
  user("u1", "Fix the generated parser<system-reminder>context</system-reminder>", 1),
  user("meta", "generated meta", 1, { isMeta: true }),
  { type: "api-request-blob", message: { role: "user", content: "x".repeat(3 * 1024 * 1024) } },
  assistant("a1", [{ type: "thinking", thinking: "Generated thought" }, { type: "text", text: "On **it**." }, call("c1", "Read", { file_path: `${CWD}/src/parser.ts` })], 2),
  result("c1", [{ type: "text", text: "file text" }], 3),
  assistant("a2", [call("c2", "Bash", { command: "npm test" })], 4),
  { type: "attachment", uuid: "q1", timestamp: at(5), attachment: { type: "queued_command", commandMode: "prompt", prompt: "Also the docs", origin: { kind: "human" } } },
  { type: "attachment", uuid: "q2", timestamp: at(5), attachment: { type: "queued_command", commandMode: "task-notification", prompt: "<task-notification>", origin: { kind: "task-notification" } } },
  result("c2", "1 failing", 6, true),
  { type: "pr-link", prUrl: "https://github.com/generated-owner/fixture/pull/7", timestamp: at(6) },
  user("n1", "<task-notification><summary>Generated build finished</summary></task-notification>", 7, { origin: { kind: "task-notification" } }),
  assistant("a3", [call("c3", "TodoWrite", { todos: [{ content: "Parser", status: "completed" }, { content: "Docs", status: "in_progress" }] }), call("c4", "mcp__generated__lookup", { q: "x" })], 8),
  result("c3", "ok", 8),
];
async function withFile<T>(text: string, use: (file: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "moguri-external-chat-"))), path = join(directory, "t.jsonl");
  await writeFile(path, text);
  const file = await open(path, "r");
  try { return await use(file, (await file.stat()).size); } finally { await file.close(); await rm(directory, { recursive: true, force: true }); }
}
const fold = (page: Awaited<ReturnType<typeof readTranscriptPage>>, running = true) => foldTranscript(page, { version: "v", cwd: CWD, running });
const tool = (chat: ExternalChat, id: string) => chat.turns.flatMap((turn) => turn.parts).find((part): part is ExternalChatTool => part.kind === "tool" && part.id === id)!;

test("a transcript becomes chat turns with thoughts, tool calls, results, mid-turn prompts and tasks", async () => {
  const chat = await withFile(lines(session), async (file, size) => fold(await readTranscriptPage(file, size, 200)));
  assert.deepEqual(chat.turns.map((turn) => [turn.prompt?.text, turn.prompt?.automatic]), [["Fix the generated parser", false], ["Generated build finished", true]]);
  assert.deepEqual(chat.turns[0]!.parts.map((part) => part.kind === "tool" ? `${part.label}: ${part.subject}` : `${part.kind}: ${part.text}`),
    ["thought: Generated thought", "text: On **it**.", "Read file: src/parser.ts", "Run command: npm test", "user: Also the docs"]);
  assert.deepEqual([tool(chat, "c1").status, tool(chat, "c1").result, tool(chat, "c2").status, tool(chat, "c2").result, tool(chat, "c4").status], ["completed", "file text", "failed", "1 failing", "running"]);
  assert.deepEqual([tool(chat, "c4").activity, tool(chat, "c4").subject], ["mcp", "generated / lookup"]);
  assert.deepEqual(chat.tasks, [{ text: "Parser", status: "done" }, { text: "Docs", status: "in_progress" }]);
  assert.deepEqual(chat.turns[0]!.usage, { inputTokens: 260, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 40, calls: 2 });
  assert.deepEqual([chat.branch, chat.contextTokens, chat.nextBefore, chat.pullRequests], ["feat/generated", 130, null, ["https://github.com/generated-owner/fixture/pull/7"]]);
});

test("a call without a result is only running while its session works", async () => {
  const chat = await withFile(lines(session), async (file, size) => fold(await readTranscriptPage(file, size, 200), false));
  assert.equal(tool(chat, "c4").status, "unknown");
});

test("pages never split a call from its result and join back into the whole chat", async () => {
  await withFile(lines(session), async (file, size) => {
    const whole = fold(await readTranscriptPage(file, size, 200));
    for (const limit of [1, 2, 3, 5]) {
      let page = await readTranscriptPage(file, size, limit), chat = fold(page), pages = 1;
      while (chat.nextBefore !== null) {
        const before = chat.nextBefore;
        page = await readTranscriptPage(file, before, limit);
        assert.ok(page.nextBefore === null || page.nextBefore < before); assert.ok(++pages < 20);
        chat = joinExternalChat(fold(page), chat);
      }
      assert.deepEqual(chat.turns.map((turn) => [turn.id, turn.prompt, turn.parts.map((part) => part.id), turn.usage]), whole.turns.map((turn) => [turn.id, turn.prompt, turn.parts.map((part) => part.id), turn.usage]), `limit ${limit}`);
      assert.deepEqual([tool(chat, "c1").result, tool(chat, "c2").result], ["file text", "1 failing"]);
    }
  });
});

test("a half-written last line and a scan that reaches its limit are not errors", async () => {
  await withFile(`${lines(session)}{"type":"assistant","mess`, async (file, size) => assert.equal(fold(await readTranscriptPage(file, size, 200)).turns.length, 2));
  await withFile(lines(session), async (file, size) => {
    const page = await readTranscriptPage(file, size, 200, { scanBytes: 1024 });
    assert.ok(page.nextBefore !== null && page.nextBefore > 0);
    assert.equal(fold(page).turns[0]?.prompt?.automatic ?? null, null, "the page starts inside the first turn");
  });
});

test("a refresh from the shown start keeps earlier pages in place while the transcript grows", async () => {
  await withFile(lines(session), async (file, size) => {
    const shown = await readTranscriptPage(file, size, 3), from = shown.nextBefore!;
    assert.ok(from > 0);
    const grown = await readTranscriptPage(file, size, 500, { from });
    assert.deepEqual([grown.nextBefore, grown.entries.length], [from, shown.entries.length]);
    assert.equal((await readTranscriptPage(file, size, 500, { from: 0 })).nextBefore, null);
    const earlier = await readTranscriptPage(file, from, 500, { from: 0 });
    assert.equal(joinExternalChat(fold(earlier), fold(grown)).turns.length, 2);
  });
});

test("command wrappers read as what the user typed", () => {
  assert.equal(spokenText("<command-message>x</command-message><command-name>/review</command-name><command-args>7 --fix</command-args>"), "/review 7 --fix");
  assert.equal(spokenText("<local-command-stdout>done</local-command-stdout>"), "");
});

test("the service finds the transcript without the hook, answers null when nothing changed, and only reads the session's folder", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), work = join(fixture.directory, "work"), folder = join(fixture.home, ".claude", "projects", (await realpath(fixture.directory)).replace(/[^a-zA-Z0-9]/g, "-") + "-work");
    await mkdir(join(work, "src"), { recursive: true }); await mkdir(folder, { recursive: true });
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", work]);
    await writeFile(join(work, "src", "a.txt"), "generated text\n"); await writeFile(join(work, ".env"), "GENERATED=1\n");
    await writeFile(join(folder, `${NATIVE.terminal}.jsonl`), lines(session));
    await fixture.hook(port, "Stop", { session_id: NATIVE.terminal, cwd: await realpath(work) });
    const record = fixture.external().sessions[0]!, id = record.id;
    assert.equal(record.transcriptPath, null);
    assert.equal(externalSessionActions(record, { enabled: true, hooksInstalled: false }).transcript.available, true);
    const read = await fixture.runtime.query({ type: "external.chat", id });
    assert.ok(read.type === "external.chat" && read.chat);
    assert.equal(read.chat.turns.length, 2);
    assert.deepEqual(await fixture.runtime.query({ type: "external.chat", id, known: read.chat.version }), { type: "external.chat", chat: null });
    assert.ok(!JSON.stringify(fixture.events).includes("Fix the generated parser"), "nothing is stored");
    const files = await fixture.runtime.query({ type: "external.files", id, path: "." });
    assert.deepEqual(files.type === "external.files" && files.entries, ["src/"]);
    const file = await fixture.runtime.query({ type: "external.file", id, path: "src/a.txt" });
    assert.equal(file.type === "external.file" && file.text, "generated text\n");
    const git = await fixture.runtime.query({ type: "external.git", id, diff: true });
    assert.match(git.type === "external.git" ? git.status : "", /src/);
    await assert.rejects(fixture.runtime.query({ type: "external.file", id, path: "../outside.txt" }));
    await assert.rejects(fixture.runtime.query({ type: "external.file", id, path: ".env" }));
  } finally { await fixture.close(); }
});
