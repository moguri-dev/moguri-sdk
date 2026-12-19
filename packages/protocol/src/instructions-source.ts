import { Type, type Static } from "typebox";

const object = <T extends Parameters<typeof Type.Object>[0]>(properties: T) => Type.Object(properties, { additionalProperties: false });
/** The largest instructions file Moguri adds to a model's context. */
export const MAX_INSTRUCTIONS_BYTES = 64 * 1024;
export const DEFAULT_INSTRUCTIONS_PATH = "AGENTS.md";
/**
 * Protocol 134 (D102). The Git repository that owns the user's main instructions file. The service copies that one file to
 * `~/.moguri/AGENTS.md`, which applies to every session, and keeps using the copy while the repository can't be reached.
 * `ref` is a branch or tag; absent means the repository's default branch. `path` absent means `AGENTS.md`.
 */
export const InstructionsSourceSchema = object({
  repository: Type.String({ minLength: 1, maxLength: 2048 }),
  ref: Type.Optional(Type.String({ minLength: 1, maxLength: 200, pattern: "^(?!-)(?!.*\\.\\.)(?!.*//)[A-Za-z0-9._/-]+$" })),
  path: Type.Optional(Type.String({ minLength: 1, maxLength: 1024, pattern: "^(?![-/:])(?!(?:.*/)?\\.{1,2}(?:/|$))(?!.*//)[^\\u0000-\\u001f\\u007f\\\\]*[^\\u0000-\\u001f\\u007f\\\\/]$" })),
});
export type InstructionsSource = Static<typeof InstructionsSourceSchema>;
/** One version of the remote file that was written to the local copy. */
export interface InstructionsSyncRecord { source: InstructionsSource; commit: string; digest: string; syncedAt: string }
export interface InstructionsStatus {
  source: InstructionsSource | null;
  /** The local copy, or null when this service runs with its own isolated state folder and leaves `~/.moguri` alone. */
  path: string | null;
  /**
   * `off`: no source. `syncing`: a check is running. `current`: the last check reached the repository. `offline`: the last check
   * failed and the local copy is in use. `missing`: the last check failed and there is no local copy yet.
   */
  state: "off" | "syncing" | "current" | "offline" | "missing";
  lastSync: InstructionsSyncRecord | null; checkedAt: string | null; diagnostic: string | null;
  /** The local copy has edits the repository doesn't. They are kept in a backup file when the next version arrives. */
  edited: boolean;
}
export const InstructionsCommandSchema = object({ type: Type.Literal("application.instructions.sync") });
export const InstructionsQuerySchema = object({ type: Type.Literal("application.instructions.status") });
export type InstructionsCommand = Static<typeof InstructionsCommandSchema>;
export type InstructionsQuery = Static<typeof InstructionsQuerySchema>;
export type InstructionsResponse = { type: "application.instructions.status"; instructions: InstructionsStatus };
