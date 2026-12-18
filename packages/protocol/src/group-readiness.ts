import { Type, type Static } from "typebox";
import { ControlDefaultsSchema } from "./controls.ts";

/**
 * Protocol 133 (D101): whether a group chat can start on this project group with these controls, and if not, which member or
 * setting is the problem and how to fix it. Read-only: nothing is prepared, and a later `session.create` checks everything again.
 */
export const GroupReadinessQuerySchema = Type.Object({
  type: Type.Literal("projects.group_readiness"), projectFolderId: Type.String({ minLength: 1, maxLength: 128 }), overrides: Type.Optional(ControlDefaultsSchema),
}, { additionalProperties: false });
export type GroupReadinessQuery = Static<typeof GroupReadinessQuerySchema>;
/** How one member would join: its own `worktree` in the chat's folder, its `original` folder (a writable non-Git member), a `sandbox` copy, or `refused`. */
export type GroupMemberWorkspace = "worktree" | "original" | "sandbox" | "refused";
export interface GroupReadinessMember { projectId: string; name: string; workspace: GroupMemberWorkspace; reason: string | null }
export interface GroupReadinessBlocker { code: string; message: string; projectId: string | null }
export interface GroupReadiness {
  ready: boolean; env: "Local" | "Sandbox" | "Remote"; modelId: string | null;
  members: GroupReadinessMember[];
  /** Every reason the chat would be refused, the member's own first. Empty when `ready`. */
  blockers: GroupReadinessBlocker[];
}
export type GroupReadinessResponse = { type: "projects.group_readiness"; readiness: GroupReadiness };
