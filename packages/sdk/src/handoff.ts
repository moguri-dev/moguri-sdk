import { ClientError } from "../../client/src/index.ts";
import { handoffNote, handoffTarget, type HandoffKind, type HandoffTarget } from "../../protocol/src/handoff.ts";
import type { MoguriSdk } from "./index.ts";
import type { SlashResult } from "./slash.ts";

/** D148. One implementation for the desktop app, the TUI and `/handoff` and `/advisor`. */
export function createHandoffApi(sdk: MoguriSdk) {
  const state = () => { const { snapshot } = sdk.getState(); if (!snapshot) throw new ClientError("disconnected", "Connect to Moguri first."); return snapshot; };
  const owned = (sessionId: string) => { const session = state().sessions.find((value) => value.id === sessionId); if (!session) throw new ClientError("session_missing", "Choose an existing chat."); return session; };
  const note = async (sessionId: string, options: { kind?: HandoffKind; note?: string } = {}): Promise<string> => {
    const session = owned(sessionId);
    let git: { branch: string; status: string } | null = null;
    if (session.projectId) try {
      const result = await sdk.workspaces.git(sessionId, false);
      if (result.type === "session.git") git = { branch: result.branch, status: result.status };
    } catch (error) {
      // A folder without Git has no branch to name; the note leaves it out.
      if (!(error instanceof ClientError)) throw error;
    }
    return handoffNote(session, state().questions, { ...options, git });
  };
  const send = async (kind: HandoffKind, sessionId: string, target: HandoffTarget | string, text: { note?: string; full?: string }): Promise<{ sessionId: string }> => {
    const chosen = typeof target === "string" ? handoffTarget(state(), target) : target;
    const { id } = await sdk.command({ type: "session.handoff", sessionId, kind, target: chosen, note: text.full ?? await note(sessionId, { kind, note: text.note }) });
    if (!id) throw new ClientError("session_missing", "The new chat has no identity. Check the chat list before you try again.");
    return { sessionId: id };
  };
  /** The new chat works in the host's own copy of the project, so everything it needs must be pushed. */
  const toHost = async (sessionId: string, target: string, to: string, text: { note?: string; full?: string; projectId?: string }): Promise<{ sessionId: string; hostId: string; title: string }> => {
    const session = owned(sessionId), project = state().projects.find((value) => value.id === session.projectId), found = await sdk.hosts.find(to);
    let branch: string | null = null;
    if (project) {
      const git = await sdk.workspaces.git(sessionId, false);
      if (git.type !== "session.git") throw new ClientError("handoff_host", "This chat's folder has no Git branch to continue from on another computer.");
      if (git.status.trim()) throw new ClientError("handoff_uncommitted", `Commit and push the changes in this chat's folder first. ${found.name} has its own copy and cannot see them.`);
      if (git.unpushed !== 0) throw new ClientError("handoff_unpushed", `Push ${git.branch} first. ${found.name} has its own copy and cannot see commits that are only here.`);
      branch = git.branch;
    }
    if (target.startsWith("@")) throw new ClientError("handoff_host", "Custom agents belong to one computer. Name an agent such as codex or a model for a handoff to another one.");
    const full = text.full ?? await note(sessionId, { note: text.note }), host = await sdk.hosts.connect(found);
    try {
      const remote = host.getState().snapshot!, chosen = handoffTarget(remote, target);
      const there = !project ? null : text.projectId ? remote.projects.find((value) => value.id === text.projectId) : remote.projects.find((value) => value.name.toLowerCase() === project.name.toLowerCase());
      if (project && !there) throw new ClientError("handoff_project", `${found.name} has no project named "${project.name}". Add it there first. Nothing was handed off.`);
      const { id } = await host.sessions.create(there?.id ?? null, session.title, "modelId" in chosen ? { modelId: chosen.modelId } : {});
      if (!id) throw new ClientError("session_missing", `The new chat on ${found.name} has no identity. Check its chat list before you try again.`);
      await host.prompts.add(id, `You take over the task of the chat "${session.title}" from another computer. You have this note and the project, not the earlier conversation.${branch ?
        ` The work is on the pushed branch ${branch}: fetch it and switch to it, without discarding anything here, before you change anything.` : ""}\n\n${full}`);
      return { sessionId: id, hostId: found.id, title: session.title };
    } finally { host.disconnect(); }
  };
  return {
    /** Another computer continues the task, in the project of the same name there. Refused while work here is uncommitted or unpushed. */
    toHost,
    /** The note as Moguri would write it, to show and change before sending. */
    note,
    /** Another agent, model or custom agent continues the task in the same folder and branch. `full` replaces the whole note; `note` only its next steps. */
    start: (sessionId: string, target: HandoffTarget | string, text: { note?: string; full?: string } = {}) => send("handoff", sessionId, target, text),
    /** A read-only second opinion. The work stays in this chat, which receives the start of the reply. */
    advise: (sessionId: string, target: HandoffTarget | string, text: { note?: string; full?: string } = {}) => send("advice", sessionId, target, text),
    /** Sends an advisor's whole last reply to the chat that asked. */
    useAdvice: async (adviceSessionId: string) => {
      const advisor = owned(adviceSessionId), from = advisor.handoffFrom, reply = advisor.messages.findLast((message) => message.role === "assistant" && message.text.trim())?.text;
      if (from?.kind !== "advice") throw new ClientError("handoff_advice", "This chat gives no advice to another one.");
      if (advisor.turnId || !reply) throw new ClientError("handoff_advice", "The advisor has not replied yet.");
      await sdk.prompts.add(from.sessionId, `Second opinion from "${advisor.title}". Weigh it, then continue with what holds up:\n\n${reply}`);
      return { sessionId: from.sessionId };
    },
  };
}
export async function handoffSlash(sdk: MoguriSdk, sessionId: string, kind: HandoffKind, argument: string): Promise<SlashResult> {
  const [, target, note] = argument.trim().match(/^(\S+)\s*([\s\S]*)$/) ?? [], name = kind === "handoff" ? "handoff" : "advisor";
  if (!target) throw new ClientError("handoff_input", `Use /${name} AGENT|MODEL_ID|@HANDLE ${kind === "handoff" ? "[--host HOST] " : ""}[${kind === "handoff" ? "NEXT STEPS" : "QUESTION"}].`);
  const host = /^--host[\s=](\S+)\s*/.exec(note ?? "");
  if (/(^|\s)--host(\s|=|$)/.test(argument)) {
    if (!host || kind !== "handoff") throw new ClientError("handoff_host", "Use /handoff AGENT|MODEL_ID --host HOST [NEXT STEPS]. A second opinion stays on this computer.");
    const next = note!.slice(host[0].length).trim(), moved = await sdk.handoff.toHost(sessionId, target, host[1]!, next ? { note: next } : {});
    return { kind: "text", text: `${host[1]} continues "${moved.title}" in chat ${moved.sessionId}. This chat stays as it is.` };
  }
  const created = await (kind === "handoff" ? sdk.handoff.start : sdk.handoff.advise)(sessionId, target, note?.trim() ? { note } : {});
  return { kind: "session", sessionId: created.sessionId, side: false };
}
