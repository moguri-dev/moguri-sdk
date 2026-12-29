import { Type, type Static } from "typebox";
import type { ActivityKind } from "./activity.ts";

/**
 * Protocol 148 (D136): an external session's own transcript as a chat (`docs/architecture/external-sessions.md`), and read-only looks
 * into its folder. Read on demand for display; nothing here is stored.
 */
export const EXTERNAL_CHAT_LIMITS = {
  /** Messages, thoughts and tool calls one page aims for. A page never splits a tool call from its result, so it can hold more. */
  page: 200, pageMax: 500,
  /** Characters of one message or thought, and of one tool call's arguments or result. */
  text: 64 * 1024, tool: 8 * 1024,
  /** Bytes one read may look through; a transcript also holds large records that are not part of the chat. */
  scanBytes: 48 * 1024 * 1024,
} as const;
const id = Type.String({ minLength: 1, maxLength: 128 });
const object = <T extends Parameters<typeof Type.Object>[0]>(properties: T) => Type.Object(properties, { additionalProperties: false });
export const ExternalChatQuerySchemas = [
  /**
   * One page of the chat, newest first page by default. `before` is an earlier page's `nextBefore`; `known` is the `version` already shown.
   * `from` is where the shown page starts (its `nextBefore`, or 0): a refresh then begins at the same place, so earlier pages still fit.
   */
  object({ type: Type.Literal("external.chat"), id, before: Type.Optional(Type.Integer({ minimum: 1 })), from: Type.Optional(Type.Integer({ minimum: 0 })), known: Type.Optional(Type.String({ maxLength: 64 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: EXTERNAL_CHAT_LIMITS.pageMax })) }),
  object({ type: Type.Literal("external.git"), id, diff: Type.Boolean() }),
  object({ type: Type.Literal("external.files"), id, path: Type.String({ minLength: 1, maxLength: 4096 }) }),
  object({ type: Type.Literal("external.file"), id, path: Type.String({ minLength: 1, maxLength: 4096 }) }),
] as const;
export type ExternalChatQuery = Static<(typeof ExternalChatQuerySchemas)[number]>;

export interface ExternalChatTool {
  kind: "tool"; id: string; name: string;
  activity: ActivityKind; label: string; subject: string | null;
  /** `unknown`: no result is in the transcript and the session has moved on. */
  status: "running" | "completed" | "failed" | "unknown";
  arguments: string; result: string | null;
  /** The arguments or the result were longer than shown. */
  clipped: boolean;
  startedAt: string | null; finishedAt: string | null;
}
export type ExternalChatPart =
  | { kind: "text" | "thought"; id: string; text: string; at: string | null }
  /** Something the user wrote while the turn was running. */
  | { kind: "user"; id: string; text: string; images: number; at: string | null }
  | ExternalChatTool;
export interface ExternalChatUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; calls: number }
export interface ExternalChatTurn {
  id: string;
  /** Null when the turn began on an earlier page. `automatic`: Claude Code started it, for example when background work ended. */
  prompt: { text: string; images: number; at: string | null; automatic: boolean } | null;
  parts: ExternalChatPart[];
  models: string[];
  usage: ExternalChatUsage | null;
  startedAt: string | null; finishedAt: string | null;
}
export interface ExternalChatTask { text: string; status: "pending" | "in_progress" | "done" }
export interface ExternalChat {
  /** Changes when the transcript changes. */
  version: string;
  turns: ExternalChatTurn[];
  /** Pass as `before` for the page before this one; null at the start of the transcript. */
  nextBefore: number | null;
  /** Claude's task list as last written on this page; null when the page holds none. */
  tasks: ExternalChatTask[] | null;
  branch: string | null;
  /** Tokens the last model call read, which is how full the context was. */
  contextTokens: number | null;
  /** Pull requests Claude Code linked to this session, latest first. */
  pullRequests: string[];
}
export type ExternalChatResponse =
  | { type: "external.chat"; chat: ExternalChat | null }
  | { type: "external.git"; branch: string; repository: string | null; status: string; diff: string }
  | { type: "external.files"; path: string; entries: string[] }
  | { type: "external.file"; path: string; text: string; digest: string; bytes: number };

const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;
/** How a Claude Code tool call reads in a chat, in the same words as Moguri's own tools. */
export function describeClaudeTool(name: string, input: Record<string, unknown>, cwd = ""): { activity: ActivityKind; label: string; subject: string | null } {
  const raw = text(input.file_path) ?? text(input.notebook_path) ?? text(input.path), root = cwd.replace(/[\\/]+$/, "");
  const path = raw && root && (raw.startsWith(`${root}/`) || raw.startsWith(`${root}\\`)) ? raw.slice(root.length + 1) : raw;
  switch (name) {
    case "Read": case "NotebookRead": return { activity: "read-file", label: "Read file", subject: path };
    case "Write": return { activity: "create-file", label: "Write file", subject: path };
    case "Edit": case "MultiEdit": case "NotebookEdit": return { activity: "edit-file", label: "Edit file", subject: path };
    case "Glob": case "Grep": case "LS": return { activity: "search-files", label: name === "LS" ? "List files" : "Search files", subject: text(input.pattern) ?? path };
    case "Bash": case "PowerShell": return { activity: "command", label: "Run command", subject: text(input.command) };
    case "BashOutput": case "TaskOutput": case "Monitor": return { activity: "command", label: name === "Monitor" ? "Watch command" : "Read command output", subject: text(input.description) ?? text(input.bash_id) ?? text(input.task_id) };
    case "WebSearch": return { activity: "search-web", label: "Search web", subject: text(input.query) };
    case "WebFetch": return { activity: "search-web", label: "Read web page", subject: text(input.url) };
    case "Skill": return { activity: "load-skill", label: "Load skill", subject: text(input.skill) ?? text(input.command) };
    case "ToolSearch": return { activity: "search-skills", label: "Find tools", subject: text(input.query) };
    case "Task": case "Agent": return { activity: "tool", label: "Run agent", subject: text(input.description) ?? text(input.subagent_type) };
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "TaskList": case "TaskGet": return { activity: "tool", label: "Update tasks", subject: text(input.subject) };
    case "AskUserQuestion": {
      const first: unknown = Array.isArray(input.questions) ? input.questions[0] : null;
      return { activity: "ask-user", label: "Asked user", subject: first && typeof first === "object" ? text(Reflect.get(first, "question")) : null };
    }
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return mcp ? { activity: "mcp", label: "Use MCP tool", subject: `${mcp[1]} / ${mcp[2]}` } : { activity: "tool", label: "Use tool", subject: name };
}
/** Puts an earlier page in front of what is shown. A turn split over two pages becomes one again. */
export function joinExternalChat(earlier: ExternalChat, shown: ExternalChat): ExternalChat {
  const head = earlier.turns.at(-1), tail = shown.turns[0], split = head && tail && !tail.prompt;
  const usage = split && (head.usage || tail.usage) ? [head.usage, tail.usage].reduce<ExternalChatUsage>((sum, value) => value ? { inputTokens: sum.inputTokens + value.inputTokens, outputTokens: sum.outputTokens + value.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + value.cacheReadTokens, cacheWriteTokens: sum.cacheWriteTokens + value.cacheWriteTokens, calls: sum.calls + value.calls } : sum,
  { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 }) : null;
  const turns = split ? [...earlier.turns.slice(0, -1), { ...head, parts: [...head.parts, ...tail.parts], models: [...new Set([...head.models, ...tail.models])], usage, finishedAt: tail.finishedAt ?? head.finishedAt }, ...shown.turns.slice(1)] :
    [...earlier.turns, ...shown.turns];
  return { ...shown, turns, nextBefore: earlier.nextBefore, tasks: shown.tasks ?? earlier.tasks, pullRequests: [...new Set([...shown.pullRequests, ...earlier.pullRequests])] };
}
