import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { HOST_PATH } from "../../../packages/protocol/src/core.ts";
import { ClaudeAgentTransportSchema } from "../../../packages/protocol/src/index.ts";
import { EXTRA_WORKTREE_RULE } from "../../../packages/protocol/src/session-lifecycle.ts";
import { HarnessSessionToolSchema } from "./harness-session-tools.ts";
import { PUSH_RULE } from "./push-method.ts";

/** Work rules every agent harness receives with Moguri's own instructions. */
export const MOGURI_HARNESS_WORK_RULES = [
  "Read, search and list files with your native tools (for example Read, Grep and Glob) or tools Moguri exposes to you, not shell commands such as cat, head, tail, sed, awk, grep, rg, find or ls; keep the shell for builds, tests, git and programs you need to run.",
  "Create and change files with your native file tools (for example Write and Edit), never with shell redirection, heredocs or cat/echo/printf into files.",
  "Stay inside this session's working directory and never edit another repository or folder from here. If work belongs to another repository, do not hand it to the user: start a linked session there yourself with the start_project_session tool of the moguri_session MCP server, follow it with wait_session and use its result. Ask the user to import or create the project in Moguri only when that tool says the project is not in Moguri, or when you do not have the tool.",
  "When the user asks for a brand-new repository, create it with the create_repository tool of the moguri_session MCP server, not with gh repo create: Moguri asks the user, sets up the folder, adds it as a project and moves this session under it when the turn ends. It is private unless the user's own prompt says public.",
  EXTRA_WORKTREE_RULE,
  PUSH_RULE,
  "Finish what you start in this turn. Do not end a turn with a promise such as \"I'll do X when Y finishes\": run the command you depend on in the foreground and then do X. For CI, a release or a later time, register it with the session_watch tool of the moguri_session MCP server instead of polling or leaving a watcher running, then end the turn: Moguri resumes this session with the actual results. Never report a result you have not read.",
].join(" ");
/** What one message may carry to a harness; the start frame's 1 MiB prompt also holds labels and up to 64 KiB of earlier transcript. */
export const HARNESS_INPUT_BYTES = 900 * 1024;
const id = Type.String({ minLength: 1, maxLength: 256 });
const text = Type.String({ maxLength: 512 * 1024 });
const call = Type.Object({ id, name: Type.String({ minLength: 1, maxLength: 256 }), arguments: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false });
const tokens = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
const outcome = Type.Union([Type.Literal("completed"), Type.Literal("stopped"), Type.Literal("failed"), Type.Literal("partial")]);
export const ClaudeWorkerStartSchema = Type.Object({
  kind: Type.Literal("claude.start"),
  transport: ClaudeAgentTransportSchema,
  executable: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  environment: Type.Record(Type.String(), Type.String()),
  root: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  /** Empty only when the user sent images without text. */
  prompt: Type.String({ maxLength: 1024 * 1024 }),
  /** An alias, or an exact version passed to Claude Code unchanged (D130). */
  model: Type.String({ minLength: 1, maxLength: 128 }),
  nativeSessionId: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }),
  resume: Type.Boolean(),
  /** D127: start as a copy of this earlier native session (`--resume <id> --fork-session`). Claude Code assigns the copy's ID. */
  forkFrom: Type.Optional(Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" })),
  readOnly: Type.Boolean(), askMoguri: Type.Optional(Type.Literal(true)), group: Type.Optional(Type.Literal(true)),
  appendSystemPrompt: Type.String({ maxLength: 16 * 1024 }),
  /** D99: folders outside `root` the agent may also use, such as the session's temporary folder. */
  extraRoots: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }), { maxItems: 8 })),
  /** PNG images the user attached to this prompt, as base64, in attachment order. */
  images: Type.Optional(Type.Array(Type.Object({ mediaType: Type.Literal("image/png"), data: Type.String({ minLength: 1, maxLength: 12 * 1024 * 1024 }) }, { additionalProperties: false }), { maxItems: 16 })),
  /** D125: start Claude Code with its Ultracode setting on. Absent leaves the user's own Claude settings alone. */
  ultracode: Type.Optional(Type.Literal(true)),
  /** Protocol 128: name the chat from this first prompt with one separate tool-less call of the same model. */
  title: Type.Optional(Type.Object({ prompt: Type.String({ minLength: 1, maxLength: 16 * 1024 }), systemPrompt: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false })),
}, { additionalProperties: false });
export type ClaudeWorkerStart = Static<typeof ClaudeWorkerStartSchema>;
export const CodexWorkerStartSchema = Type.Object({
  kind: Type.Literal("codex.start"),
  executable: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  environment: Type.Record(Type.String(), Type.String()),
  root: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  prompt: Type.String({ minLength: 1, maxLength: 1024 * 1024 }),
  model: Type.String({ minLength: 1, maxLength: 256 }),
  /** A Codex thread to resume; null starts a new thread whose ID Codex assigns. */
  threadId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
  readOnly: Type.Boolean(), askMoguri: Type.Optional(Type.Literal(true)), group: Type.Optional(Type.Literal(true)),
  developerInstructions: Type.String({ maxLength: 16 * 1024 }),
  clientVersion: Type.String({ minLength: 1, maxLength: 64 }),
  /** D101: extra folders the workspace-write sandbox may write, such as the common Git folders of the chat's worktrees. */
  writableRoots: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }), { maxItems: 8 })),
}, { additionalProperties: false });
export type CodexWorkerStart = Static<typeof CodexWorkerStartSchema>;
/** Protocol 124 (D79). One ACP agent turn: `agy acp` or `gemini --acp`. */
export const AcpWorkerStartSchema = Type.Object({
  kind: Type.Literal("acp.start"),
  harness: Type.Union([Type.Literal("antigravity-agent"), Type.Literal("gemini-agent")]),
  executable: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  args: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 4 }),
  environment: Type.Record(Type.String(), Type.String()),
  root: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH }),
  prompt: Type.String({ minLength: 1, maxLength: 1024 * 1024 }),
  /** The agent's model ID to select; empty keeps the agent's own default. */
  model: Type.String({ maxLength: 256 }),
  /** An ACP session to load; null starts a new session whose ID the agent assigns. */
  sessionId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
  readOnly: Type.Boolean(), askMoguri: Type.Optional(Type.Literal(true)), group: Type.Optional(Type.Literal(true)),
  instructions: Type.String({ maxLength: 16 * 1024 }),
  clientVersion: Type.String({ minLength: 1, maxLength: 64 }),
}, { additionalProperties: false });
export type AcpWorkerStart = Static<typeof AcpWorkerStartSchema>;
export const AgentApprovalReplySchema = Type.Union([
  Type.Object({ allow: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object({ allow: Type.Literal(false), message: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
]);
export type AgentApprovalReply = Static<typeof AgentApprovalReplySchema>;
export const AgentHostToolReplySchema = Type.Object({ text: Type.String({ maxLength: 256 * 1024 }), isError: Type.Boolean() }, { additionalProperties: false });
export type AgentHostToolReply = Static<typeof AgentHostToolReplySchema>;
export const AgentParentMessageSchema = Type.Union([
  ClaudeWorkerStartSchema,
  CodexWorkerStartSchema,
  AcpWorkerStartSchema,
  Type.Object({ kind: Type.Literal("reply"), requestId: id, value: Type.Optional(Type.Unknown()), error: Type.Optional(Type.String({ maxLength: 4096 })) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("stop") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("control-lost") }, { additionalProperties: false }),
]);
export type AgentParentMessage = Static<typeof AgentParentMessageSchema>;
export const AgentWorkerMessageSchema = Type.Union([
  Type.Object({ kind: Type.Literal("agent.process"), pid: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.initialized"), nativeSessionId: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
    model: Type.Union([Type.String({ maxLength: 256 }), Type.Null()]) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.step"), stepId: id }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.delta"), stepId: id, text: Type.String({ minLength: 1, maxLength: 64 * 1024 }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.response"), stepId: id, text, reasoning: text, toolCalls: Type.Array(call, { maxItems: 128 }), model: Type.Union([Type.String({ maxLength: 256 }), Type.Null()]) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.approval"), requestId: id, stepId: Type.Union([id, Type.Null()]), call }, { additionalProperties: false }),
  /** D91: run one granted Moguri session tool. `callId` is null when the harness asked for approval itself (Claude Code). */
  Type.Object({ kind: Type.Literal("agent.host_tool"), requestId: id, tool: HarnessSessionToolSchema,
    callId: Type.Union([id, Type.Null()]), arguments: Type.Record(Type.String(), Type.Unknown()) }, { additionalProperties: false }),
  /** `autonomous` marks a tool the harness ran under its own policy without asking Moguri (for example, Codex commands its own policy allowed). */
  Type.Object({ kind: Type.Literal("agent.tool_result"), callId: id, text, isError: Type.Boolean(), autonomous: Type.Optional(Type.Literal(true)),
    /** The harness's own record of a session tool Moguri already reviewed and ran for it. */
    hosted: Type.Optional(Type.Literal(true)) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.result"), nativeSessionId: id, outcome, diagnostic: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
    inputTokens: tokens, outputTokens: tokens, cacheReadTokens: tokens, cacheWriteTokens: tokens,
    harnessEstimatedUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]), numTurns: tokens, durationMs: tokens,
    contextTokens: Type.Optional(tokens), contextWindow: Type.Optional(tokens) }, { additionalProperties: false }),
  /** D96: the harness compacted its context (Claude Code `compact_boundary`). */
  Type.Object({ kind: Type.Literal("agent.compacted"), trigger: Type.Union([Type.Literal("auto"), Type.Literal("manual")]), preTokens: tokens }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("agent.title"), title: Type.String({ minLength: 1, maxLength: 80 }), inputTokens: tokens, outputTokens: tokens,
    harnessEstimatedUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]) }, { additionalProperties: false }),
  /** D92: the harness ended this turn at its usage limit. `resetsAt` is epoch milliseconds. */
  Type.Object({ kind: Type.Literal("agent.limit"), resetsAt: tokens, resumable: Type.Boolean() }, { additionalProperties: false }),
  /** D104: subscription limits the harness reported during this turn. `usedPercent` is 0 to 100 and `resetsAt` epoch milliseconds. */
  Type.Object({ kind: Type.Literal("agent.plan_usage"), plan: Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()]),
    windows: Type.Array(Type.Object({ id: Type.String({ minLength: 1, maxLength: 80 }), model: Type.Union([Type.String({ minLength: 1, maxLength: 80 }), Type.Null()]),
      minutes: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      status: Type.Union([Type.Literal("allowed"), Type.Literal("warning"), Type.Literal("rejected"), Type.Null()]),
      usedPercent: Type.Union([Type.Number({ minimum: 0, maximum: 100 }), Type.Null()]), resetsAt: tokens }, { additionalProperties: false }), { maxItems: 40 }) }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("ack") }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal("finished"), requestId: id, outcome, diagnostic: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]) }, { additionalProperties: false }),
]);
export type AgentWorkerMessage = Static<typeof AgentWorkerMessageSchema>;
export const agentWorkerMessage = (value: unknown): AgentWorkerMessage | null => Value.Check(AgentWorkerMessageSchema, value) ? value : null;
export const agentParentMessage = (value: unknown): AgentParentMessage | null => Value.Check(AgentParentMessageSchema, value) ? value : null;
