import { ClientError } from "../../client/src/index.ts";
import type { ControlDefaults, Idea } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

/** D146. Notes for later that no model reads until work on one starts. */
export function createIdeasApi(sdk: MoguriSdk) {
  /** Newest first. */
  const list = (): Idea[] => [...sdk.getState().snapshot?.ideas ?? []].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const get = (id: string): Idea => {
    const idea = list().find((value) => value.id === id);
    if (!idea) throw new ClientError("idea_missing", "Choose an idea of this profile.");
    return idea;
  };
  return {
    list, get,
    /** Without a project, one the text mentions as `@owner/repository`, `@name` or by a link is used. Null: none. */
    create: (text: string, projectId?: string | null) => sdk.command({ type: "idea.create", text, ...(projectId !== undefined ? { projectId } : {}) }),
    update: (id: string, changes: { text?: string; projectId?: string | null }, expectedRevision = get(id).revision) => sdk.command({ type: "idea.update", ideaId: id, expectedRevision, ...changes }),
    reopen: (id: string, expectedRevision = get(id).revision) => sdk.command({ type: "idea.reopen", ideaId: id, expectedRevision }),
    delete: (id: string, expectedRevision = get(id).revision) => sdk.command({ type: "idea.delete", ideaId: id, expectedRevision }),
    /**
     * Sends the idea to a new chat of its project, or to `sessionId`. Without a project the chat is a free one, where Moguri finds the
     * project from the text. The idea is linked before its text is sent, so a failed send never loses it.
     */
    start: async (id: string, options: { sessionId?: string; overrides?: ControlDefaults } = {}): Promise<{ sessionId: string }> => {
      const idea = get(id);
      if (idea.status === "started") throw new ClientError("idea_started", "Work on this idea already started. Open its chat instead.");
      const sessionId = options.sessionId ?? (await sdk.sessions.create(idea.projectId, undefined, options.overrides)).id;
      if (!sessionId) throw new ClientError("session_missing", "The new chat has no identity. The idea was not sent.");
      await sdk.command({ type: "idea.start", ideaId: id, expectedRevision: idea.revision, sessionId });
      await sdk.refresh();
      await sdk.prompts.add(sessionId, idea.text);
      return { sessionId };
    },
  };
}
export type IdeasApi = ReturnType<typeof createIdeasApi>;
