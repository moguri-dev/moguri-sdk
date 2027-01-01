import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { MoguriError } from "./core.ts";
import { sessionPullRequestStates } from "./session-status.ts";
import { parseSlashInput } from "./queued-commands.ts";
import { slashCommands } from "./slash-commands.ts";
import { sentPromptText, type Attachment } from "./inputs.ts";
import type { PullRequestLink } from "./workspace.ts";
import type { WorkflowKind } from "./workflows.ts";
import type { Session, Snapshot } from "./index.ts";

/** Protocol 150 (D151): one conversation that hands work to the right project. Off by default. */
export const ONE_CHAT_PARALLEL = 4;
export const ONE_CHAT_ROUTES = 4;
/** The mode has no model choice: Kupo with Dynamic workflow. */
export const ONE_CHAT_CONTROLS = { modelId: "kupo", kupoMode: "dynamic" } as const;
const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const timestamp = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
const task = Type.String({ minLength: 1, maxLength: 8000 });
export const ExperimentSettingsSchema = object({ oneChat: Type.Optional(Type.Boolean()) });
export const RouteWorkSchema = object({
  routes: Type.Array(Type.Union([
    object({ action: Type.Literal("start"), project: Type.String({ minLength: 1, maxLength: 200 }), title: Type.String({ minLength: 1, maxLength: 80 }), task }),
    object({ action: Type.Literal("continue"), taskId: id, task }),
  ]), { minItems: 1, maxItems: ONE_CHAT_ROUTES }),
});
export type RouteWork = Static<typeof RouteWorkSchema>;
export const ROUTE_WORK_DESCRIPTION = "Hand the user's message to one to four projects. start opens a new task in a project (ID or exact name) with a short title; continue gives an earlier task more to do. task is a clear instruction in the user's language. The agent also gets the user's own words and attachments. Its result reaches the user directly.";
/** A task the chat started: an ordinary session. `itemIds` are the prompts the router sent to it, oldest first. */
export const OneChatTaskSchema = object({ sessionId: id, projectId: id, feedSessionId: id, itemIds: Type.Array(id, { minItems: 1, maxItems: 1000 }), createdAt: timestamp, routedAt: timestamp });
export type OneChatTask = Static<typeof OneChatTaskSchema>;
/** Two tasks of one project that changed the same files. Each pair is reported once. */
export const OneChatOverlapSchema = object({ projectId: id, earlierSessionId: id, laterSessionId: id, files: Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: 20 }), count: Type.Integer({ minimum: 1 }), at: timestamp });
export type OneChatOverlap = Static<typeof OneChatOverlapSchema>;
export interface OneChatState { /** The feed chat, once opened. */ sessionId: string | null; tasks: OneChatTask[]; overlaps: OneChatOverlap[] }
export interface OneChatEventPayloads {
  "one_chat.opened": { sessionId: string };
  "one_chat.routed": { task: OneChatTask };
  "one_chat.overlapped": { overlap: OneChatOverlap };
}
/** Returns the feed chat, and creates it the first time or after it was deleted. */
export const OneChatCommandSchema = object({ type: Type.Literal("one_chat.open") });
export type OneChatCommand = Static<typeof OneChatCommandSchema>;

const corrupt = (): never => { throw new MoguriError("one_chat_corrupt", "The single chat's record lost its owner or order. State was preserved.", 409); };
export function projectOneChat(state: OneChatState, event: { event_type: string; payload: unknown }): OneChatState {
  if (event.event_type === "one_chat.opened") {
    const { sessionId } = event.payload as OneChatEventPayloads["one_chat.opened"];
    return Value.Check(id, sessionId) ? { ...state, sessionId } : corrupt();
  }
  if (event.event_type === "one_chat.routed") {
    const { task } = event.payload as OneChatEventPayloads["one_chat.routed"], previous = state.tasks.find((value) => value.sessionId === task?.sessionId);
    if (!Value.Check(OneChatTaskSchema, task) || (previous ? previous.projectId !== task.projectId || previous.createdAt !== task.createdAt || task.routedAt < previous.routedAt || task.itemIds.length !== previous.itemIds.length + 1 : task.itemIds.length !== 1)) return corrupt();
    return { ...state, tasks: [...state.tasks.filter((value) => value !== previous), structuredClone(task)] };
  }
  const { overlap } = event.payload as OneChatEventPayloads["one_chat.overlapped"];
  if (!Value.Check(OneChatOverlapSchema, overlap) || overlap.earlierSessionId === overlap.laterSessionId || overlapReported(state, overlap.earlierSessionId, overlap.laterSessionId)) return corrupt();
  return { ...state, overlaps: [...state.overlaps, structuredClone(overlap)] };
}
export const overlapReported = (state: Pick<OneChatState, "overlaps">, a: string, b: string): boolean =>
  state.overlaps.some((value) => value.earlierSessionId === a && value.laterSessionId === b || value.earlierSessionId === b && value.laterSessionId === a);
export const oneChatEnabled = (snapshot: Pick<Snapshot, "settings">): boolean => snapshot.settings.values.experiments?.oneChat === true;
/** The feed chat while the mode is on. With the mode off it is an ordinary chat. */
export const isOneChatFeed = (snapshot: Pick<Snapshot, "settings" | "oneChat">, sessionId: string): boolean => oneChatEnabled(snapshot) && snapshot.oneChat.sessionId === sessionId;

/** Commands that say how to do the work. In the one chat's box they travel with the message to the project's agent. */
const WORK_COMMANDS = ["review", "security", "performance", "debug", "impeccable", "spar", "critique", "roast-me", "fix-ci", "fix-conflicts", "address-review"] as const satisfies readonly WorkflowKind[];
export const ONE_CHAT_COMMANDS: readonly string[] = [...WORK_COMMANDS, "stop"];
/** A reply goes to one task's own chat, which can also continue after an error. */
export const ONE_CHAT_REPLY_COMMANDS: readonly string[] = [...ONE_CHAT_COMMANDS, "continue"];
/** The commands a one chat box offers, in the order of the full list. */
export const oneChatCommands = (reply = false): { name: string; description: string }[] =>
  slashCommands.filter((command) => (reply ? ONE_CHAT_REPLY_COMMANDS : ONE_CHAT_COMMANDS).includes(command.name)).map(({ name, description }) => ({ name, description }));
/** Why this text cannot be sent from the one chat, or null. Every other command needs a panel, a picker or a chat the mode does not show. */
export function oneChatCommandProblem(text: string, reply = false): string | null {
  if (!text.startsWith("/")) return null;
  const slash = parseSlashInput(text), name = slash?.name, allowed = reply ? ONE_CHAT_REPLY_COMMANDS : ONE_CHAT_COMMANDS;
  if (name && ["spar", "critique", "roast-me"].includes(name) && !slash.argument.trim()) return `Write what it is about after /${name}. Nothing was sent.`;
  return name && allowed.includes(name) ? null :
    `${name ? `/${name}` : "This command"} does not work in one chat. Use ${allowed.map((value) => `/${value}`).join(", ")}, or switch to the standard view. Nothing was sent.`;
}
/** The work command a message starts with. */
export const oneChatWorkflow = (text: string): WorkflowKind | undefined => WORK_COMMANDS.find((value) => value === parseSlashInput(text)?.name);

export type OneChatCardState = "working" | "waiting" | "needs_you" | "done" | "failed" | "stopped";
export interface OneChatCard {
  sessionId: string; projectId: string; title: string; state: OneChatCardState;
  /** Why it waits, failed or needs the user. */
  reason: string | null;
  /** The agent's last reply, word for word. */
  reply: string | null;
  pullRequests: PullRequestLink[]; routedAt: string; updatedAt: string;
}
export interface OneChatProject { projectId: string; name: string; cards: OneChatCard[]; state: OneChatCardState; updatedAt: string }
export type OneChatEntry =
  | { kind: "user"; id: string; text: string; attachments: Attachment[]; at: string }
  | { kind: "moguri"; id: string; text: string; at: string }
  | { kind: "tasks"; id: string; sessionIds: string[]; at: string }
  | { kind: "overlap"; id: string; overlap: OneChatOverlap; at: string };
/** `waiting` are messages that were sent and not routed yet. */
export interface OneChatView { entries: OneChatEntry[]; waiting: { id: string; text: string; attachments: Attachment[] }[]; projects: OneChatProject[]; cards: OneChatCard[]; busy: boolean }

export function oneChatCard(snapshot: Snapshot, session: Session, routedAt: string): OneChatCard {
  const pullRequests = sessionPullRequestStates(session, snapshot), checks = pullRequests.filter((link) => link.state === "open").map((link) => link.checks);
  const card = (state: OneChatCardState, reason: string | null = null): OneChatCard => ({ sessionId: session.id, projectId: session.projectId ?? "", title: session.title, state, reason,
    reply: session.messages.findLast((message) => message.role === "assistant" && message.text.trim() && !(session.turnId && message.turnId === session.turnId))?.text ?? null, pullRequests, routedAt, updatedAt: session.updatedAt });
  if (session.pendingApproval) return card("needs_you", "It asks for your approval.");
  if (session.pendingQuestionId || session.status === "waiting_input") return card("needs_you", "It asks a question.");
  if (session.status === "running" || session.status === "stopping") return card("working");
  if (session.queue.some((item) => !item.held)) return card(session.status === "queued" || session.status === "idle" ? "waiting" : "working", "It starts when another task finishes.");
  if (session.status === "failed" || session.status === "partial") return card("failed", session.lastError ?? "It ended without a result.");
  if (session.status === "stopped") return card("stopped");
  if (checks.some((value) => value?.failed)) return card("needs_you", "A check on its pull request failed.");
  if (checks.some((value) => value?.running)) return card("waiting", "Checks are running on its pull request.");
  return card(session.status === "idle" ? "waiting" : "done");
}
/** Whether a feed turn handed work over. */
export const handedOver = (feed: Session, turnId: string): boolean => {
  const calls = new Set(feed.messages.flatMap((message) => message.turnId === turnId ? (message.toolCalls ?? []).filter((call) => call.name === "route_work").map((call) => call.id) : []));
  return feed.messages.some((message) => message.role === "tool" && message.turnId === turnId && calls.has(message.id) && (message.outcome ?? "completed") === "completed");
};
const URGENCY: OneChatCardState[] = ["needs_you", "failed", "working", "waiting", "stopped", "done"];
/** Everything the single chat shows, from the snapshot alone, so every client shows the same. */
export function oneChatView(snapshot: Snapshot): OneChatView {
  const feed = snapshot.sessions.find((session) => session.id === snapshot.oneChat.sessionId);
  const tasks = snapshot.oneChat.tasks.flatMap((task) => { const session = snapshot.sessions.find((value) => value.id === task.sessionId); return session ? [{ task, session }] : []; });
  const cards = tasks.map(({ task, session }) => oneChatCard(snapshot, session, task.routedAt)).sort((a, b) => b.routedAt.localeCompare(a.routedAt));
  const entries: OneChatEntry[] = [];
  for (const message of feed?.messages ?? []) {
    const at = message.timestamp;
    if (message.role === "user") entries.push({ kind: "user", id: message.id, text: sentPromptText(message), attachments: message.attachments ?? [], at });
    // The router's own words count only when it handed nothing over.
    else if (message.role === "assistant" && message.text.trim() && !handedOver(feed!, message.turnId)) {
      entries.push({ kind: "moguri", id: message.id, text: message.text, at });
    }
  }
  const groups = new Map<string, string[]>();
  for (const { task } of tasks) if (task.feedSessionId === feed?.id) groups.set(task.routedAt, [...groups.get(task.routedAt) ?? [], task.sessionId]);
  for (const [at, sessionIds] of groups) entries.push({ kind: "tasks", id: `tasks:${at}`, sessionIds, at });
  for (const overlap of snapshot.oneChat.overlaps) entries.push({ kind: "overlap", id: `overlap:${overlap.earlierSessionId}:${overlap.laterSessionId}`, overlap, at: overlap.at });
  const projects = [...new Set(cards.map((card) => card.projectId))].map((projectId): OneChatProject => {
    const own = cards.filter((card) => card.projectId === projectId);
    return { projectId, name: snapshot.projects.find((project) => project.id === projectId)?.name ?? "Removed project", cards: own,
      state: URGENCY.find((state) => own.some((card) => card.state === state))!, updatedAt: own.map((card) => card.updatedAt).sort().at(-1)! };
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { entries: entries.map((entry, index) => ({ entry, index })).sort((a, b) => a.entry.at.localeCompare(b.entry.at) || a.index - b.index).map(({ entry }) => entry),
    waiting: (feed?.queue ?? []).filter((item) => !item.held).map(({ id, text, attachments }) => ({ id, text, attachments })), projects, cards, busy: Boolean(feed?.turnId || feed?.queue.some((item) => !item.held)) };
}
/** Ideas for what to do next, from what the snapshot already knows. None starts anything until the user picks it. */
export function oneChatSuggestions(snapshot: Snapshot, limit = 4): { id: string; text: string }[] {
  const { cards } = oneChatView(snapshot), named = (card: OneChatCard) => snapshot.projects.find((project) => project.id === card.projectId)?.name ?? "the project";
  const found: { id: string; text: string }[] = [];
  for (const card of cards) {
    if (card.pullRequests.some((link) => link.state === "open" && link.checks?.failed)) found.push({ id: `ci:${card.sessionId}`, text: `Fix the failed checks of "${card.title}" in ${named(card)}` });
    else if (card.state === "failed" || card.state === "stopped") found.push({ id: `continue:${card.sessionId}`, text: `Keep working on "${card.title}" in ${named(card)}` });
  }
  for (const idea of snapshot.ideas) if (idea.status === "open") found.push({ id: `idea:${idea.id}`, text: idea.text.split("\n")[0]!.slice(0, 120) });
  const recent = [...new Set([...cards.map((card) => card.projectId), ...snapshot.sessions.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)).flatMap((session) => session.projectId ? [session.projectId] : [])])]
    .flatMap((projectId) => snapshot.projects.filter((project) => project.id === projectId));
  for (const project of recent.slice(0, 2)) found.push({ id: `security:${project.id}`, text: `Fix all open vulnerabilities in ${project.name}` }, { id: `dependencies:${project.id}`, text: `Update the dependencies of ${project.name}` }, { id: `roadmap:${project.id}`, text: `What is next on the roadmap of ${project.name}?` });
  return found.slice(0, limit);
}
