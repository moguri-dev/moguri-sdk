import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { MoguriError } from "./core.ts";

/** Protocol 149 (D146): notes for later. No model reads an idea until the user starts work on it. */
export const IDEA_LIMIT = 500;
export const IDEA_TEXT_MAX = 16_000;
const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const timestamp = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" });
const text = Type.String({ minLength: 1, maxLength: IDEA_TEXT_MAX });
const project = Type.Union([id, Type.Null()]);
export const IdeaSchema = object({
  version: Type.Literal(1), id, revision, profileId: id, text,
  /** Null: no project yet. Starting work looks at the text again. */
  projectId: project,
  status: Type.Union([Type.Literal("open"), Type.Literal("started"), Type.Literal("deleted")]),
  /** The chat that works on it, once started. */
  sessionId: Type.Union([id, Type.Null()]),
  createdAt: timestamp, updatedAt: timestamp,
});
export type Idea = Static<typeof IdeaSchema>;
export interface IdeaEventPayloads { "idea.recorded": { idea: Idea } }
const target = { ideaId: id, expectedRevision: revision };
export const IdeaCommandSchema = Type.Union([
  /** Without `projectId` the service looks for a project the text mentions; null means none. */
  object({ type: Type.Literal("idea.create"), text, projectId: Type.Optional(project) }),
  object({ type: Type.Literal("idea.update"), ...target, text: Type.Optional(text), projectId: Type.Optional(project) }),
  /** Records the chat that now works on the idea. The client creates the chat and sends the text. */
  object({ type: Type.Literal("idea.start"), ...target, sessionId: id }),
  object({ type: Type.Literal("idea.reopen"), ...target }),
  object({ type: Type.Literal("idea.delete"), ...target }),
]);
export type IdeaCommand = Static<typeof IdeaCommandSchema>;
export const isIdeaCommand = (command: { type: string }): command is IdeaCommand => command.type.startsWith("idea.");

export function projectIdea(previous: Idea | undefined, value: unknown): Idea {
  if (!Value.Check(IdeaSchema, value) || value.revision !== (previous?.revision ?? -1) + 1 || !value.text.trim() || (value.status === "started") !== (value.sessionId !== null) ||
    (previous ? previous.status === "deleted" || previous.id !== value.id || previous.profileId !== value.profileId || previous.createdAt !== value.createdAt || value.updatedAt < previous.updatedAt : value.status !== "open")) {
    throw new MoguriError("idea_corrupt", "An idea lost its owner, order or status. State was preserved.", 409);
  }
  return structuredClone(value);
}
