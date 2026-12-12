import { Type, type Static } from "typebox";
import type { PublicMessage } from "./index.ts";

/**
 * External agent harnesses (Claude Code, Codex) run the user's own installed CLI. The harness owns its
 * model calls and tool execution; Moguri owns sessions, approvals, cancellation records and history.
 * See docs/architecture/agent-harnesses.md.
 */
export const AGENT_HARNESSES = ["claude-agent", "codex-agent", "antigravity-agent", "gemini-agent"] as const;
export type AgentHarness = typeof AGENT_HARNESSES[number];
export const AgentHarnessSchema = Type.Union([Type.Literal("claude-agent"), Type.Literal("codex-agent"), Type.Literal("antigravity-agent"), Type.Literal("gemini-agent")]);
export const AgentTransportSchema = Type.Union([Type.Literal("sdk"), Type.Literal("stream-json"), Type.Literal("app-server"), Type.Literal("acp")]);
export type AgentTransport = Static<typeof AgentTransportSchema>;
export const AgentAuthMethodSchema = Type.Union([
  Type.Literal("none"), Type.Literal("claude.ai"), Type.Literal("oauth_token"), Type.Literal("api_key"), Type.Literal("api_key_helper"),
  Type.Literal("third_party"), Type.Literal("chatgpt"), Type.Literal("unknown"),
]);
export type AgentAuthMethod = Static<typeof AgentAuthMethodSchema>;
export const AgentSessionBindingSchema = Type.Object({
  harness: AgentHarnessSchema,
  nativeSessionId: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
  modelId: Type.String({ minLength: 1, maxLength: 128 }),
  transport: AgentTransportSchema,
  executable: Type.Object({ path: Type.String({ minLength: 1, maxLength: 4096 }), version: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
  authMethod: AgentAuthMethodSchema,
  root: Type.String({ minLength: 1, maxLength: 4096 }),
  resumed: Type.Boolean(),
}, { additionalProperties: false });
export type AgentSessionBinding = Static<typeof AgentSessionBindingSchema>;
const tokens = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]);
/** Claude Code and Codex usage totals are cumulative for the native session; ACP agents report the prompt's own usage. */
export const AgentUsageSchema = Type.Object({
  harness: AgentHarnessSchema,
  nativeSessionId: Type.String({ minLength: 1, maxLength: 128 }),
  inputTokens: tokens, outputTokens: tokens, cacheReadTokens: tokens, cacheWriteTokens: tokens,
  /** The harness's own estimate when it reports one. It is neither provider-reported nor billed cost. */
  harnessEstimatedUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  numTurns: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  durationMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  outcome: Type.String({ minLength: 1, maxLength: 64 }),
  /**
   * Protocol 131 (D96): tokens in the model's context after the turn's last main-agent call (input, cache reads, cache writes and output),
   * and the context window Claude Code reported for that model. Absent when the harness does not report them; null when unknown.
   */
  contextTokens: Type.Optional(tokens),
  contextWindow: Type.Optional(tokens),
}, { additionalProperties: false });
export type AgentUsage = Static<typeof AgentUsageSchema>;
export const AgentCompactionTriggerSchema = Type.Union([Type.Literal("auto"), Type.Literal("manual")]);
export type AgentCompactionTrigger = Static<typeof AgentCompactionTriggerSchema>;
/** Protocol 131 (D96): the latest context filling a harness reported for the session's bound native session, and its compactions. */
export interface AgentContext {
  harness: AgentHarness; nativeSessionId: string;
  usedTokens: number | null; contextWindow: number | null; observedAt: string;
  compactions: number; lastCompaction: { trigger: AgentCompactionTrigger; preTokens: number | null; at: string } | null;
}
export interface AgentEventPayloads {
  "agent.session_bound": { binding: AgentSessionBinding };
  "agent.step_started": { harness: AgentHarness; modelId: string };
  "agent.message": { harness: AgentHarness; message: PublicMessage; contextDigest: string };
  "agent.usage": { usage: AgentUsage };
  /** Protocol 131 (D96): the harness compacted its own context (Claude Code `compact_boundary`), automatically or on `/compact`. */
  "agent.compacted": { harness: AgentHarness; nativeSessionId: string; trigger: AgentCompactionTrigger; preTokens: number | null };
  /**
   * Protocol 128: the chat title the session's own harness model wrote for the first prompt, in a separate tool-less call. Its usage is the
   * harness's estimate, not a bill. It applies only over the untouched factory title.
   */
  "agent.title_reported": { harness: AgentHarness; title: string; expectedTitleRevision: number;
    inputTokens: number | null; outputTokens: number | null; harnessEstimatedUsd: number | null };
}
export const agentEventTypes = ["agent.session_bound", "agent.step_started", "agent.message", "agent.usage", "agent.title_reported", "agent.compacted"] as const;
/** A bounded single-line chat title: the same shape the naming model must return. */
export const validChatTitle = (title: string): boolean => title.length > 0 && title.length <= 80 && title === title.trim() && title.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(title);
const HARNESS_LABELS: Record<AgentHarness, { name: string; product: string }> = {
  "claude-agent": { name: "Claude Agent", product: "Claude Code" },
  "codex-agent": { name: "Codex Agent", product: "Codex" },
  "antigravity-agent": { name: "Antigravity Agent", product: "Antigravity CLI" },
  "gemini-agent": { name: "Gemini CLI Agent", product: "Gemini CLI" },
};
export const agentHarnessName = (harness: AgentHarness) => HARNESS_LABELS[harness].name;
export const agentHarnessOf = (modelId: string | null | undefined): AgentHarness | null =>
  AGENT_HARNESSES.find((harness) => modelId?.startsWith(`${harness}.`)) ?? null;
/** Harness models are selectable chat sessions only, never naming, compaction, routing or helper models. */
export const isAgentHarnessModel = (model: { id: string; source?: string } | null | undefined): boolean =>
  Boolean(model && ((AGENT_HARNESSES as readonly string[]).includes(model.source ?? "") || agentHarnessOf(model.id)));
export const agentHarnessProduct = (harness: AgentHarness) => HARNESS_LABELS[harness].product;
