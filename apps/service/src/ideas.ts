import { randomUUID } from "node:crypto";
import { IDEA_LIMIT, MoguriError, type CommandResult, type EventInput, type Idea, type IdeaCommand, type Snapshot } from "../../../packages/protocol/src/index.ts";
import { mentionedProject } from "./linked-project.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

/** D146. The user's notes for later. Nothing here reaches a model. */
export function executeIdea(command: IdeaCommand, state: Snapshot, finish: WorkspaceFinish, now = Date.now()): CommandResult {
  const record = (idea: Idea): CommandResult => finish([{ event_type: "idea.recorded", profile_id: idea.profileId, payload: { idea } } satisfies EventInput], { id: idea.id, revision: idea.revision });
  const written = (text: string) => { if (!text.trim()) throw new MoguriError("idea_text", "Write the idea's text first."); return text.trim(); };
  const owned = (projectId: string | null) => {
    if (projectId !== null && !state.projects.some((project) => project.id === projectId)) throw new MoguriError("idea_project", "Choose a project of this profile, or no project.", 404);
    return projectId;
  };
  if (command.type === "idea.create") {
    if (state.ideas.length >= IDEA_LIMIT) throw new MoguriError("idea_limit", `This profile already has ${IDEA_LIMIT} ideas. Delete some first.`, 409);
    const text = written(command.text), at = new Date(now).toISOString();
    return record({ version: 1, id: randomUUID(), revision: 0, profileId: state.profileId, text, projectId: command.projectId === undefined ? mentionedProject(text, state.projects)?.id ?? null : owned(command.projectId),
      status: "open", sessionId: null, createdAt: at, updatedAt: at });
  }
  const current = state.ideas.find((idea) => idea.id === command.ideaId);
  if (!current) throw new MoguriError("idea_missing", "This idea is not in the connected profile.", 404);
  if (current.revision !== command.expectedRevision) throw new MoguriError("revision_conflict", "Another client changed this idea. Reload it before editing.", 409);
  const at = new Date(Math.max(now, Date.parse(current.updatedAt))).toISOString();
  const next = (changes: Partial<Idea>) => record({ ...current, ...changes, revision: current.revision + 1, updatedAt: at });
  switch (command.type) {
    case "idea.update": {
      const text = command.text === undefined ? current.text : written(command.text);
      return next({ text, projectId: command.projectId !== undefined ? owned(command.projectId) : current.projectId ?? (text === current.text ? null : mentionedProject(text, state.projects)?.id ?? null) });
    }
    case "idea.start":
      if (current.status === "started") throw new MoguriError("idea_started", "Work on this idea already started. Open its chat instead.", 409);
      if (!state.sessions.some((session) => session.id === command.sessionId)) throw new MoguriError("session_missing", "Choose an existing chat for this idea.", 404);
      return next({ status: "started", sessionId: command.sessionId });
    case "idea.reopen": return next({ status: "open", sessionId: null });
    case "idea.delete": return next({ status: "deleted", sessionId: null });
  }
}
