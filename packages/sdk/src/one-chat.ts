import { ClientError } from "../../client/src/index.ts";
import { oneChatCommandProblem, oneChatCommands, oneChatEnabled, oneChatSuggestions, oneChatView, type GithubFeedItem, type GithubFeedProblem, type OneChatView } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

/** D151. One conversation that hands work to the right project. Experimental and off by default. */
export function createOneChatApi(sdk: MoguriSdk) {
  const snapshot = () => { const value = sdk.getState().snapshot; if (!value) throw new ClientError("offline", "Connect to Moguri first."); return value; };
  const open = async (): Promise<string> => {
    const { id } = await sdk.command({ type: "one_chat.open" });
    if (!id) throw new ClientError("one_chat_missing", "The single chat has no identity. Nothing was sent.");
    return id;
  };
  const sendTo = (sessionId: string, text: string, reply: boolean) => {
    const problem = oneChatCommandProblem(text, reply);
    if (problem) throw new ClientError("one_chat_command", problem);
    return text.trim() === "/stop" ? sdk.sessions.stop(sessionId) : sdk.prompts.add(sessionId, text);
  };
  return {
    enabled: () => { const value = sdk.getState().snapshot; return Boolean(value && oneChatEnabled(value)); },
    /** Turning it on lets Moguri start work in any project without asking first, so say so before calling this. Turning it off keeps every chat. */
    setEnabled: async (enabled: boolean) => {
      const settings = sdk.settings.get();
      if (!settings) throw new ClientError("offline", "Connect to Moguri first.");
      return sdk.settings.update({ ...settings.values, experiments: { ...settings.values.experiments, oneChat: enabled } }, settings.revision);
    },
    open,
    view: (): OneChatView => oneChatView(snapshot()),
    suggestions: (limit?: number) => oneChatSuggestions(snapshot(), limit),
    /** The slash commands its box takes, or those a reply to a task takes. Chosen skills and files are attachments of the chat's draft. */
    commands: (reply = false) => oneChatCommands(reply),
    /**
     * Sends a message for Moguri to route. It is queued when an earlier one is still being routed. For files, edit the draft of the chat
     * `open()` returns (`DraftEditor`, `sdk.attachments`) and send that: they go to each task the message starts or continues.
     */
    send: async (text: string) => { const sessionId = await open(); await sdk.refresh(); return sendTo(sessionId, text, false); },
    /** Open pull requests, dependency updates and security alerts of these projects (all by default, 20 at a time). `problems` names every list that could not be read. */
    inbox: async (projectIds: string[] = snapshot().projects.map((project) => project.id)) => {
      const items: GithubFeedItem[] = [], problems: GithubFeedProblem[] = [];
      for (let index = 0; index < projectIds.length; index += 20) { const page = await sdk.query({ type: "github.feed", projectIds: projectIds.slice(index, index + 20) }); items.push(...page.items); problems.push(...page.problems); }
      return { items, problems };
    },
    /** Answers one task directly, without routing. Takes the commands of `commands(true)`. */
    reply: (sessionId: string, text: string) => {
      if (!snapshot().oneChat.tasks.some((task) => task.sessionId === sessionId)) throw new ClientError("one_chat_task", "Choose a task of the single chat.");
      return sendTo(sessionId, text, true);
    },
  };
}
export type OneChatApi = ReturnType<typeof createOneChatApi>;
