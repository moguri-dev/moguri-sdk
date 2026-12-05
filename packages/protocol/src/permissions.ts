import { Type, type Static } from "typebox";
import { MoguriError } from "./core.ts";

export function approvalProject(session: { projectId: string | null; repositories?: { projectId: string; name: string }[] }, repository: unknown): string | null {
  if (session.projectId) return session.projectId;
  const selected = session.repositories?.filter((binding) => binding.projectId === repository || binding.name === repository);
  return selected?.length === 1 ? selected[0]!.projectId : null;
}

const id = Type.String({ minLength: 1, maxLength: 128 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const RememberApprovalSchema = Type.Object({
  scope: Type.Union([Type.Literal("session"), Type.Literal("project"), Type.Literal("global")]),
  match: Type.Union([Type.Literal("exact"), Type.Literal("family"), Type.Literal("tool")]),
}, { additionalProperties: false });
export type RememberApproval = Static<typeof RememberApprovalSchema>;
export function parseSlashApproval(argument: string): RememberApproval | undefined {
  const [scope = "once", match = "exact", extra] = argument.trim().split(/\s+/).filter(Boolean);
  if (extra || scope === "once" && match !== "exact" ||
    scope !== "once" && scope !== "session" && scope !== "project" && scope !== "global" ||
    match !== "exact" && match !== "family" && match !== "tool") {
    throw new MoguriError("approval_input", "Use /approve once, or session|project|global [exact|family|tool] for the actual pending action.");
  }
  return scope === "once" ? undefined : { scope, match };
}
export const RememberedApprovalSchema = Type.Object({
  id,
  scope: Type.Union([
    Type.Object({ kind: Type.Literal("session"), sessionId: id }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("project"), projectId: id }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("global") }, { additionalProperties: false }),
  ]),
  env: Type.Union([Type.Literal("Local"), Type.Literal("Sandbox"), Type.Literal("Remote")]),
  target: Type.Union([
    Type.Object({ kind: Type.Literal("command"), command: Type.String({ minLength: 1, maxLength: 16384 }),
      match: Type.Union([Type.Literal("exact"), Type.Literal("family")]) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("mcp"), serverId: id, tool: Type.String({ minLength: 1, maxLength: 160 }),
      schemaDigest: hash, bindingDigest: hash }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal("tool"), tool: Type.String({ minLength: 1, maxLength: 80 }),
      argumentsDigest: Type.Optional(hash) }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });
export type RememberedApproval = Static<typeof RememberedApprovalSchema>;

export function commandFamily(command: string): string | null {
  if (/[\0\r\n;&|<>`$()\\]/.test(command)) return null;
  const executable = command.trim().match(/^([A-Za-z0-9][A-Za-z0-9._+-]*)(?:[ \t]|$)/)?.[1];
  if (!executable || /^(?:sh|bash|zsh|fish|dash|ksh|eval|exec|env|command|sudo|doas)$/.test(executable)) return null;
  return executable;
}

/**
 * Protocol 129 (moguri-sdk#43): read-only dry run of the service's actual tool policy for one session.
 * Nothing runs, no approval is recorded and the answer is not a grant: the real call is authorized again when it happens.
 */
export const PermissionCheckQuerySchema = Type.Object({
  type: Type.Literal("permissions.check"), sessionId: id,
  tool: Type.String({ minLength: 1, maxLength: 128 }), arguments: Type.Record(Type.String({ maxLength: 128 }), Type.Unknown(), { maxProperties: 32 }),
}, { additionalProperties: false });
export type PermissionCheckQuery = Static<typeof PermissionCheckQuerySchema>;
export interface PermissionCheck {
  decision: "allow" | "ask" | "deny"; reason: string; ruleId: string | null;
  /** `policy` is the service's own policy (hard-policy denials and built-in native permissions such as in-root file edits), `autonomy` the session's automatic approvals, `rule` a remembered or configured user rule, `default` no matching rule. */
  source: "policy" | "autonomy" | "rule" | "default";
  root: string | null; env: "Local" | "Sandbox" | "Remote";
}
export type PermissionCheckResponse = { type: "permissions.check"; check: PermissionCheck };
