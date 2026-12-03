import assert from "node:assert/strict";
import test from "node:test";
import { claudeTitleArgs, claudeTitleResult, ClaudeStreamNormalizer } from "../apps/service/src/claude-agent-stream.ts";
import type { AgentWorkerMessage, ClaudeWorkerStart } from "../apps/service/src/agent-harness-protocol.ts";

const nativeSessionId = "00000000-0000-4000-8000-000000000001";

test("Claude Code naming is one tool-less, unsaved print call of the session model and returns only a bounded title", () => {
  const start = { model: "opus", title: { prompt: "{}", systemPrompt: "Generated naming prompt" } } as ClaudeWorkerStart & { title: NonNullable<ClaudeWorkerStart["title"]> };
  const args = claudeTitleArgs(start);
  assert.deepEqual(args.slice(0, 3), ["-p", "--model", "opus"]);
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(args.includes("--no-session-persistence"));
  const result = claudeTitleResult(JSON.stringify({ type: "result", is_error: false, result: "```json\n{\"title\":\"Generated phone gateway\"}\n```",
    usage: { input_tokens: 30, cache_read_input_tokens: 5, output_tokens: 9 }, total_cost_usd: 0.002 }));
  assert.deepEqual(result, { title: "Generated phone gateway", inputTokens: 35, outputTokens: 9, harnessEstimatedUsd: 0.002 });
  for (const output of ["not json", JSON.stringify({ is_error: true, result: "{\"title\":\"x\"}" }), JSON.stringify({ result: "{\"title\":\"\"}" }),
    JSON.stringify({ result: `{"title":"${"x".repeat(81)}"}` }), JSON.stringify({ result: "Generated plain text" })]) assert.equal(claudeTitleResult(output), null, output);
});

test("a repeated Claude Code init for the bound native session is adopted once, not as a second session", () => {
  const sent: AgentWorkerMessage[] = [];
  const normalizer = new ClaudeStreamNormalizer(nativeSessionId, (message) => sent.push(message));
  normalizer.handle({ type: "system", subtype: "init", session_id: nativeSessionId, model: "generated" });
  normalizer.handle({ type: "system", subtype: "init", session_id: nativeSessionId, model: "generated" });
  assert.equal(sent.filter((message) => message.kind === "agent.initialized").length, 1);
  assert.throws(() => normalizer.handle({ type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000002" }), /different native session/);
});
