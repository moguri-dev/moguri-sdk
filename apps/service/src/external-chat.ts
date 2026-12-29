import type { FileHandle } from "node:fs/promises";
import {
  describeClaudeTool, EXTERNAL_CHAT_LIMITS, isRecord,
  type ExternalChat, type ExternalChatTask, type ExternalChatTool, type ExternalChatTurn,
} from "../../../packages/protocol/src/index.ts";

const CHUNK = 1024 * 1024, NEWLINE = 10;
/** Records Claude Code keeps beside the chat. They can be megabytes long, so they are skipped before they are parsed. */
const NOT_CHAT = /"type":"(?:api-request[a-z-]*|data-flow-records|call-started|file-history-[a-z]+|queue-operation|bridge-session)"/;
type Entry = Record<string, unknown>;
export interface TranscriptPage { entries: { offset: number; value: Entry }[]; nextBefore: number | null; readable: boolean; empty: boolean }

const blocks = (entry: Entry): Entry[] => {
  const content = isRecord(entry.message) ? entry.message.content : null;
  return Array.isArray(content) ? content.filter(isRecord) : [];
};
const weight = (entry: Entry): number => entry.type === "assistant" || entry.type === "user" ? Math.max(1, blocks(entry).filter((block) => block.type !== "tool_result").length) : entry.type === "attachment" ? 1 : 0;

/**
 * Reads whole lines backwards from `before` until the page is full. A page is only cut where no result on it waits for a tool call on
 * the page before, so a call and its result stay together. With `from` it also ends there.
 */
export async function readTranscriptPage(file: Pick<FileHandle, "read">, before: number, limit: number, options: { from?: number; scanBytes?: number } = {}): Promise<TranscriptPage> {
  const from = options.from !== undefined && options.from < before ? options.from : -1, scanBytes = options.scanBytes ?? EXTERNAL_CHAT_LIMITS.scanBytes;
  const entries: TranscriptPage["entries"] = [], waiting = new Set<string>();
  let position = before, rest: Buffer[] = [], count = 0, readable = false, empty = true, cut = before;
  const take = (line: Buffer, offset: number): boolean => read(line, offset) || offset === from;
  const read = (line: Buffer, offset: number): boolean => {
    cut = offset;
    if (!line.length) return false;
    empty = false;
    if (NOT_CHAT.test(line.subarray(0, 200).toString("utf8"))) { readable = true; return false; }
    let value: unknown;
    try { value = JSON.parse(line.toString("utf8")); } catch { return false; }
    if (!isRecord(value)) return false;
    readable = true;
    if (!["user", "assistant", "attachment", "pr-link"].includes(String(value.type)) || value.isSidechain === true) return false;
    entries.push({ offset, value }); count += weight(value);
    for (const block of blocks(value)) {
      if (block.type === "tool_result" && typeof block.tool_use_id === "string") waiting.add(block.tool_use_id);
      if (block.type === "tool_use" && typeof block.id === "string") waiting.delete(block.id);
    }
    return count >= limit && waiting.size === 0;
  };
  while (position > 0 && before - position < scanBytes) {
    const start = Math.max(0, position - CHUNK), chunk = Buffer.alloc(position - start);
    const { bytesRead } = await file.read(chunk, 0, chunk.length, start);
    if (bytesRead !== chunk.length) throw new Error("The transcript became shorter while it was read.");
    position = start;
    if (start > 0 && !chunk.includes(NEWLINE)) { rest.unshift(chunk); continue; }
    const buffer = Buffer.concat([chunk, ...rest]);
    let end = buffer.length;
    for (;;) {
      const newline = end > 0 ? buffer.lastIndexOf(NEWLINE, end - 1) : -1;
      if (newline < 0) break;
      if (take(buffer.subarray(newline + 1, end), start + newline + 1)) return { entries: entries.reverse(), nextBefore: cut || null, readable, empty };
      end = newline;
    }
    if (start === 0) take(buffer.subarray(0, end), 0);
    rest = [buffer.subarray(0, end)];
  }
  return { entries: entries.reverse(), nextBefore: position === 0 || cut === before ? null : cut, readable, empty };
}

const clip = (value: string, limit: number): string => value.length > limit ? Array.from(value.slice(0, limit * 2)).slice(0, limit).join("") : value;
const stamp = (value: unknown): string | null => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
const tokens = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
/** What the user typed, without the context and command wrappers Claude Code adds around it. */
export function spokenText(raw: string): string {
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(raw);
  if (command) return `${command[1]!.trim()} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(raw)?.[1]?.trim() ?? ""}`.trim();
  return raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<local-command-(stdout|stderr|caveat)>[\s\S]*?<\/local-command-\1>/g, "").trim();
}
const written = (content: unknown): { text: string; images: number } => typeof content === "string" ? { text: spokenText(content), images: 0 } : Array.isArray(content) ? {
  text: spokenText(content.flatMap((block) => isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n")),
  images: content.filter((block) => isRecord(block) && block.type === "image").length } : { text: "", images: 0 };
const resultText = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content) ? content.map((block) =>
  !isRecord(block) ? "" : typeof block.text === "string" ? block.text : block.type === "image" ? "[image]" : "").filter(Boolean).join("\n") : "";
const automatic = (origin: unknown): boolean => isRecord(origin) && typeof origin.kind === "string" && origin.kind !== "human";
/** One line for a turn Claude Code started by itself. */
const automaticText = (raw: string): string => /<summary>([\s\S]*?)<\/summary>/.exec(raw)?.[1]?.trim() || "Claude Code continued by itself.";
const taskStatus = (value: unknown): ExternalChatTask["status"] => value === "completed" || value === "done" ? "done" : value === "in_progress" ? "in_progress" : "pending";
function todoTasks(input: Record<string, unknown>): ExternalChatTask[] | null {
  return Array.isArray(input.todos) ? input.todos.flatMap((todo) => isRecord(todo) && typeof todo.content === "string" ? [{ text: clip(todo.content, 500), status: taskStatus(todo.status) }] : []).slice(0, 200) : null;
}

/** Folds transcript entries into chat turns. `running`: the session is working, so a call without a result is still going. */
export function foldTranscript(page: Pick<TranscriptPage, "entries" | "nextBefore">, options: { version: string; cwd: string; running: boolean }): ExternalChat {
  const turns: ExternalChatTurn[] = [], calls = new Map<string, ExternalChatTool>(), usage = new Map<string, { turn: ExternalChatTurn; value: Entry }>(), created = new Map<string, ExternalChatTask>(), pullRequests: string[] = [];
  let tasks: ExternalChatTask[] | null = null, branch: string | null = null, contextTokens: number | null = null;
  const open = (key: string, prompt: ExternalChatTurn["prompt"], at: string | null): ExternalChatTurn => {
    const turn: ExternalChatTurn = { id: key, prompt, parts: [], models: [], usage: null, startedAt: at, finishedAt: at };
    turns.push(turn); return turn;
  };
  for (const { offset, value } of page.entries) {
    const at = stamp(value.timestamp), key = typeof value.uuid === "string" ? value.uuid : `at-${offset}`;
    if (typeof value.gitBranch === "string" && value.gitBranch) branch = value.gitBranch;
    if (value.type === "pr-link") {
      if (typeof value.prUrl === "string" && /^https:\/\//.test(value.prUrl)) { const known = pullRequests.indexOf(value.prUrl); if (known >= 0) pullRequests.splice(known, 1); pullRequests.unshift(value.prUrl); }
      continue;
    }
    if (value.type === "attachment") {
      const queued = value.attachment;
      if (!isRecord(queued) || queued.type !== "queued_command" || queued.isMeta === true || automatic(queued.origin) || queued.commandMode === "task-notification") continue;
      const said = written(queued.prompt);
      if (said.text || said.images) (turns.at(-1) ?? open(key, null, at)).parts.push({ kind: "user", id: key, text: clip(said.text, EXTERNAL_CHAT_LIMITS.text), images: said.images, at });
      continue;
    }
    if (!isRecord(value.message)) continue;
    const message = value.message;
    if (value.type === "user") {
      for (const block of blocks(value)) {
        const call = block.type === "tool_result" && typeof block.tool_use_id === "string" ? calls.get(block.tool_use_id) : undefined;
        if (!call) continue;
        const output = resultText(block.content);
        call.status = block.is_error === true ? "failed" : "completed"; call.result = clip(output, EXTERNAL_CHAT_LIMITS.tool); call.clipped ||= output.length > EXTERNAL_CHAT_LIMITS.tool; call.finishedAt = at;
        const number = call.name === "TaskCreate" ? /#(\w+)/.exec(output)?.[1] : undefined, task = number ? created.get(call.id) : undefined;
        if (number && task) { created.delete(call.id); created.set(number, task); }
        if (turns.length && at) turns.at(-1)!.finishedAt = at;
      }
      if (value.isMeta === true || value.isCompactSummary === true) continue;
      const own = automatic(value.origin), raw = typeof message.content === "string" ? message.content : "", said = own ? { text: automaticText(raw), images: 0 } : written(message.content);
      if (said.text || said.images) open(key, { text: clip(said.text, EXTERNAL_CHAT_LIMITS.text), images: said.images, at, automatic: own }, at);
      continue;
    }
    const turn = turns.at(-1) ?? open(key, null, at);
    if (at) turn.finishedAt = at;
    if (typeof message.model === "string" && message.model !== "<synthetic>" && !turn.models.includes(message.model)) turn.models.push(message.model);
    if (isRecord(message.usage)) usage.set(typeof message.id === "string" ? message.id : key, { turn, value: message.usage });
    const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : blocks(value);
    parts.forEach((block: Entry, index) => {
      const part = `${key}:${index}`;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) turn.parts.push({ kind: "text", id: part, text: clip(block.text, EXTERNAL_CHAT_LIMITS.text), at });
      else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) turn.parts.push({ kind: "thought", id: part, text: clip(block.thinking, EXTERNAL_CHAT_LIMITS.text), at });
      else if (block.type === "tool_use" && typeof block.name === "string") {
        const input = isRecord(block.input) ? block.input : {}, described = describeClaudeTool(block.name, input, options.cwd), args = JSON.stringify(input, null, 2);
        const call: ExternalChatTool = { kind: "tool", id: typeof block.id === "string" ? block.id : part, name: block.name, activity: described.activity, label: described.label, subject: described.subject && clip(described.subject, 500),
          status: "running", arguments: clip(args, EXTERNAL_CHAT_LIMITS.tool), result: null, clipped: args.length > EXTERNAL_CHAT_LIMITS.tool, startedAt: at, finishedAt: null };
        turn.parts.push(call); calls.set(call.id, call);
        if (block.name === "TodoWrite") { tasks = todoTasks(input) ?? tasks; created.clear(); }
        if (block.name === "TaskCreate" && typeof input.subject === "string") created.set(call.id, { text: clip(input.subject, 500), status: "pending" });
        if (block.name === "TaskUpdate") {
          const number = String(input.taskId ?? ""), task = created.get(number);
          if (task && input.status === "deleted") created.delete(number);
          else if (task && input.status !== undefined) task.status = taskStatus(input.status);
        }
      }
    });
  }
  for (const { turn, value } of usage.values()) {
    const input = tokens(value.input_tokens), read = tokens(value.cache_read_input_tokens), write = tokens(value.cache_creation_input_tokens), sum = turn.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 0 };
    turn.usage = { inputTokens: sum.inputTokens + input + read + write, outputTokens: sum.outputTokens + tokens(value.output_tokens), cacheReadTokens: sum.cacheReadTokens + read, cacheWriteTokens: sum.cacheWriteTokens + write, calls: sum.calls + 1 };
    if (input + read + write) contextTokens = input + read + write;
  }
  const last = turns.at(-1);
  for (const turn of turns) for (const part of turn.parts) if (part.kind === "tool" && part.status === "running" && !(options.running && turn === last)) part.status = "unknown";
  return { version: options.version, turns, nextBefore: page.nextBefore, tasks: created.size ? [...(tasks ?? []), ...created.values()] : tasks, branch, contextTokens, pullRequests: pullRequests.slice(0, 20) };
}
