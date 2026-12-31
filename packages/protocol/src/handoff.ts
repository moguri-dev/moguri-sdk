import { Type, type Static } from "typebox";
import { AGENT_HARNESSES, agentHarnessName, agentHarnessOf } from "./agent-harness.ts";
import { MoguriError } from "./core.ts";
import type { ModelInfo, Session, Snapshot } from "./index.ts";

/** Protocol 149 (D148): another model or custom agent takes a chat's task over, or gives a second opinion on it. */
export const HANDOFF_NOTE_BYTES = 6000;
const id = Type.String({ minLength: 1, maxLength: 128 });
export const HandoffKindSchema = Type.Union([Type.Literal("handoff"), Type.Literal("advice")]);
export type HandoffKind = Static<typeof HandoffKindSchema>;
export const HandoffTargetSchema = Type.Union([
  Type.Object({ modelId: Type.String({ minLength: 1, maxLength: 512 }) }, { additionalProperties: false }),
  Type.Object({ personaId: id }, { additionalProperties: false }),
]);
export type HandoffTarget = Static<typeof HandoffTargetSchema>;
export const HandoffCommandSchema = Type.Object({
  type: Type.Literal("session.handoff"), sessionId: id, kind: HandoffKindSchema, target: HandoffTargetSchema,
  /** All the new chat learns about the old one, beside the files. */
  note: Type.String({ minLength: 1, maxLength: HANDOFF_NOTE_BYTES }),
}, { additionalProperties: false });
export type HandoffCommand = Static<typeof HandoffCommandSchema>;
export const SessionHandoffSchema = Type.Object({
  kind: HandoffKindSchema, targetSessionId: id, modelId: Type.Union([Type.String({ maxLength: 512 }), Type.Null()]),
  personaId: Type.Union([id, Type.Null()]), at: Type.String({ minLength: 20, maxLength: 32 }),
}, { additionalProperties: false });
export type SessionHandoff = Static<typeof SessionHandoffSchema>;
export interface HandoffEventPayloads { "session.handed_off": { handoff: SessionHandoff } }

const encoder = new TextEncoder();
/** At most `bytes` of UTF-8, never half a character, with a mark when something was cut. */
function short(text: string, bytes: number): string {
  const clean = text.trim();
  if (encoder.encode(clean).length <= bytes) return clean;
  let end = 0, used = 0;
  for (const character of clean) { used += encoder.encode(character).length; if (used > bytes - 6) break; end += character.length; }
  return `${clean.slice(0, end).trimEnd()} (cut)`;
}
export interface HandoffNoteFacts {
  kind?: HandoffKind;
  /** The user's own words: what to do next, or what to give an opinion on. */
  note?: string;
  git?: { branch: string; status: string } | null;
}
/** A first version of the note from what the chat already holds. No model writes it, and the user may change it before it is sent. */
export function handoffNote(session: Session, questions: Snapshot["questions"], facts: HandoffNoteFacts = {}): string {
  const said = session.messages.filter((message) => message.role === "user" && message.text.trim() && !message.text.trim().startsWith("/"));
  const goal = said[0]?.text, latest = said.length > 1 ? said.at(-1)!.text : undefined;
  const reply = session.messages.findLast((message) => message.role === "assistant" && message.text.trim())?.text;
  const open = questions.filter((question) => question.sessionId === session.id && question.status === "open");
  const steps = session.taskPlan?.steps ?? [], left = steps.filter((step) => step.status !== "done"), files = facts.git?.status.split("\n").filter((line) => line.trim() && !line.startsWith("##")) ?? [];
  const section = (title: string, body: string | undefined, bytes: number) => body?.trim() ? `## ${title}\n${short(body, bytes)}` : "";
  return short([
    section("Goal", goal ?? session.title, 1200),
    section("Latest request", latest, 700),
    section("State", [
      facts.git ? `Branch ${facts.git.branch}. ${files.length ? `${files.length} uncommitted ${files.length === 1 ? "change stays" : "changes stay"} in the folder. Do not discard ${files.length === 1 ? "it" : "them"}:\n${files.slice(0, 20).join("\n")}${files.length > 20 ? `\nand ${files.length - 20} more` : ""}` : "Nothing is uncommitted."}` : "",
      session.prUrl ? `Pull request: ${session.prUrl}` : "", session.workItemUrl ? `Work item: ${session.workItemUrl}` : "",
      reply ? `Last reply of the previous agent:\n${short(reply, 1200)}` : "",
    ].filter(Boolean).join("\n\n"), 2300),
    section("Open questions", open.map((question) => `- ${question.question}`).join("\n"), 500),
    section(facts.kind === "advice" ? "Question" : "Next steps", facts.note?.trim() || (facts.kind === "advice" ? "Is this the right approach? What is wrong, missing or risky?" :
      left.length ? left.map((step) => `- ${step.text}`).join("\n") : "Continue the work until the goal is met."), 1000),
  ].filter(Boolean).join("\n\n"), HANDOFF_NOTE_BYTES);
}
/** The new chat's first prompt. */
export function handoffPrompt(kind: HandoffKind, title: string, note: string): string {
  return `${kind === "handoff" ? `You take over the task of the chat "${title}". You work in the same folder and branch. You have this note and the files, not the earlier conversation. Check the actual state before you change anything.` :
    `Give a second opinion on the work of the chat "${title}". You are read-only: look at the files, change nothing. Say what you would do differently and why, most important first. The work stays with that chat.`}\n\n${note.trim()}`;
}

type TargetState = Pick<Snapshot, "personas" | "sessions"> & { provider: { models: ModelInfo[] } };
/** What `/handoff codex`, `/handoff @reviewer` or `/handoff MODEL_ID` names. A harness gives the model last used with it, else its first. */
export function handoffTarget(state: TargetState, name: string): HandoffTarget {
  const wanted = name.trim().toLowerCase(), { models } = state.provider;
  if (wanted.startsWith("@")) {
    const persona = state.personas.find((value) => value.handle.toLowerCase() === wanted.slice(1) && value.status === "enabled");
    if (!persona) throw new MoguriError("handoff_target", `No enabled custom agent is called ${name.trim()}.`, 404);
    return { personaId: persona.id };
  }
  const exact = models.find((model) => model.id.toLowerCase() === wanted) ?? models.find((model) => model.name.toLowerCase() === wanted);
  if (exact) return { modelId: exact.id };
  const harness = AGENT_HARNESSES.find((value) => [value, value.replace(/-agent$/, ""), agentHarnessName(value).toLowerCase()].includes(wanted));
  if (!harness) throw new MoguriError("handoff_target", `"${name.trim()}" is no agent, connected model or custom agent. Use for example codex, a model ID or @handle.`, 404);
  const own = models.filter((model) => agentHarnessOf(model.id) === harness);
  if (!own.length) throw new MoguriError("handoff_target", `${agentHarnessName(harness)} has no model available. Set it up in Settings first.`, 409);
  const used = [...state.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).find((session) => own.some((model) => model.id === session.controls.modelId))?.controls.modelId;
  return { modelId: used ?? own[0]!.id };
}
