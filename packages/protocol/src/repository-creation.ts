import { Type, type Static, type TSchema } from "typebox";
import { HOST_PATH_LINE } from "./core.ts";

const object = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const id = Type.String({ minLength: 1, maxLength: 128 });
const owner = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}$", description: "The GitHub user or organization that will own the repository. Always explicit." });
const name = Type.String({ pattern: "^(?!\\.{1,2}$)[A-Za-z0-9_.-]{1,100}$", description: "The repository name, without the owner." });
const visibility = Type.Union([Type.Literal("private"), Type.Literal("public")], { description: "private unless the user's own prompt says public." });
const description = Type.String({ maxLength: 350, pattern: "^[^\\u0000-\\u001f\\u007f]*$" });

/** Protocol 137 (D114): the tool a chat calls when the user asks for a new repository. */
export const REPOSITORY_CREATION_TOOL = "create_repository";
/** The call as a client sees it in an approval: Moguri's own loop uses the bare name, agent harnesses the `moguri_session` MCP name. */
export const isRepositoryCreationCall = (call: { name: string }): boolean =>
  call.name === REPOSITORY_CREATION_TOOL || call.name === `mcp__moguri_session__${REPOSITORY_CREATION_TOOL}`;
export const CREATE_REPOSITORY_DESCRIPTION = "Create a NEW GitHub repository because the user asked for one, set up its local folder (git init and the origin remote; nothing is committed or pushed), add it to Moguri as a project and move this chat under that project when this turn ends. Use this instead of gh repo create. Never for cloning or forking an existing repository, or for a scratch folder nobody asked to keep. owner, name and visibility are always explicit and the user approves them every time. visibility is private unless the user's own prompt says public. folder is the local folder, absolute or relative to this chat's base folder (Home for a project-free chat, the folder holding the current project otherwise); it defaults to a folder named after the repository in that base folder. A folder that already has an origin remote or already is a Moguri project is refused.";
export const CreateRepositorySchema = object({
  owner, name, visibility,
  folder: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\u0000\\r\\n]+$" })),
  description: Type.Optional(description),
});
export type CreateRepositoryInput = Static<typeof CreateRepositorySchema>;

/** What GitHub confirmed. Set once and never changed. */
export const CreatedRepositorySchema = object({
  fullName: Type.String({ minLength: 3, maxLength: 140 }), url: Type.String({ minLength: 1, maxLength: 2048 }),
  remoteUrl: Type.String({ minLength: 1, maxLength: 2048 }), private: Type.Boolean(),
});
export type CreatedRepository = Static<typeof CreatedRepositorySchema>;
export const RepositoryCreationStepSchema = Type.Union([Type.Literal("create"), Type.Literal("prepare"), Type.Literal("register"), Type.Literal("move")]);
export type RepositoryCreationStep = Static<typeof RepositoryCreationStepSchema>;
/**
 * One chat's request for a new repository, from the approved tool call to the chat's move. `repository`, `prepared` and `projectId` say
 * exactly what exists; `step` names the step a `failed` or `unconfirmed` record stopped at. Nothing is ever deleted automatically.
 */
export const RepositoryCreationSchema = object({
  id, sessionId: id, turnId: id, owner, name, visibility,
  path: Type.String({ minLength: 1, maxLength: 4096, pattern: HOST_PATH_LINE }),
  description: Type.Optional(description),
  status: Type.Union([Type.Literal("creating"), Type.Literal("preparing"), Type.Literal("moving"), Type.Literal("moved"),
    Type.Literal("failed"), Type.Literal("unconfirmed"), Type.Literal("dismissed")]),
  step: Type.Union([RepositoryCreationStepSchema, Type.Null()]),
  repository: Type.Union([CreatedRepositorySchema, Type.Null()]),
  prepared: Type.Boolean(),
  projectId: Type.Union([id, Type.Null()]),
  fromProjectId: Type.Union([id, Type.Null()]),
  diagnostic: Type.Union([Type.String({ minLength: 1, maxLength: 2000 }), Type.Null()]),
  revision: Type.Integer({ minimum: 0 }),
  requestedAt: Type.String({ format: "date-time" }), updatedAt: Type.String({ format: "date-time" }),
});
export type RepositoryCreation = Static<typeof RepositoryCreationSchema>;
export interface RepositoryCreationEventPayloads {
  /** The whole record with its next revision. `repository` and `projectId`, once set, never change. */
  "repository.creation_recorded": { creation: RepositoryCreation };
}
export const repositoryCreationEventTypes = ["repository.creation_recorded"] as const;
export const RepositoryCreationCommandSchema = Type.Union([
  /** Runs the steps that are still missing. It never creates a second repository: an `unconfirmed` request is only looked up. */
  object({ type: Type.Literal("session.repository.creation"), sessionId: id, creationId: id, expectedRevision: Type.Integer({ minimum: 0 }),
    action: Type.Union([Type.Literal("retry"), Type.Literal("dismiss")]) }),
]);
export type RepositoryCreationCommand = Static<typeof RepositoryCreationCommandSchema>;

/** A record that still needs the service or the user; a chat takes no second repository request meanwhile. */
export const repositoryCreationOpen = (creation: Pick<RepositoryCreation, "status" | "step" | "repository"> | null | undefined): boolean =>
  Boolean(creation) && !["moved", "dismissed"].includes(creation!.status) && !(creation!.status === "failed" && creation!.step === "create" && !creation!.repository);
/** The user's own words ask for a public repository. Matching is deliberately narrow: the English word, as GitHub spells it. */
export const asksForPublicRepository = (text: string): boolean => /(?<![A-Za-z0-9_-])public(?![A-Za-z0-9_-])/i.test(text) &&
  !/(?<![A-Za-z0-9_-])(?:not|non|never|isn't|is not|no)[\s-]+(?:be\s+|make\s+it\s+)?public(?![A-Za-z0-9_-])/i.test(text);
/** Plain statements of what exists, for tool results and for clients that show a creation's state. */
export function repositoryCreationFacts(creation: RepositoryCreation, projectName?: string | null): string[] {
  const full = `${creation.owner}/${creation.name}`, facts: string[] = [];
  if (creation.repository) facts.push(`GitHub: the ${creation.repository.private ? "private" : "public"} repository ${creation.repository.fullName} exists (${creation.repository.url}).`);
  else if (creation.status === "unconfirmed" || creation.status === "creating") facts.push(`GitHub: the request to create ${full} (${creation.visibility}) has no confirmed result. It may exist.`);
  else facts.push(`GitHub: ${full} was not created.`);
  facts.push(creation.prepared ? `Folder: ${creation.path} is a Git repository with origin set.` : `Folder: ${creation.path} is not set up yet.`);
  facts.push(creation.projectId ? `Project: added to Moguri${projectName ? ` as ${projectName}` : ""}.` : "Project: not added to Moguri yet.");
  facts.push(creation.status === "moved" ? "Chat: moved under the new project." :
    creation.status === "moving" ? "Chat: moves under the new project when its running turn ends." : "Chat: not moved.");
  return facts;
}
