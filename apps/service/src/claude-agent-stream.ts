import { randomUUID } from "node:crypto";
import { MOGURI_HARNESS_WORK_RULES, type AgentWorkerMessage, type ClaudeWorkerStart } from "./agent-harness-protocol.ts";
import { CLAUDE_AGENT_MODELS } from "../../../packages/protocol/src/claude-agent.ts";
import { sameClaudeModel } from "../../../packages/protocol/src/claude-models.ts";
import { claudeLimit, claudePlanWindow, type HarnessLimitReport } from "./harness-limits.ts";
import type { SessionToolCommand } from "./harness-session-server.ts";
import { HARNESS_SESSION_SERVER, HARNESS_TOOL_TIMEOUT_MS } from "./harness-session-tools.ts";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const bounded = (value: string, limit: number) => value.length > limit ? `${value.slice(0, limit)}\n[truncated by Moguri]` : value;
export const CLAUDE_HOOK_ID = "moguri_pre_tool_use";
/** Every tool call is routed to Moguri's approval path, including calls the user's Claude settings would auto-allow. */
export const preToolUseAsk = () => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask" as const, permissionDecisionReason: "Moguri records and authorizes every Claude Agent tool call." } });
/**
 * Claude Code permission prompts that are not tool calls: they arrive with a fresh id and never get a tool_use block or tool_result.
 * The worker reports Moguri's decision as their result, so a settled grant is never left as an unconfirmed tool.
 */
export const CLAUDE_PERMISSION_PROMPTS: ReadonlyMap<string, (input: Record<string, unknown>) => string> = new Map([
  ["SandboxNetworkAccess", (input) => `sandbox network access${typeof input.host === "string" ? ` to ${input.host.slice(0, 256)}` : ""}`],
]);
export const MOGURI_CLAUDE_INSTRUCTIONS = `You are running inside Moguri, which records this session and authorizes every tool call. If Moguri denies a tool, do not retry it through another tool or a workaround; explain what you need instead. ${MOGURI_HARNESS_WORK_RULES}`;

/** The per-turn session tools as Claude Code MCP configuration: always listed, and never timed out while Moguri is still working on a call. */
export const claudeMcpServers = (tools: SessionToolCommand) => ({ [HARNESS_SESSION_SERVER]: { type: "stdio" as const, ...tools, timeout: HARNESS_TOOL_TIMEOUT_MS, alwaysLoad: true } });
/**
 * Claude Code settings Moguri passes for one turn, on top of the user's own settings files, or null for none. Both transports send this
 * one object (`--settings` and the SDK's `settings` option), so a later setting joins it and never adds a second argument.
 * D130: a pinned version clears the user's fallback models, so another model never answers in its place.
 */
export function claudeFlagSettings(start: Pick<ClaudeWorkerStart, "ultracode" | "model">): { ultracode?: true; fallbackModel?: string[] } | null {
  const settings = { ...(start.ultracode ? { ultracode: true as const } : {}), ...(claudePinned(start.model) ? { fallbackModel: [] } : {}) };
  return Object.keys(settings).length ? settings : null;
}
/** The version the user pinned, or null for an alias, which Claude Code resolves. */
export const claudePinned = (model: string): string | null => CLAUDE_AGENT_MODELS.some((entry) => entry.alias === model) ? null : model;
export function claudeStreamArgs(start: ClaudeWorkerStart, tools: SessionToolCommand | null = null): string[] {
  const settings = claudeFlagSettings(start);
  return ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--include-partial-messages",
    "--model", start.model, "--permission-prompt-tool", "stdio", "--permission-mode", start.readOnly ? "plan" : "default",
    "--setting-sources", "user,project,local", ...(settings ? ["--settings", JSON.stringify(settings)] : []), "--disallowedTools", "AskUserQuestion",
    ...(start.extraRoots?.length ? ["--add-dir", ...start.extraRoots] : []),
    "--append-system-prompt", start.appendSystemPrompt, ...(tools ? ["--mcp-config", JSON.stringify({ mcpServers: claudeMcpServers(tools) })] : []),
    ...(start.forkFrom ? ["--resume", start.forkFrom, "--fork-session"] : start.resume ? ["--resume", start.nativeSessionId] : ["--session-id", start.nativeSessionId])];
}
/** The prompt as Claude Code's user message; attached images go first as base64 image blocks, then the text. */
export const claudeUserMessage = (start: ClaudeWorkerStart) => ({
  type: "user", message: { role: "user", content: start.images?.length ? [
    ...start.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } })),
    ...(start.prompt ? [{ type: "text", text: start.prompt }] : []),
  ] : start.prompt }, parent_tool_use_id: null, session_id: start.forkFrom ? "" : start.nativeSessionId,
});
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => isObject(block) && block.type === "text" && typeof block.text === "string" ? block.text :
    isObject(block) && block.type === "image" ? "[image]" : "").filter(Boolean).join("\n");
}
export interface ClaudeResultSummary {
  outcome: "completed" | "failed" | "partial"; diagnostic: string | null; nativeSessionId: string;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null;
  harnessEstimatedUsd: number | null; numTurns: number | null; durationMs: number | null;
  contextTokens?: number | null; contextWindow?: number | null;
}
/** Tokens a main-agent API call held in context: its input, cache reads and writes, and its output. Null when any part is missing. */
export function claudeContextTokens(usage: unknown): number | null {
  if (!isObject(usage)) return null;
  const input = integer(usage.input_tokens), output = integer(usage.output_tokens);
  if (input === null || output === null) return null;
  return input + (integer(usage.cache_read_input_tokens) ?? 0) + (integer(usage.cache_creation_input_tokens) ?? 0) + output;
}
/** The context window Claude Code reported for `model` in a result's `modelUsage`. */
export function claudeContextWindow(modelUsage: unknown, model: string | null): number | null {
  if (!isObject(modelUsage) || !model) return null;
  const entry = modelUsage[model];
  return isObject(entry) ? integer(entry.contextWindow) : null;
}
export function summarizeResult(message: Json, nativeSessionId: string): ClaudeResultSummary {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let known = false;
  if (isObject(message.modelUsage)) for (const usage of Object.values(message.modelUsage)) {
    if (!isObject(usage)) continue;
    const input = integer(usage.inputTokens), output = integer(usage.outputTokens), read = integer(usage.cacheReadInputTokens), write = integer(usage.cacheCreationInputTokens);
    if (input === null || output === null) continue;
    known = true; totals.input += input; totals.output += output; totals.cacheRead += read ?? 0; totals.cacheWrite += write ?? 0;
  }
  const errors = Array.isArray(message.errors) ? message.errors.filter((error): error is string => typeof error === "string") : [];
  const success = message.subtype === "success" && message.is_error !== true;
  const limited = message.subtype === "error_max_turns" || message.subtype === "error_max_budget_usd";
  return {
    outcome: success ? "completed" : limited ? "partial" : "failed",
    diagnostic: success ? null : bounded(errors.join("\n") || (typeof message.result === "string" ? message.result : "") ||
      `Claude Code ended the turn with ${typeof message.subtype === "string" ? message.subtype : "an unknown result"}.`, 2000),
    nativeSessionId, inputTokens: known ? totals.input : null, outputTokens: known ? totals.output : null,
    cacheReadTokens: known ? totals.cacheRead : null, cacheWriteTokens: known ? totals.cacheWrite : null,
    harnessEstimatedUsd: typeof message.total_cost_usd === "number" && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0 ? message.total_cost_usd : null,
    numTurns: integer(message.num_turns), durationMs: integer(message.duration_ms),
  };
}

/** Normalizes Claude Code stream-json/Agent SDK messages into Moguri worker frames. */
export class ClaudeStreamNormalizer {
  result?: ClaudeResultSummary;
  initialized = false;
  private readonly steps = new Map<string, { stepId: string; blocks: Json[]; model: string | null }>();
  private readonly toolSteps = new Map<string, string>();
  private current?: string;
  private lastStep: string | null = null;
  private rateLimit: unknown = null;
  private limitReply = false;
  private context: number | null = null;
  private mainModel: string | null = null;
  private nativeSessionId: string | null;
  /** `forkFrom` set: the session is a copy of that one and Claude Code names it, so the first init decides the ID. */
  constructor(nativeSessionId: string, private readonly emit: (message: AgentWorkerMessage) => void, private readonly forkFrom?: string,
    private readonly pinned: string | null = null) { this.nativeSessionId = forkFrom ? null : nativeSessionId; }
  /** D130: the turn ends when Claude Code reports another version than the pinned one. Its own placeholder names prove nothing. */
  private requirePinned(model: unknown): void {
    if (this.pinned && typeof model === "string" && !sameClaudeModel(this.pinned, model)) {
      throw new Error(`Claude Code used ${model.slice(0, 128)} instead of ${this.pinned}, so Moguri stopped the turn. Choose another Claude Agent model for this chat.`);
    }
  }
  stepFor(toolUseId: string): string | null { return this.toolSteps.get(toolUseId) ?? this.lastStep; }
  private begin(messageId: string, model: string | null) {
    let step = this.steps.get(messageId);
    if (!step) {
      step = { stepId: randomUUID(), blocks: [], model };
      this.steps.set(messageId, step);
      this.emit({ kind: "agent.step", stepId: step.stepId });
    }
    this.current = messageId; this.lastStep = step.stepId;
    return step;
  }
  private flush(step: { stepId: string; blocks: Json[]; model: string | null }) {
    const text = step.blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => String(block.text)).join("");
    const reasoning = step.blocks.filter((block) => block.type === "thinking" && typeof block.thinking === "string").map((block) => String(block.thinking)).join("\n");
    const toolCalls = step.blocks.filter((block) => block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string")
      .map((block) => ({ id: String(block.id), name: String(block.name), arguments: isObject(block.input) ? block.input : {} }));
    this.emit({ kind: "agent.response", stepId: step.stepId, text: bounded(text, 500 * 1024), reasoning: bounded(reasoning, 500 * 1024), toolCalls, model: step.model });
  }
  handle(raw: unknown): void {
    if (!isObject(raw)) return;
    const subagent = typeof raw.parent_tool_use_id === "string";
    if (raw.type === "system" && raw.subtype === "init") {
      if (this.nativeSessionId === null) {
        if (typeof raw.session_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw.session_id) || raw.session_id === this.forkFrom) {
          throw new Error("Claude Code did not start a copy of the session under a new ID. Nothing was taken over.");
        }
        this.nativeSessionId = raw.session_id;
      }
      if (raw.session_id !== this.nativeSessionId) throw new Error("Claude Code started a different native session than Moguri bound. No session was adopted.");
      this.requirePinned(raw.model);
      // Claude Code repeats init for internal follow-up turns (for example after a background task ends); the binding is already adopted.
      if (this.initialized) return;
      this.initialized = true;
      this.emit({ kind: "agent.initialized", nativeSessionId: this.nativeSessionId, model: typeof raw.model === "string" ? raw.model.slice(0, 256) : null });
      return;
    }
    if (raw.type === "system" && raw.subtype === "compact_boundary" && !subagent) {
      const metadata = isObject(raw.compact_metadata) ? raw.compact_metadata : {};
      this.context = null;
      this.emit({ kind: "agent.compacted", trigger: metadata.trigger === "manual" ? "manual" : "auto", preTokens: integer(metadata.pre_tokens) });
      return;
    }
    if (raw.type === "stream_event" && !subagent && isObject(raw.event)) {
      const event = raw.event;
      if (event.type === "message_start" && isObject(event.message)) this.requirePinned(event.message.model);
      if (event.type === "message_start" && isObject(event.message) && typeof event.message.id === "string") {
        this.begin(event.message.id, typeof event.message.model === "string" ? event.message.model : null);
      } else if (event.type === "content_block_delta" && isObject(event.delta) && event.delta.type === "text_delta" &&
        typeof event.delta.text === "string" && event.delta.text && this.current) {
        const step = this.steps.get(this.current)!;
        for (let offset = 0; offset < event.delta.text.length; offset += 64 * 1024) this.emit({ kind: "agent.delta", stepId: step.stepId, text: event.delta.text.slice(offset, offset + 64 * 1024) });
      }
      return;
    }
    if (raw.type === "assistant" && !subagent && isObject(raw.message) && Array.isArray(raw.message.content)) {
      this.requirePinned(raw.message.model);
      const message = raw.message, id = typeof message.id === "string" ? message.id : randomUUID();
      const step = this.begin(id, typeof message.model === "string" ? message.model : null);
      this.limitReply = raw.error === "rate_limit";
      if (typeof message.model === "string") this.mainModel = message.model;
      const used = claudeContextTokens(message.usage);
      if (used !== null) this.context = used;
      const incoming = (message.content as unknown[]).filter(isObject);
      const cumulative = step.blocks.length > 0 && incoming.length >= step.blocks.length && JSON.stringify(incoming[0]) === JSON.stringify(step.blocks[0]);
      step.blocks = cumulative ? incoming : [...step.blocks, ...incoming];
      for (const block of incoming) if (block.type === "tool_use" && typeof block.id === "string") this.toolSteps.set(block.id, step.stepId);
      this.flush(step);
      return;
    }
    if (raw.type === "user" && isObject(raw.message) && Array.isArray(raw.message.content)) {
      for (const block of raw.message.content) if (isObject(block) && block.type === "tool_result" && typeof block.tool_use_id === "string") {
        this.emit({ kind: "agent.tool_result", callId: block.tool_use_id, text: bounded(toolResultText(block.content), 256 * 1024), isError: block.is_error === true });
      }
      return;
    }
    if (raw.type === "rate_limit_event") {
      // A later window that is still allowed must not hide the one that stopped the turn.
      if (claudeLimit(raw.rate_limit_info) || !claudeLimit(this.rateLimit)) this.rateLimit = raw.rate_limit_info;
      const window = claudePlanWindow(raw.rate_limit_info);
      if (window) this.emit({ kind: "agent.plan_usage", plan: null, windows: [window] });
      return;
    }
    if (raw.type === "result") {
      if (this.nativeSessionId === null) throw new Error("Claude Code reported a result before it named its session. Nothing was adopted.");
      this.result = { ...summarizeResult(raw, this.nativeSessionId), contextTokens: this.context, contextWindow: claudeContextWindow(raw.modelUsage, this.mainModel) };
      // A turn whose last reply is Claude Code's own limit notice did not finish its work, whatever the result says.
      if (this.limitReply && this.result.outcome === "completed") this.result = { ...this.result, outcome: "partial", diagnostic: "Claude Code stopped at its usage limit." };
    }
  }
  /** The usage limit that ended this turn, or null when it finished or failed for another reason. */
  get limit(): HarnessLimitReport | null { return this.result && this.result.outcome !== "completed" ? claudeLimit(this.rateLimit) : null; }
}

/** Arguments for the separate naming call: print mode, the same model, no tools, no saved Claude Code session. */
export const claudeTitleArgs = (start: ClaudeWorkerStart & { title: NonNullable<ClaudeWorkerStart["title"]> }) => ["-p", "--model", start.model,
  ...(claudePinned(start.model) ? ["--settings", JSON.stringify({ fallbackModel: [] })] : []),
  "--output-format", "json", "--max-turns", "1", "--tools", "", "--no-session-persistence", "--system-prompt", start.title.systemPrompt];
/** Reads Claude Code's print-mode JSON result into a bounded title and its usage. Returns null when no valid title came back. */
export function claudeTitleResult(output: string): { title: string; inputTokens: number | null; outputTokens: number | null; harnessEstimatedUsd: number | null } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return null; }
  if (!isObject(parsed) || parsed.is_error === true || typeof parsed.result !== "string") return null;
  const text = parsed.result.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let title: unknown;
  try { const value: unknown = JSON.parse(text); title = isObject(value) ? value.title : null; } catch { return null; }
  if (typeof title !== "string") return null;
  const clean = title.trim();
  if (!clean || clean.length > 80 || !clean.isWellFormed() || /[\u0000-\u001f\u007f]/.test(clean)) return null;
  const usage = isObject(parsed.usage) ? parsed.usage : {};
  const input = integer(usage.input_tokens);
  return { title: clean, inputTokens: input === null ? null : input + (integer(usage.cache_read_input_tokens) ?? 0) + (integer(usage.cache_creation_input_tokens) ?? 0),
    outputTokens: integer(usage.output_tokens),
    harnessEstimatedUsd: typeof parsed.total_cost_usd === "number" && Number.isFinite(parsed.total_cost_usd) && parsed.total_cost_usd >= 0 ? parsed.total_cost_usd : null };
}
