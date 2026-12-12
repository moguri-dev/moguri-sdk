import { Type, type Static } from "typebox";

export const SessionRepositorySchema = Type.Object({
  projectId: Type.String({ minLength: 1, maxLength: 128 }), name: Type.String({ minLength: 1, maxLength: 128 }),
  root: Type.Object({ root: Type.String({ minLength: 1, maxLength: 4096 }),
    device: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }), inode: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }) }, { additionalProperties: false }),
  /** Protocol 131 (D97): the member's own managed worktree in the group chat's folder; absent for an original root (non-Git member or older chat). */
  workspaceId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
/** Protocol 131 (D97): the Moguri-owned folder holding a group chat's member worktrees, one subfolder each. */
export const SessionGroupRootSchema = Type.Object({ root: Type.String({ minLength: 1, maxLength: 4096, pattern: "^/" }),
  device: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }), inode: Type.String({ pattern: "^[0-9]+$", maxLength: 40 }) }, { additionalProperties: false });
export type SessionGroupRoot = Static<typeof SessionGroupRootSchema>;
export const SessionRepositoriesSchema = Type.Array(SessionRepositorySchema, { minItems: 1, maxItems: 1000 });
export type SessionRepository = Static<typeof SessionRepositorySchema>;
